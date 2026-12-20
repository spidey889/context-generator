const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const controls = require("../extension/remote-controls");
const { STORAGE_KEY, INTERVAL_MS, defaults, validate, disabled, create } = controls;
const json = value => new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } });
const stopped = { version: 1, disabled: { transfers: ["gemini"], automaticPaste: ["*"] } };

function harness({ storage = {}, fetchImpl = async () => json(stopped), save, ...options } = {}) {
  const calls = [];
  let time = 1000000;
  const chrome = { storage: { local: {
    get: async () => structuredClone(storage),
    set: save ? values => save(structuredClone(values), storage) : async values => Object.assign(storage, structuredClone(values))
  } } };
  const client = create({ chrome, endpoint: () => "https://example.invalid/extension-controls.json",
    now: () => time, fetchImpl: (...args) => { calls.push(args); return fetchImpl(...args); }, ...options });
  return { client, calls, storage, advance: (ms = INTERVAL_MS) => { time += ms; } };
}

test("controls accept only packaged features and sites; missing lists enable and explicit invalid lists reject", () => {
  assert.deepEqual(validate({ version: 1, disabled: {} }), defaults());
  const config = validate(stopped);
  assert.deepEqual(config.disabled.transfers, ["gemini"]);
  assert.equal(disabled(stopped, "transfers", "claude", "gemini"), false);
  assert.equal(disabled(config, "transfers", "claude"), false);
  assert.equal(disabled(config, "automaticPaste", "grok"), true);
  for (const bad of [null, [], { version: 2, disabled: {} }, { version: 1, disabled: {}, script: "anything" },
    { version: 1, disabled: { arbitraryCode: ["*"] } }, { version: 1, disabled: { transfers: null } },
    { version: 1, disabled: { transfers: true } }, { version: 1, disabled: { transfers: ["Gemini"] } }])
    assert.equal(validate(bad), null);
});

test("anonymous bounded checks deduplicate across tabs and persist across worker restarts", async () => {
  const h = harness();
  const [one, two] = await Promise.all([h.client.refresh(), h.client.refresh()]);
  assert.deepEqual(one, validate(stopped)); assert.deepEqual(two, one);
  assert.equal(h.calls.length, 1);
  const [url, options] = h.calls[0];
  assert.equal(url, "https://example.invalid/extension-controls.json");
  assert.equal(options.method, "GET"); assert.equal(options.credentials, "omit");
  assert.equal(options.redirect, "error"); assert.equal(options.cache, "no-store");
  assert.equal(options.body, undefined); assert.deepEqual(options.headers, {});
  const restart = harness({ storage: h.storage, fetchImpl: () => assert.fail("fresh durable cache must avoid a request") });
  assert.deepEqual(await restart.client.refresh(), one);
});

test("a failed refresh preserves the ignored legacy pause on disk for a rolled-back build", async () => {
  const storage = { [STORAGE_KEY]: { config: stopped, checkedAt: 1 } };
  const client = harness({ storage, fetchImpl: async () => { throw new Error("offline"); } }).client;
  await client.refresh();
  await new Promise(setImmediate);
  assert.deepEqual(storage[STORAGE_KEY].config.disabled.transfers, ["gemini"]);
  assert.equal(disabled(client.current(), "transfers", "gemini"), false);
  assert.equal(disabled(client.current(), "automaticPaste", "gemini"), true);
});

test("a minute alarm arriving just before expiry renews without stalling a still-fresh transfer", async () => {
  const update = Promise.withResolvers();
  let n = 0;
  const h = harness({ fetchImpl: () => ++n === 1 ? json(defaults()) : update.promise });
  await h.client.refresh();
  h.advance(INTERVAL_MS - 1000);
  const worker = require("./helpers/background-transfer").loadBackgroundForTransferTest({ remoteClient: h.client });
  worker.lifecycle.alarm({ name: controls.ALARM });
  assert.deepEqual(await h.client.refresh(), defaults(), "the previous allow is still fresh");
  assert.equal(h.calls.length, 2, "the alarm did not silently skip the next minute");
  h.advance(1001);
  let resolved = false;
  const click = h.client.refresh().then(config => { resolved = true; return config; });
  await new Promise(setImmediate);
  assert.equal(resolved, false, "no expired allow while the renewal is pending");
  update.resolve(json(stopped));
  assert.deepEqual(await click, validate(stopped));
  h.advance(5000);
  assert.deepEqual(await h.client.refresh(), validate(stopped));
  assert.equal(h.calls.length, 2, "no duplicate fetch or cold wait on the next click");
});

