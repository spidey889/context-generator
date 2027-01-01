const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { BROWSER_SLOTS, getBrowserChecks, selectBrowserChecks, childEnvironment, runCheck, runChecks } = require("../scripts/run-ci-browser-checks");
const { startFixtureServer, serveEmptyUserFeedback } = require("../scripts/run-extension-smoke");

test("cached Brave must match stable and actually render before fixtures run", { skip: process.platform !== "linux" }, t => {
  const { spawnSync } = require("node:child_process");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "brave-cache-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, ".cache", "cap-brave");
  fs.mkdirSync(dir, { recursive: true });
  const stub = (name, body) => fs.writeFileSync(path.join(dir, name), "#!/bin/sh\n" + body + "\n", { mode: 0o755 });
  for (const tool of ["xauth", "xvfb-run"]) stub(tool, "exit 0");
  const probe = () => spawnSync("bash", [path.resolve(__dirname, "../scripts/check-brave-cache.sh"), dir], {
    env: { ...process.env, HOME: home, TMPDIR: home, PATH: dir + ":" + process.env.PATH, BRAVE_VERSION: "1.101.68" },
    encoding: "utf8"
  });
  fs.writeFileSync(path.join(dir, ".version"), "Brave Browser 1.101.68\n");
  stub("brave", "echo 'Brave Browser 1.101.68'");
  stub("brave-browser", "echo '<p>brave-ready</p>'");
  const ok = probe();
  assert.equal(ok.status, 0, ok.stderr);
  stub("brave", "echo 'Brave Browser 1.101.67'");
  assert.notEqual(probe().status, 0);
  stub("brave", "echo 'Brave Browser 1.101.68'");
  stub("brave-browser", "exit 0");
  assert.notEqual(probe().status, 0, "The launcher can mask a failed browser exit.");
});

test("parallel Brave groups run every selected fixture exactly once with unchanged options", () => {
  for (const options of [[false, false], [false, true], [true, true]]) {
    const all = getBrowserChecks(...options);
    const long = selectBrowserChecks(all, "long");
    const regular = selectBrowserChecks(all, "regular");
    assert.equal(long.length, 6);
    assert.ok(long.every(item => !item.exclusive));
    assert.deepEqual(regular.filter(item => item.exclusive), all.filter(item => item.exclusive));
    const byId = (a, b) => a.id.localeCompare(b.id);
    assert.deepEqual([...long, ...regular].sort(byId), [...all].sort(byId));
    assert.equal(selectBrowserChecks(all), all);
  }
  assert.throws(() => selectBrowserChecks([], "typo"), /Unknown/);
});

test("regular CI includes the installed emergency-control flow", () => {
  assert.equal(getBrowserChecks(false).find(check => check.id === "remote-controls")?.script,
    "scripts/run-remote-controls-smoke.js");
});

test("regular CI selects one composer recovery case while the extended run keeps all cases", () => {
  assert.equal(getBrowserChecks(false, false).some(check => check.id === "paste-recovery"), false);
  const targeted = getBrowserChecks(false, true).filter(check => check.id === "paste-recovery");
  assert.equal(targeted.length, 1);
  assert.equal(targeted[0].env.CAP_CONTEXT_PASTE_RECOVERY_SMOKE, "detached");
  const extended = getBrowserChecks(true, true).filter(check => check.id === "paste-recovery");
  assert.equal(extended.length, 1, "The extended run must not rerun the detached-composer case.");
  assert.equal(extended[0].env.CAP_CONTEXT_PASTE_RECOVERY_SMOKE, "1");
});

test("the exact 3M installed-browser fixture runs once in the full offline suite", () => {
  for (const extended of [false, true]) {
    const checks = getBrowserChecks(extended);
    const cases = checks.filter(check => check.id === "chatgpt-three-million");
    assert.equal(cases.length, 1);
    const previous = checks[checks.indexOf(cases[0]) - 1];
    assert.equal(previous.id, "chatgpt-million");
    assert.equal(previous.env.CAP_CONTEXT_LARGE_CHAT_SMOKE, "1000000");
    const env = childEnvironment(cases[0], "artifacts", { CAP_CONTEXT_LIVE_TELEMETRY_SMOKE: "1" });
    assert.deepEqual(env, {
      CAP_CONTEXT_JSON_SMOKE: "chatgpt",
      CAP_CONTEXT_LARGE_CHAT_SMOKE: "3000000",
      CAP_CONTEXT_SMOKE_ARTIFACT_DIR: "artifacts"
    });
  }
});

