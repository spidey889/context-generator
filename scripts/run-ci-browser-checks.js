const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawn } = require("node:child_process");

const BROWSER_SLOTS = 3;
const ROOT = path.resolve(__dirname, "..");
const ARTIFACT_ROOT = path.join(ROOT, ".test-artifacts/browser-smoke");
const check = (id, name, seconds, env = {}) => ({ id, name, timeoutMs: seconds * 1000, env });

function getBrowserChecks(extended = false, pasteRecovery = false) {
  const regular = [
    // Keep native key delivery isolated from all other Brave processes.
    { ...check("escape-source", "Escape cancels the source transfer", 120, { CAP_CONTEXT_ESCAPE_SMOKE: "source" }), exclusive: true },
    { ...check("escape-destination", "Escape cancels the destination transfer", 120, { CAP_CONTEXT_ESCAPE_SMOKE: "destination" }), exclusive: true },
    { ...check("escape-destination-draft", "Escape leaves an unrelated destination draft intact", 120, { CAP_CONTEXT_ESCAPE_SMOKE: "destination-draft" }), exclusive: true },
    // This fixture samples a 100ms rendered sweep. Do not run large captures
    // beside it: a starved compositor can skip every intermediate sample.
    { ...check("local-transfer", "Local transfer: quick handoff and no backend request", 90, { CAP_CONTEXT_LOCAL_TRANSFER_SMOKE: "1" }), script: "scripts/run-big-file-note-smoke.js", exclusive: true },
    // Start long independent fixtures early so shorter ones can fill any free slot.
    { ...check("deepseek-many-files", "DeepSeek to Gemini: 93 files and capture beyond the old deadline", 120), script: "scripts/run-deepseek-many-files-smoke.js" },
    { ...check("handoff-copy", "Handoff copy, cancellation and timeout recovery", 90), script: "scripts/run-handoff-copy-smoke.js" },
    { ...check("large-transfer", "4M and 8M capture, complete part summaries and full local recovery", 120), script: "scripts/run-large-transfer-smoke.js" },
    check("dom-telemetry", "DOM transfer, placement and local telemetry database", 180, { CAP_CONTEXT_TELEMETRY_SMOKE: "1" }),
    check("dom-estimate", "DOM fallback estimate and native Cancel", 90, { CAP_CONTEXT_JSON_SMOKE: "deepseek", CAP_CONTEXT_DOM_ESTIMATE_SMOKE: "1" }),
    check("handoff-palette", "Handoff palette under strict CSP", 60, { CAP_CONTEXT_HANDOFF_PALETTE_SMOKE: "1", CAP_CONTEXT_HANDOFF_CSP_SMOKE: "1" }),
    check("gemini-dense-paste", "Gemini retains a 9,000-line carry before timeout", 120, { CAP_CONTEXT_GEMINI_LARGE_PASTE_SMOKE: "dense" }),
    check("chatgpt-paste", "ChatGPT long paste stays in the editor once", 120, { CAP_CONTEXT_CHATGPT_PASTE_SMOKE: "1" }),
    check("chatgpt-delayed-composer", "DeepSeek Orb to a delayed ChatGPT composer without sending", 90, {
      CAP_CONTEXT_JSON_SMOKE: "deepseek", CAP_CONTEXT_CHATGPT_DELAYED_COMPOSER_SMOKE: "1"
    }),
    check("deepseek-paste", "DeepSeek verified Send and deferred activation", 90, { CAP_CONTEXT_DEEPSEEK_PASTE_SMOKE: "1" }),
    check("draft-transfer", "First draft opens both copy dialogs", 120, { CAP_CONTEXT_DRAFT_TRANSFER_SMOKE: "1", CAP_CONTEXT_TELEMETRY_SMOKE: "1" }),
    { ...check("sign-in-recovery", "Login redirect, full copy recovery and sign-in reminder", 90), script: "scripts/run-sign-in-recovery-smoke.js" },
    { ...check("user-notices", "Backend-targeted notices reuse the copy UI and appear once", 90), script: "scripts/run-user-notices-smoke.js" },
    { ...check("picker-handoff", "Picker opens one inactive destination and pastes without a controls request", 90), script: "scripts/run-picker-handoff-smoke.js" },
    check("chatgpt-reload", "ChatGPT reload, expired-token cancellation and Gemini delivery", 180, { CAP_CONTEXT_JSON_SMOKE: "chatgpt", CAP_CONTEXT_CHATGPT_RELOAD_SMOKE: "1", CAP_CONTEXT_TOOLBAR_SMOKE: "1", CAP_CONTEXT_CHATGPT_AUTH_SMOKE: "paste401", CAP_CONTEXT_GEMINI_DESTINATION_SMOKE: "1" }),
    check("json-retry", "JSON retry after offline picker capture", 120, { CAP_CONTEXT_JSON_SMOKE: "chatgpt", CAP_CONTEXT_JSON_RETRY_SMOKE: "1" }),
    check("source-reload", "Source reload and tab closure retain their database reports", 120, { CAP_CONTEXT_SOURCE_RELOAD_SMOKE: "1", CAP_CONTEXT_TELEMETRY_SMOKE: "1" }),
    check("chatgpt-million", "Pending capture handoff, million-character summary request and paste", 180, { CAP_CONTEXT_JSON_SMOKE: "chatgpt", CAP_CONTEXT_LARGE_CHAT_SMOKE: "1000000", CAP_CONTEXT_JSON_HANDOFF_SMOKE: "1" }),
    check("chatgpt-three-million", "Exact 3M ChatGPT capture, one summary request and one unsent draft", 180,
      { CAP_CONTEXT_JSON_SMOKE: "chatgpt", CAP_CONTEXT_LARGE_CHAT_SMOKE: "3000000" }),
    check("deepseek-unavailable", "DeepSeek JSON recovery after an unavailable history", 120, { CAP_CONTEXT_JSON_SMOKE: "deepseek", CAP_CONTEXT_NETWORK_FAILURE_SMOKE: "unavailable" }),
    check("deepseek-files", "DeepSeek to new DeepSeek chat with retry, cached session and concurrent file capture", 180, { CAP_CONTEXT_JSON_SMOKE: "deepseek", CAP_CONTEXT_REPLY_SNAPSHOT_SMOKE: "1", CAP_CONTEXT_DEEPSEEK_SESSION_SMOKE: "1", CAP_CONTEXT_SAME_PLATFORM_SMOKE: "1", CAP_CONTEXT_RATE_LIMIT_RETRY_SMOKE: "1" }),
    { ...check("big-file-note", "DeepSeek to ChatGPT: oversized file note without a download", 90), script: "scripts/run-big-file-note-smoke.js" },
    { ...check("failed-file-note", "DeepSeek retry exhaustion preserves the re-upload request", 90, { CAP_CONTEXT_FAILED_FILE_NOTE_SMOKE: "1" }), script: "scripts/run-big-file-note-smoke.js" }
  ];
  if (extended) {
    regular.push(check("paste-recovery", "Paste deadlines and delayed composer recovery", 120, { CAP_CONTEXT_PASTE_RECOVERY_SMOKE: "1" }));
  } else if (pasteRecovery) {
    regular.push(check("paste-recovery", "Replaced composer restores one exact draft without sending", 90, { CAP_CONTEXT_PASTE_RECOVERY_SMOKE: "detached" }));
  }
  if (!extended) return regular;
  return regular.concat([
    check("early-handoff", "Source stays active until the summary is ready", 120, { CAP_CONTEXT_EARLY_HANDOFF_SMOKE: "stream" }),
    check("chatgpt-paste-budget", "ChatGPT oversized paste recovery and re-upload request", 180, { CAP_CONTEXT_JSON_SMOKE: "chatgpt", CAP_CONTEXT_CHATGPT_FAILURE_SMOKE: "paste-oversize" }),
    check("chatgpt-declared-paste-budget", "ChatGPT declared paste exceeds the file budget", 180, { CAP_CONTEXT_JSON_SMOKE: "chatgpt", CAP_CONTEXT_CHATGPT_FAILURE_SMOKE: "paste-declared-oversize" }),
    check("chatgpt-history-budget", "ChatGPT oversized history cancellation", 180, { CAP_CONTEXT_JSON_SMOKE: "chatgpt", CAP_CONTEXT_CHATGPT_FAILURE_SMOKE: "history-oversize" }),
    check("claude-capture", "Claude complete CRLF pasted-card capture", 180, { CAP_CONTEXT_JSON_SMOKE: "1" }),
    check("claude-fallback", "Claude partial capture fallback", 180, { CAP_CONTEXT_JSON_SMOKE: "1", CAP_CONTEXT_CLAUDE_PARTIAL_SMOKE: "1" }),
    check("claude-oversize", "Claude oversized history cancellation", 180, { CAP_CONTEXT_JSON_SMOKE: "1", CAP_CONTEXT_CLAUDE_PARTIAL_SMOKE: "oversize" }),
    check("gemini-capture", "Gemini complete bootstrap capture", 180, { CAP_CONTEXT_JSON_SMOKE: "gemini" }),
    check("gemini-fallback", "Gemini response-menu-free fallback", 180, { CAP_CONTEXT_JSON_SMOKE: "gemini", CAP_CONTEXT_NETWORK_FAILURE_SMOKE: "partial" }),
    check("deepseek-history-budget", "DeepSeek oversized history cancellation", 180, { CAP_CONTEXT_JSON_SMOKE: "deepseek", CAP_CONTEXT_NETWORK_FAILURE_SMOKE: "oversize" })
  ]);
}