test("a failed early alarm cannot authorize a paste after the original allow expires", async () => {
  const { loadBackgroundForTransferTest } = require("./helpers/background-transfer");
  const source = { id: 5, url: "https://chatgpt.com/c/source", index: 0, windowId: 1 };
  const drain = () => new Promise(setImmediate);
  const h = harness({ fetchImpl: () => {
    if (h.calls.length === 1) return json(defaults());
    throw new Error("offline during early renewal");
  } });
  await h.client.refresh();
  h.advance(INTERVAL_MS - 1000);
  const worker = loadBackgroundForTransferTest({ sourceTab: source, remoteClient: h.client });
  worker.lifecycle.alarm({ name: controls.ALARM });
  await drain();
  assert.equal(h.calls.length, 2, "the alarm attempted to renew before expiry");
  await Promise.all(Array.from({ length: 12 }, () => h.client.refresh({ proactive: true })));
  assert.equal(h.calls.length, 2, "the outage cannot make picker intents restart the early request");
  assert.deepEqual(await h.client.refresh(), defaults(), "the original allow is still valid before expiry");
  await drain();

  const recovered = Promise.withResolvers();
  const restart = harness({ storage: h.storage, fetchImpl: () => recovered.promise });
  restart.advance(INTERVAL_MS);
  const restartedWorker = loadBackgroundForTransferTest({ sourceTab: source, remoteClient: restart.client });
  const prepare = restartedWorker.prepare("gemini", source);
  const transfer = restartedWorker.sendTransfer("gemini", null, false, null, source, "retry-test", true);
  await drain();
  assert.equal(restart.calls.length, 1, "paste still waits for its decision");
  assert.equal((await prepare).ok, true, "tab opening does not wait for settings");
  recovered.resolve(json(stopped));
  assert.equal((await transfer).code, "feature_disabled");
  assert.equal(restartedWorker.operations.created.length, 1);
  assert.equal(restartedWorker.operations.sent.filter(({ message }) => message.type === "PASTE_CONTEXT").length, 0);
});

test("an early renewal failing across expiry forces a shared fresh check for joined and restarted workers", async () => {
  const { loadBackgroundForTransferTest } = require("./helpers/background-transfer");
  const source = { id: 5, url: "https://chatgpt.com/c/source", index: 0, windowId: 1 };
  const drain = () => new Promise(setImmediate);
  for (const restart of [false, true]) {
    const early = Promise.withResolvers();
    const recovered = Promise.withResolvers();
    const h = harness({ fetchImpl: () => {
      if (h.calls.length === 1) return json(defaults());
      if (h.calls.length === 2) return early.promise;
      return recovered.promise;
    } });
    await h.client.refresh();
    h.advance(INTERVAL_MS - 1000);
    const firstWorker = loadBackgroundForTransferTest({ sourceTab: source, remoteClient: h.client });
    firstWorker.lifecycle.alarm({ name: controls.ALARM });
    await drain();
    assert.equal(h.calls.length, 2);
    h.advance(1000);
    let active = h, worker = firstWorker, attempts;
    const click = () => [worker.prepare("gemini", source),
      worker.sendTransfer("gemini", null, false, null, source, "retry-crossing-expiry", true)];
    if (!restart) attempts = click();
    await drain();
    assert.equal(h.calls.length, 2, "paste shares the running renewal");
    assert.equal(firstWorker.operations.created.length, restart ? 0 : 1, "tab opening is independent");
    early.reject(new Error("early renewal timed out after freshness expired"));
    await drain();
    if (restart) {
      active = harness({ storage: h.storage, fetchImpl: () => recovered.promise });
      active.advance(INTERVAL_MS);
      worker = loadBackgroundForTransferTest({ sourceTab: source, remoteClient: active.client });
      attempts = click();
      await drain();
    }
    const expected = restart ? 1 : 3;
    const requested = active.calls.length;
    const openedBeforeDecision = worker.operations.created.length;
    recovered.resolve(json(stopped));
    assert.equal(requested, expected, "crossing the expiry must not spend the next real check");
    assert.equal(openedBeforeDecision, 1);
    assert.deepEqual((await Promise.all(attempts)).map(r => r.code), [undefined, "feature_disabled"]);
    assert.equal(worker.operations.created.length, 1);
    assert.equal(worker.operations.sent.filter(({ message }) => message.type === "PASTE_CONTEXT").length, 0);
  }
});