test("ordinary transfer fixtures answer notice and feedback polling without counting summary or telemetry requests", async t => {
  const fixture = await startFixtureServer();
  t.after(async () => {
    fixture.state.releasePickerLoad();
    fixture.server.closeAllConnections();
    await new Promise(resolve => fixture.server.close(resolve));
    await fixture.telemetryFixture.close();
  });
  const response = await fetch(`${fixture.origin}/api/user-notices`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Cap-Context-Client": "cap-context-extension/1" },
    body: JSON.stringify({ install_id: "11111111-1111-4111-8111-111111111111" })
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { notice: null });
  const feedback = await fetch(`${fixture.origin}/api/user-feedback`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Cap-Context-Client": "cap-context-extension/1" },
    body: JSON.stringify({ install_id: "11111111-1111-4111-8111-111111111111" })
  });
  assert.equal(feedback.status, 200);
  assert.deepEqual(await feedback.json(), { feedback: null });
  assert.equal(feedback.headers.get("cache-control"), "no-store");
  const controls = await fetch(`${fixture.origin}/extension-controls.json`);
  assert.equal(controls.status, 200);
  assert.deepEqual(await controls.json(), require("../extension/remote-controls").defaults());
  assert.equal(fixture.state.summaryRequests.length, 0);
  assert.equal(fixture.state.telemetryRequests.length, 0);
  const summary = await fetch(`${fixture.origin}/api/summarize`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Cap-Context-Client": "cap-context-extension/1" },
    body: JSON.stringify({ conversation: "Synthetic conversation." })
  });
  assert.equal(summary.status, 200);
  await summary.json();
  assert.equal(fixture.state.summaryRequests.length, 1);
  assert.equal(fixture.state.telemetryRequests.length, 0);
});

test("empty feedback stub only handles the exact feedback POST route", () => {
  const fail = () => { throw new Error("unrelated request was consumed"); };
  for (const [method, url] of [
    ["GET", "/api/user-feedback"], ["POST", "/api/user-feedback-extra"],
    ["POST", "/api/summarize"], ["POST", "/api/large-summary"], ["POST", "/api/telemetry"]
  ]) assert.equal(serveEmptyUserFeedback({ method, url, resume: fail }, { writeHead: fail, end: fail }), false);
});

test("regular CI always includes the incident-shaped DeepSeek many-file transfer", () => {
  const check = getBrowserChecks().find(item => item.id === "deepseek-many-files");
  assert.ok(check, "This regression must not require extended/manual CI.");
  assert.equal(check.script, "scripts/run-deepseek-many-files-smoke.js");
  assert.ok(check.timeoutMs > 60000, "The fixture must outlive the full capture allowance.");
});

test("each Brave plan runs exclusive checks first, then one uninterrupted shared queue", () => {
  for (const extended of [false, true]) {
    for (const pasteRecovery of [false, true]) {
      const checks = getBrowserChecks(extended, pasteRecovery);
      assert.equal(new Set(checks.map(check => check.id)).size, checks.length, "Fixture IDs must be unique.");
      const firstShared = checks.findIndex(check => !check.exclusive);
      assert.deepEqual(checks.slice(0, firstShared).map(check => check.id),
        ["escape-source", "escape-destination", "escape-destination-draft", "local-transfer"]);
      assert.ok(checks.slice(firstShared).every(check => !check.exclusive),
        "An exclusive fixture in the shared queue would wait for all running fixtures.");
    }
  }
});

test("the real CI queue isolates local handoff motion from every other browser fixture", async () => {
  for (const extended of [false, true]) {
    const active = new Set();
    let observed = false;
    const results = await runChecks(getBrowserChecks(extended), async item => {
      active.add(item.id);
      try {
        await new Promise(setImmediate);
        if (item.id === "local-transfer") {
          observed = true;
          assert.equal(active.size, 1, "Short rendered sweeps must get an isolated CI slot.");
        } else {
          assert.equal(active.has("local-transfer"), false, "Other work cannot overlap the local handoff sampler.");
        }
        return { ...item, passed: true };
      } finally {
        active.delete(item.id);
      }
    });
    assert.equal(observed, true);
    assert.equal(results.every(result => result.passed), true);
  }
});

test("CI browser queue bounds parallelism and still runs every case after failure", async () => {
  let active = 0;
  let maximum = 0;
  const started = [];
  const releases = [];
  const checks = ["first", "failure", "last"].map(id => ({ id, name: id }));
  const running = runChecks(checks, async item => {
    started.push(item.id);
    maximum = Math.max(maximum, ++active);
    await new Promise(resolve => { releases.push(resolve); });
    active--;
    if (item.id === "failure") throw new Error("Real fixture failed");
    return { ...item, passed: true };
  });
  assert.deepEqual(started, ["first", "failure"]);
  releases[1]();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, ["first", "failure", "last"]);
  releases[0]();
  releases[2]();
  const results = await running;
  assert.equal(maximum, 2);
  assert.deepEqual(results.map(result => result.passed), [true, false, true]);
  assert.equal(results[1].reason, "Real fixture failed");
});