// Front-load real timer waits so they overlap the CPU-heavy transfer fixtures.
// Unlisted cases stay in the other group, including optional recovery checks.
function selectBrowserChecks(checks, group) {
  if (group === undefined) return checks;
  const long = ["handoff-copy", "user-notices", "deepseek-many-files",
    "dom-telemetry", "handoff-palette", "large-transfer"];
  if (group === "long") return checks.filter(item => long.includes(item.id))
    .sort((a, b) => long.indexOf(a.id) - long.indexOf(b.id));
  if (group === "regular") return checks.filter(item => !long.includes(item.id));
  throw new Error("Unknown browser check group: " + group);
}

function childEnvironment(check, directory, inherited = process.env) {
  // Each old workflow step had a fresh scenario environment. Never leak another
  // fixture's flags, assertion timeout override or live-telemetry opt-in into CI.
  const env = Object.fromEntries(Object.entries(inherited).filter(([name]) => !name.startsWith("CAP_CONTEXT_")));
  return { ...env, ...check.env, CAP_CONTEXT_SMOKE_ARTIFACT_DIR: directory };
}

async function runCheck(check, index, { artifactRoot = ARTIFACT_ROOT, signal } = {}) {
  const directory = path.join(artifactRoot, check.id);
  fs.mkdirSync(directory, { recursive: true });
  const logPath = path.join(directory, "run.log");
  if (signal?.aborted) return { ...check, passed: false, reason: "Cancelled", durationMs: 0, logPath };
  const started = performance.now();
  const log = fs.openSync(logPath, "w");
  let child;
  try {
    // Separate X servers preserve native focus/visibility assertions. Profiles,
    // HTTP/CDP ports and SQL databases are already private to each smoke process.
    child = spawn(check.command || "xvfb-run", check.args || [
      "--auto-servernum", "--server-num=" + (100 + index),
      process.execPath, path.join(ROOT, check.script || "scripts/run-extension-smoke.js")
    ], { cwd: ROOT, env: childEnvironment(check, directory), detached: process.platform !== "win32", stdio: ["ignore", log, log], windowsHide: true });
  } finally {
    fs.closeSync(log);
  }
  return new Promise(resolve => {
    let reason = "";
    let forceTimer;
    const kill = signalName => {
      if (!child.pid) return; // A failed spawn has no process group.
      try {
        // On Linux the fixture group includes Xvfb and Brave.
        if (process.platform === "win32") child.kill(signalName);
        else process.kill(-child.pid, signalName);
      } catch (error) { if (error.code !== "ESRCH") reason ||= error.message; }
    };
    const stop = message => {
      if (reason) return;
      reason = message;
      kill("SIGTERM");
      forceTimer = setTimeout(() => kill("SIGKILL"), 5000);
    };
    const abort = () => stop("Cancelled");
    const timer = setTimeout(() => stop("Timed out after " + check.timeoutMs / 1000 + " seconds"), check.timeoutMs);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    child.on("error", error => { reason ||= error.message; });
    child.on("close", (code, terminationSignal) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (code !== 0) reason ||= "Exit " + code + (terminationSignal ? " (" + terminationSignal + ")" : "");
      // Even an early failure can leave Brave in the wrapper's process group.
      // Attempt cleanup before releasing the slot, preserving the original error.
      clearTimeout(forceTimer);
      if (forceTimer || (reason && process.platform !== "win32")) kill("SIGKILL");
      resolve({ id: check.id, name: check.name, passed: !reason, reason,
        durationMs: Math.round(performance.now() - started), logPath });
    });
  });
}