test("a due failure after a crossed renewal restores the offline throttle and retains a known stop", async () => {
  const early = Promise.withResolvers();
  const h = harness({ fetchImpl: () => {
    if (h.calls.length === 1) return json(stopped);
    if (h.calls.length === 2) return early.promise;
    throw new Error("still offline");
  } });
  await h.client.refresh();
  h.advance(INTERVAL_MS - 1000);
  const renewal = h.client.refresh({ proactive: true });
  await new Promise(setImmediate);
  h.advance(1001);
  const click = h.client.refresh();
  await new Promise(setImmediate);
  early.reject(new Error("renewal failed past expiry"));
  await renewal;
  assert.deepEqual(await click, validate(stopped));
  assert.equal(h.calls.length, 3, "one due attempt follows the failed early renewal");
  await new Promise(setImmediate);
  const restart = harness({ storage: h.storage, fetchImpl: () => assert.fail("ordinary failure must retain its retry throttle") });
  restart.advance(INTERVAL_MS + 1);
  for (const client of [h.client, restart.client]) {
    assert.deepEqual(await client.refresh(), validate(stopped));
    assert.deepEqual(await client.refresh({ proactive: true }), validate(stopped));
  }
  assert.equal(h.calls.length, 3);
  assert.equal(restart.calls.length, 0);
});

test("stalled cache saves never block a newer pause and write only the latest waiting snapshot", async () => {
  const writes = [];
  let next = defaults();
  const h = harness({ fetchImpl: () => json(next), save: (values, storage) => new Promise((resolve, reject) => {
    writes.push({ config: values[STORAGE_KEY].config,
      finish() { Object.assign(storage, values); resolve(); }, reject });
  }) });
  const finished = [];
  // Drain microtasks rather than letting a broken implementation hang the suite
  // while holding a mocked storage request.
  async function refreshWithoutFinishingSave(expected) {
    h.client.refresh().then(value => finished.push(value));
    await new Promise(setImmediate);
    assert.deepEqual(finished, [validate(expected)]);
    finished.length = 0;
  }

  await refreshWithoutFinishingSave(defaults());
  assert.equal(writes.length, 1);
  next = { version: 1, disabled: { automaticPaste: ["deepseek"] } };
  h.advance();
  await refreshWithoutFinishingSave(next);
  assert.equal(disabled(h.client.current(), "automaticPaste", "deepseek"), true);
  next = stopped;
  h.advance();
  await refreshWithoutFinishingSave(next);
  assert.equal(writes.length, 1, "no second writer may race the older save");

  writes[0].finish();
  await new Promise(setImmediate);
  assert.equal(writes.length, 2, "only the last pending snapshot is written");
  assert.deepEqual(writes[1].config, validate(stopped));
  assert.deepEqual(h.client.current(), validate(stopped), "the old allow reaching disk never changes the live pause");
  writes[1].finish();
  await new Promise(setImmediate);
  const restart = harness({ storage: h.storage, fetchImpl: () => assert.fail("the latest durable pause should survive restart") });
  // Match the simulated clock after the two refresh intervals.
  restart.advance();
  restart.advance();
  assert.deepEqual(await restart.client.refresh(), validate(stopped));
  assert.equal(restart.calls.length, 0);
});