test("CI child processes preserve nonzero exits and separate complete stdout/stderr logs", async t => {
  const artifactRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cap-ci-runner-"));
  t.after(() => fs.rmSync(artifactRoot, { recursive: true, force: true }));
  const checks = [0, 17].map((code, index) => ({
    id: "case-" + index, name: "Case " + index, timeoutMs: 10000,
    command: process.execPath,
    args: ["-e", "console.log(process.env.CAP_CONTEXT_JSON_SMOKE); console.error('stderr'); process.exit(" + code + ")"],
    env: { CAP_CONTEXT_JSON_SMOKE: index ? "chatgpt" : "deepseek" }
  }));
  const results = await runChecks(checks, (item, index) => runCheck(item, index, { artifactRoot }));
  assert.deepEqual(results.map(result => result.passed), [true, false]);
  assert.equal(results[1].reason, "Exit 17");
  assert.match(fs.readFileSync(results[0].logPath, "utf8"), /deepseek\r?\nstderr/);
  assert.match(fs.readFileSync(results[1].logPath, "utf8"), /chatgpt\r?\nstderr/);
  assert.notEqual(results[0].logPath, results[1].logPath);
  const isolated = childEnvironment(checks[0], "artifacts", {
    PATH: "inherited-path", BRAVE_PATH: "custom-brave",
    CAP_CONTEXT_LIVE_TELEMETRY_SMOKE: "1", CAP_CONTEXT_ESCAPE_SMOKE: "source", CAP_CONTEXT_SMOKE_TIMEOUT_MS: "1"
  });
  assert.deepEqual(isolated, {
    PATH: "inherited-path", BRAVE_PATH: "custom-brave",
    CAP_CONTEXT_JSON_SMOKE: "deepseek", CAP_CONTEXT_SMOKE_ARTIFACT_DIR: "artifacts"
  });
});

test("CI attempts group cleanup before returning an early fixture failure", { skip: process.platform === "win32" }, async t => {
  const artifactRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cap-ci-cleanup-"));
  t.after(() => fs.rmSync(artifactRoot, { recursive: true, force: true }));
  const signals = [];
  t.mock.method(process, "kill", (pid, signal) => { signals.push([pid, signal]); });
  for (const code of [0, 17]) {
    const result = await runCheck({
      id: "exit-" + code, name: "Early exit", timeoutMs: 10000, command: process.execPath,
      args: ["-e", "console.log(process.pid); process.exitCode = " + code], env: {}
    }, code, { artifactRoot });
    const pid = Number(fs.readFileSync(result.logPath, "utf8").trim());
    assert.deepEqual(signals, code === 0 ? [] : [[-pid, "SIGKILL"]]);
    assert.equal(result.reason, code === 0 ? "" : "Exit 17");
  }
});

test("CI timeouts and cancellation fail the case and release its process", async t => {
  const artifactRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cap-ci-deadline-"));
  t.after(() => fs.rmSync(artifactRoot, { recursive: true, force: true }));
  const check = { id: "timeout", name: "Timeout", timeoutMs: 500,
    command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], env: {} };
  const timedOut = await runCheck(check, 0, { artifactRoot });
  assert.equal(timedOut.passed, false);
  assert.match(timedOut.reason, /Timed out/);
  const controller = new AbortController();
  const cancelled = runCheck({ ...check, id: "cancel", timeoutMs: 10000 }, 1, { artifactRoot, signal: controller.signal });
  controller.abort();
  const result = await cancelled;
  assert.equal(result.passed, false);
  assert.equal(result.reason, "Cancelled");
});

test("native-input fixtures wait for both workers and run alone before the queue resumes", async () => {
  const started = [];
  const releases = new Map();
  const checks = ["a", "b", "native", "after"].map(id => ({ id, name: id, exclusive: id === "native" }));
  const running = runChecks(checks, async item => {
    started.push(item.id);
    await new Promise(resolve => releases.set(item.id, resolve));
    return { ...item, passed: true };
  });
  const tick = () => new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, ["a", "b"]);
  releases.get("a")();
  await tick();
  assert.deepEqual(started, ["a", "b"], "Native input must wait for the second worker too.");
  releases.get("b")();
  await tick();
  assert.deepEqual(started, ["a", "b", "native"]);
  releases.get("native")();
  await tick();
  assert.deepEqual(started, ["a", "b", "native", "after"]);
  releases.get("after")();
  assert.equal((await running).every(result => result.passed), true);
});

test("configured browser slots drain before exclusive input and run every case after failure", async () => {
  const active = new Set();
  const checked = [];
  let max = 0;
  const workers = Array.from({ length: BROWSER_SLOTS }, (_, i) => `worker-${i}`);
  const cases = ["fails", ...workers, "native", "after"].map(id => ({ id, name: id, exclusive: id === "native" }));
  const results = await runChecks(cases, async item => {
    active.add(item.id);
    checked.push(item.id);
    max = Math.max(max, active.size);
    try {
      await new Promise(setImmediate);
      if (item.exclusive) assert.deepEqual([...active], ["native"]);
      else assert.equal(active.has("native"), false);
      if (item.id === "fails") throw new Error("fixture failed");
      return { ...item, passed: true };
    } finally { active.delete(item.id); }
  }, { concurrency: BROWSER_SLOTS });
  assert.equal(max, BROWSER_SLOTS);
  assert.deepEqual(checked, cases.map(item => item.id));
  assert.deepEqual(results.map(item => item.passed), cases.map(item => item.id !== "fails"));
  assert.equal(results[0].reason, "fixture failed");
});