async function runChecks(checks, execute, { concurrency = 2, signal, onResult = () => {} } = {}) {
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error("Concurrency must be a positive integer.");
  let next = 0;
  const results = new Array(checks.length);
  const executeOne = async index => {
    const item = checks[index];
    try {
      results[index] = signal?.aborted
        ? { id: item.id, name: item.name, passed: false, reason: "Cancelled", durationMs: 0 }
        : await execute(item, index);
    } catch (error) {
      results[index] = { id: item.id, name: item.name, passed: false, reason: error.message, durationMs: 0 };
    }
    // A failed fixture stays red, but never hides the other fixture results.
    onResult(results[index]);
  };
  while (next < checks.length) {
    if (checks[next].exclusive) {
      await executeOne(next++);
      continue;
    }
    // Drain the current parallel batch before a native-input fixture starts;
    // limiting just its own worker would still let another browser overlap it.
    let end = next;
    while (end < checks.length && !checks[end].exclusive) end++;
    await Promise.all(Array.from({ length: Math.min(concurrency, end - next) }, async () => {
      while (next < end) await executeOne(next++);
    }));
  }
  return results;
}

function report(result) {
  console.log("::group::" + (result.passed ? "PASS " : "FAIL ") + result.name + " (" + (result.durationMs / 1000).toFixed(1) + "s)");
  if (result.logPath && fs.existsSync(result.logPath)) process.stdout.write(fs.readFileSync(result.logPath));
  console.log("\n::endgroup::");
  if (!result.passed) console.error("::error::" + result.name + ": " + result.reason);
}