test("a rejected cache save does not stall refresh or prevent the latest pause from being saved", async () => {
  const writes = [];
  let next = defaults();
  const h = harness({ fetchImpl: () => json(next), save: (values, storage) => new Promise((resolve, reject) => {
    writes.push({ finish() { Object.assign(storage, values); resolve(); }, reject });
  }) });
  await h.client.refresh();
  next = stopped;
  h.advance();
  assert.deepEqual(await h.client.refresh(), validate(stopped));
  assert.equal(writes.length, 1);
  writes[0].reject(new Error("storage unavailable"));
  await new Promise(setImmediate);
  assert.equal(writes.length, 2);
  writes[1].finish();
  await new Promise(setImmediate);
  assert.deepEqual(h.storage[STORAGE_KEY].config, validate(stopped));
});

test("HTTP, malformed, oversize and offline responses cannot undo a cached stop; a valid response can", async () => {
  for (const fetchImpl of [() => { throw Error("offline"); }, () => new Response("{}", { status: 503 }),
    () => new Response("not json", { headers: { "Content-Type": "application/json" } }),
    () => new Response("{}", { headers: { "Content-Type": "text/html" } }),
    () => json({ version: 2, disabled: {} }), () => json({ version: 1, disabled: { transfers: null } }),
    () => new Response(" ".repeat(8193), { headers: { "Content-Type": "application/json" } })]) {
    const h = harness({ storage: { [STORAGE_KEY]: { config: stopped, checkedAt: 1 } }, fetchImpl });
    assert.deepEqual(await h.client.refresh(), validate(stopped));
    assert.deepEqual(h.storage[STORAGE_KEY].config, validate(stopped));
    await h.client.refresh(); assert.equal(h.calls.length, 1, "failures also respect the one-minute retry limit");
  }
  const h = harness({ storage: { [STORAGE_KEY]: { config: stopped, checkedAt: 1 } }, fetchImpl: () => json(defaults()) });
  assert.deepEqual(await h.client.refresh(), defaults());
});

test("timeouts cover both headers and streamed body; late completion never changes accepted controls", async () => {
  let release;
  const h = harness({ timeoutMs: 15, storage: { [STORAGE_KEY]: { config: stopped, checkedAt: 1 } },
    fetchImpl: () => new Promise(resolve => { release = resolve; }) });
  assert.deepEqual(await h.client.refresh(), validate(stopped));
  release(json(defaults()));
  await new Promise(setImmediate);
  assert.deepEqual(h.client.current(), validate(stopped));
  const body = harness({ timeoutMs: 15, storage: h.storage, fetchImpl: () => new Response(new ReadableStream({ start() {} }),
    { headers: { "Content-Type": "application/json" } }) });
  body.advance();
  assert.deepEqual(await body.client.refresh(), validate(stopped));
  assert.equal(body.calls[0][1].signal.aborted, true);
});

test("first-install outage uses bundled defaults and a backward clock triggers a new bounded check", async () => {
  const h = harness({ fetchImpl: () => { throw Error("offline"); } });
  assert.deepEqual(await h.client.refresh(), defaults());
  const future = harness({ storage: { [STORAGE_KEY]: { config: stopped, checkedAt: 9000000 } } });
  await future.client.refresh(); assert.equal(future.calls.length, 1);
});

test("the published controls are valid, bypass CDN caches and add no host or API permissions", () => {
  const root = path.join(__dirname, "..");
  assert.notEqual(validate(require("../extension-controls.json")), null,
    "Emergency edits may intentionally disable features; CI must validate them without requiring enabled settings.");
  const vercel = require("../vercel.json");
  const headers = vercel.headers.find(entry => entry.source === "/extension-controls.json").headers;
  for (const key of ["Cache-Control", "CDN-Cache-Control", "Vercel-CDN-Cache-Control"])
    assert.equal(headers.find(header => header.key === key).value, "no-store");
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "extension/manifest.json")));
  assert.deepEqual(manifest.permissions, ["alarms", "scripting", "storage"]);
  assert.equal(manifest.host_permissions.length, 6);
  assert.deepEqual(manifest.content_scripts.find(entry => entry.js.includes("platform-content.js")).js,
    ["transfer-diagnostics.js", "remote-controls.js", "platform-content.js"]);
});