// Linux hosted-runner measurements are diagnostic only; an unavailable sample cannot change a fixture result.
function startRunnerSample() {
  if (process.platform !== "linux") return () => "";
  let minimumAvailable = Infinity;
  let peakCpuBusy = 0;
  let first;
  let prior;
  let last;
  let oomKills = 0;
  function sample() {
    try {
      const available = Number(/^MemAvailable:\s+(\d+) kB$/m.exec(fs.readFileSync("/proc/meminfo", "utf8"))?.[1]);
      if (Number.isFinite(available)) minimumAvailable = Math.min(minimumAvailable, available);
      const oom = Number(/^oom_kill\s+(\d+)$/m.exec(fs.readFileSync("/proc/vmstat", "utf8"))?.[1]);
      if (Number.isFinite(oom)) oomKills = oom;
    } catch {}
    // CPU snapshots include Brave, Xvfb and all other work on this runner.
    try {
      last = os.cpus().reduce(({ active, idle }, { times }) =>
        ({ active: active + times.user + times.nice + times.sys + times.irq, idle: idle + times.idle }),
      { active: 0, idle: 0 });
      if (prior) {
        const active = last.active - prior.active;
        const total = active + last.idle - prior.idle;
        if (total > 0) peakCpuBusy = Math.max(peakCpuBusy, active / total);
      } else first = last;
      prior = last;
    } catch {}
  }
  sample();
  const beforeOom = oomKills;
  const timer = setInterval(sample, 1000);
  timer.unref();
  return () => {
    clearInterval(timer);
    const memory = Number.isFinite(minimumAvailable) ? `${Math.round(minimumAvailable / 1024)} MiB` : "unavailable";
    const active = last && first ? last.active - first.active : 0;
    const cpuTime = last && first ? active + last.idle - first.idle : 0;
    const cpu = cpuTime > 0 ? `${(100 * active / cpuTime).toFixed(1)}% average / ${(100 * peakCpuBusy).toFixed(1)}% peak per second` : "unavailable";
    return `Runner samples: ${os.availableParallelism()} logical CPUs available; CPU busy ${cpu}; lowest available memory ${memory}; OOM kills: ${oomKills - beforeOom}.`;
  };
}

async function main() {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  const started = performance.now();
  const stopSampling = startRunnerSample();
  let active = 0;
  let peakActive = 0;
  let results;
  let resourceSummary;
  try {
    const checks = getBrowserChecks(process.env.CI_EXTENDED_BROWSER_CHECKS === "true", process.env.CI_PASTE_RECOVERY === "true");
    results = await runChecks(selectBrowserChecks(checks, process.env.CI_BROWSER_GROUP),
      async (item, index) => {
        peakActive = Math.max(peakActive, ++active);
        try { return await runCheck(item, index, { signal: controller.signal }); }
        finally { active--; }
      },
      { concurrency: BROWSER_SLOTS, signal: controller.signal, onResult: report });
  } finally {
    resourceSummary = stopSampling();
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
  fs.mkdirSync(ARTIFACT_ROOT, { recursive: true });
  fs.writeFileSync(path.join(ARTIFACT_ROOT, "results.json"), JSON.stringify(results, null, 2) + "\n");
  const summary = [
    `### Brave fixtures (isolated displays: ${BROWSER_SLOTS})`,
    "",
    "| Check | Result | Seconds |",
    "| --- | --- | ---: |",
    ...results.map(result => "| " + result.name + " | " + (result.passed ? "Passed" : result.reason) + " | " + (result.durationMs / 1000).toFixed(1) + " |"),
    "",
    "Browser wall time: " + ((performance.now() - started) / 1000).toFixed(1) + " seconds.",
    "Peak simultaneous fixture runs: " + peakActive + ".",
    resourceSummary,
    ""
  ].join("\n");
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  console.log(summary);
  process.exitCode = results.every(result => result.passed) ? 0 : 1;
}

if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = { BROWSER_SLOTS, getBrowserChecks, selectBrowserChecks, childEnvironment, runCheck, runChecks };
