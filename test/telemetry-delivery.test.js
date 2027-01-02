const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { clockTest } = require("./helpers/clock");

const SOURCE = fs.readFileSync(path.join(__dirname, "..", "extension", "summary-request-limits.js"), "utf8") + "\n"
  + fs.readFileSync(path.join(__dirname, "..", "extension", "transfer-diagnostics.js"), "utf8") + "\n"
  + fs.readFileSync(path.join(__dirname, "..", "extension", "background.js"), "utf8");
// Compile once; each worker still owns a fresh context, storage and lifecycle.
const COMPILED_WORKER = new vm.Script(SOURCE, { filename: "background.js" });
const LARGE_TRANSFER = fs.readFileSync(path.join(__dirname, "../extension/large-transfer.js"), "utf8");
const OUTBOX = "context-generator-telemetry-outbox-v1";
const ACTIVE = "context-generator-active-transfers-v1";
const DIAGNOSTICS = "context-generator-telemetry-diagnostics-v1";
const INSTALL = "context-generator-install-id-v1";
const NOW = Date.parse("2026-10-02T10:00:00.000Z");
const id = number => `11111111-1111-4111-8111-${String(number).padStart(12, "0")}`;
const success = () => ({ ok: true, status: 204 });
const rejection = (status, code, retryAfter = null) => ({
  ok: false, status, json: async () => ({ code, error: "SENSITIVE_RESPONSE_BODY" }),
  headers: { get: name => name === "retry-after" ? retryAfter : null }
});

function event(number = 1, overrides = {}) {
  return {
    attemptId: id(number), attemptedAt: "2026-10-02T09:59:00.000Z",
    sourcePlatform: "claude", destinationPlatform: "chatgpt", characterCount: 30,
    status: "started", lastStage: "capture_completed", failureReason: null, ...overrides
  };
}

function payload(number = 1, overrides = {}) {
  const input = event(number);
  return {
    attempt_id: input.attemptId, install_id: id(999), attempted_at: input.attemptedAt,
    source_platform: input.sourcePlatform, destination_platform: input.destinationPlatform,
    character_count: input.characterCount, status: input.status, last_stage: input.lastStage,
    failure_reason: input.failureReason, extension_version: "1.4.6", ...overrides
  };
}

function profile(local = {}, session = {}) {
  return { local: structuredClone(local), session: structuredClone(session) };
}

function worker(fetchImpl, shared = profile(), now = NOW, version = "1.4.6", consent = null, endpoints = null) {
  const listeners = {};
  const alarms = [];
  // Scoped timer tests supply a live clock; restart/retry fixtures can still
  // advance their explicit timestamp without scheduling real delays.
  const clock = typeof now === "function" ? { get now() { return now(); } } : { now };
  let uuidSequence = 5000;
  class ClockDate extends Date {
    constructor(...args) { super(...(args.length ? args : [clock.now])); }
    static now() { return clock.now; }
  }
  const addEvent = name => ({ addListener(fn) { listeners[name] = fn; } });
  const storageArea = values => ({
    get: async key => structuredClone(typeof key === "string" ? { [key]: values[key] } : values),
    set: async entries => Object.assign(values, structuredClone(entries))
  });
  const math = Object.create(Math);
  math.random = () => 0.5;
  const sandbox = {
    TextEncoder,
    TextDecoder,
    AbortController, URL, Date: ClockDate, Math: math, clearTimeout, setTimeout,
    console: { debug() {}, error() {}, log() {}, warn() {} },
    crypto: { randomUUID: () => id(uuidSequence++) },
    performance: { now: () => clock.now }, fetch: fetchImpl,
    chrome: {
      ...(consent ? { permissions: {
        getAll: () => consent.getAll ? consent.getAll() : Promise.resolve({ data_collection: consent.granted ? ["technicalAndInteraction"] : [] }),
        onRemoved: addEvent("permissionRemoved")
      } } : {}),
      action: { onClicked: addEvent("click"), setBadgeBackgroundColor: async () => {}, setBadgeText: async () => {} },
      alarms: { onAlarm: addEvent("alarm"), get: async name => alarms.find(a => a.name === name), clear: async () => true, create: (name, options) => alarms.push({ name, ...options }) },
      runtime: {
        id: "fixture-extension",
        getManifest: () => ({ version, ...(consent ? { browser_specific_settings: { gecko: {
          data_collection_permissions: { required: ["personalCommunications"], optional: ["technicalAndInteraction"] }
        } } } : {}) }), onInstalled: addEvent("installed"),
        onStartup: addEvent("startup"), onMessage: addEvent("message")
      },
      scripting: { executeScript: async () => {} },
      storage: { local: storageArea(shared.local), session: storageArea(shared.session), onChanged: addEvent("storageChanged") },
      tabs: { onRemoved: addEvent("removed"), onUpdated: addEvent("updated"), query: async () => [], create: async () => ({}), sendMessage: async () => ({}), update: async () => ({}) },
      windows: { update: async () => ({}) }
    }
  };
  vm.createContext(sandbox);
  new vm.Script(LARGE_TRANSFER).runInContext(sandbox);
  const workerSource = endpoints ? new vm.Script(SOURCE
    .replace(/(const SUMMARY_BACKEND_URL = )"[^"]+"/, (_, name) => name + JSON.stringify(endpoints.summary))
    .replace(/(const TELEMETRY_ENDPOINT_URL = )"[^"]+"/, (_, name) => name + JSON.stringify(endpoints.telemetry)),
    { filename: "background.js" }) : COMPILED_WORKER;
  workerSource.runInContext(sandbox);
  const evaluate = expression => new vm.Script(expression).runInContext(sandbox);
  return {
    shared, listeners, alarms, clock, evaluate,
    ack: input => new Promise(resolve => listeners.message({ type: "RECORD_TRANSFER_TELEMETRY", event: input }, { tab: { id: 42 } }, resolve)),
    async persisted() {
      for (let round = 0; round < 20; round++) {
        const chain = evaluate("telemetryWorkChain");
        await chain;
        if (chain === evaluate("telemetryWorkChain")) return;
      }
      throw new Error("storage queue did not settle");
    },
    async settled() {
      for (let round = 0; round < 20; round++) {
        const chains = evaluate("[telemetryWorkChain, telemetryDeliveryChain]");
        await Promise.all(chains);
        const next = evaluate("[telemetryWorkChain, telemetryDeliveryChain]");
        if (chains[0] === next[0] && chains[1] === next[1]) return;
      }
      throw new Error("telemetry did not settle");
    },
    async retry() {
      clock.now = Math.max(clock.now, shared.local[DIAGNOSTICS]?.retry?.nextAttemptAt || clock.now);
      listeners.alarm({ name: "retry-transfer-telemetry" });
      await this.settled();
    }
  };
}

function startOwnedPaste(background, { stalled = false } = {}) {
  background.evaluate(`
    checkTransferSource = async () => ({ id: 42 });
    chrome.tabs.get = async id => ({ id });
    chrome.tabs.sendMessage = ${stalled ? "() => new Promise(() => {})" : "async () => ({ ok: true })"};
    globalThis.fixturePasteTrace = { ...createBackgroundTrace(), operation: getTransferOperation("${id(1)}", { id: 42 }, Date.now() + 60000),
      deadlineAt: Date.now() + 60000, diagnostics: { version: 1 } };
  `);
  const pending = background.evaluate(`pasteIntoDestinationTab(84, "gemini", { ...DESTINATIONS.gemini, messageTimeoutMs: 1000 },
    "PRIVATE_CARRY", "${id(1)}", fixturePasteTrace)`);
  pending.catch(() => {});
  return pending;
}

test("active transfers share no progress with the relay until their own outcome", async () => {
  const sent = [];
  const background = worker(async (_, options) => { sent.push(JSON.parse(options.body)); return success(); });
  await background.settled();
  for (const number of [1, 2]) {
    for (const lastStage of ["intent_started", "capture_started", "capture_completed", "paste_started"]) {
      assert.equal((await background.ack(event(number, { lastStage }))).ok, true);
    }
  }
  await background.retry();
  assert.equal(sent.length, 0);
  assert.ok(background.shared.local[OUTBOX].every(entry => entry.payload.last_stage === "intent_started"));
  await background.ack(event(2, { status: "failed", lastStage: "paste_started", failureReason: "user_cancelled" }));
  await background.settled();
  assert.deepEqual(sent.map(report => report.failure_reason), ["user_cancelled"]);
  await background.ack(event(1, { status: "succeeded", lastStage: "completed" }));
  await background.settled();
  assert.deepEqual(sent.map(report => report.status), ["failed", "succeeded"]);
  assert.equal(background.shared.local[OUTBOX].length, 0);
});

for (const workerReceived of [false, true]) test(`slow paste posts one unfinished snapshot without a user action (worker receipt: ${workerReceived})`, async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW });
  const sent = [];
  let releasePost;
  const background = worker(async (_, options) => {
    sent.push(JSON.parse(options.body));
    if (sent.length === 1 && workerReceived) return new Promise(resolve => { releasePost = () => resolve(success()); });
    return success();
  }, profile(), () => Date.now());
  await background.settled();
  const transfer = event(1, { destinationPlatform: "deepseek" });
  await background.ack({ ...transfer, lastStage: "intent_started" });
  await background.ack({ ...transfer, lastStage: "paste_started" });
  if (workerReceived) background.evaluate(`
    const op = getTransferOperation("${id(1)}", { id: 42, url: "https://claude.ai/chat/source" }, Date.now() + 60000);
    op.destinationId = "deepseek";
    op.pasteProgress = { nativeSends: 1, diagnostics: { version: 1, delivery_events: [
      { event: "paste_start", at_ms: 0 }, { event: "message_send", at_ms: 14 }],
      paste_events: [{ event: "paste_start", at_ms: 0 }] } };
  `);
  t.mock.timers.tick(9999);
  await background.settled();
  assert.equal(sent.length, 0);
  t.mock.timers.tick(1);
  await background.persisted();
  await new Promise(setImmediate);
  assert.equal(sent.length, 1, "the live outbox must actually call the relay");
  const pending = sent[0];
  assert.equal(pending.status, "started");
  assert.equal(pending.failure_reason, null);
  assert.equal(pending.last_stage, "paste_started");
  assert.equal(pending.completed_at, undefined);
  assert.equal(pending.diagnostics.message_attempts, workerReceived ? 1 : undefined);
  assert.equal(!!pending.diagnostics.paste_events, workerReceived);
  assert.ok(pending.diagnostics.delivery_events.some(e => e.event === "paste_verify" && e.code === "paste_unconfirmed"
    && e.at_ms === NOW - Date.parse(transfer.attemptedAt) + 10000));
  await background.ack({ ...transfer, lastStage: "paste_started" });
  t.mock.timers.tick(workerReceived ? 1 : 20000);
  await background.persisted();
  assert.equal(sent.length, 1, "progress stays deferred after the one snapshot");
  await background.ack({ ...transfer, lastStage: "completed", status: "succeeded" });
  releasePost?.(); // Completing an older in-flight POST must not remove the terminal revision.
  await background.settled();
  assert.deepEqual(sent.map(p => [p.attempt_id, p.status]), [[id(1), "started"], [id(1), "succeeded"]]);
  assert.deepEqual(background.shared.local[OUTBOX], []);
});

test("confirmed or cancelled pastes do not send a ten-second progress report", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW });
  const sent = [];
  const background = worker(async (_, options) => { sent.push(JSON.parse(options.body)); return success(); }, profile(), () => Date.now());
  await background.settled();
  for (const n of [1, 2]) {
    await background.ack(event(n, { destinationPlatform: "gemini", lastStage: "intent_started" }));
    await background.ack(event(n, { destinationPlatform: "gemini", lastStage: "paste_started" }));
  }
  await startOwnedPaste(background);
  assert.equal((await pasteCheckpoint(background, "verified", { paste_populated: true })).ok, true);
  await background.ack(event(2, { destinationPlatform: "gemini", lastStage: "paste_started", status: "failed", failureReason: "user_cancelled" }));
  t.mock.timers.tick(10000);
  await background.settled();
  assert.deepEqual(sent.map(p => [p.attempt_id, p.status]), [[id(2), "failed"]]);
});

test("worker restart recovers the latest deferred progress without inventing a result", async () => {
  const background = worker(() => assert.fail("sent early"));
  await background.settled();
  await background.ack(event(1, { lastStage: "intent_started" }));
  await background.ack(event(1, { lastStage: "paste_started" }));
  await background.settled();
  const sent = [];
  const restarted = worker(async (_, options) => { sent.push(JSON.parse(options.body)); return success(); }, background.shared);
  await restarted.settled();
  assert.deepEqual(sent.map(report => [report.status, report.last_stage]), [["started", "paste_started"]]);
});

async function startDeferredCapture(background, deadlineAt) {
  const transfer = event(1, { attemptedAt: new Date(background.clock.now).toISOString() });
  await background.ack({ ...transfer, lastStage: "intent_started", characterCount: 0 });
  const reply = await new Promise(resolve => background.listeners.message({
    type: "EXTEND_DOM_CAPTURE_DEADLINE", transferId: id(1), deadlineAt
  }, { id: "fixture-extension", frameId: 0, tab: { id: 42, url: "https://claude.ai/chat/source" } }, resolve));
  assert.equal(reply.ok, true);
  await background.persisted();
  await background.ack({ ...transfer, lastStage: "capture_started", characterCount: 300000,
    diagnostics: { version: 1, capture_chars: 300000, last_operation: "capture_dom" } });
  await background.settled();
  assert.equal(background.shared.local[OUTBOX][0].payload.last_stage, "intent_started");
  assert.equal(background.shared.session[ACTIVE][id(1)].outboxPending, true);
}

for (const release of ["timer", "restart", "another transfer"]) clockTest(`deferred capture retains its newest unfinished checkpoint after operation expiry (${release})`, async t => {
  const sent = [];
  const fetch = async (_, options) => { sent.push(JSON.parse(options.body)); return success(); };
  const background = worker(fetch, profile(), () => Date.now());
  await background.settled();
  const deadlineAt = Date.now() + 26 * 60000;
  await startDeferredCapture(background, deadlineAt);
  assert.equal(sent.length, 0);

  // The 3-minute release timer checks at minutes 3, 6, ... 27. The
  // operation ends at minute 26; no cleanup path may discard its checkpoint.
  let recovered = background;
  for (let n = 0; n < 9; n++) {
    t.mock.timers.tick(3 * 60000);
    await background.settled();
    if (n < 8) assert.equal(sent.length, 0, "live transfer must stay deferred");
    if (n === 7 && release !== "timer") {
      if (release === "another transfer") {
        // A continuing unrelated capture uses persist, rather than restore.
        await background.ack(event(2, { attemptedAt: new Date(Date.now()).toISOString(), lastStage: "intent_started" }));
        t.mock.timers.tick(2 * 60000 + 1000);
        await background.ack(event(2, { attemptedAt: new Date(Date.now() - (2 * 60000 + 1000)).toISOString(), lastStage: "capture_started" }));
      } else {
        // Lose the worker and its timers after the operation deadline.
        background.evaluate(`for (const timer of deferredReports.values()) clearTimeout(timer)`);
        t.mock.timers.tick(2 * 60000 + 1000);
        recovered = worker(fetch, background.shared, () => Date.now());
      }
      await recovered.settled();
      break;
    }
  }
  assert.deepEqual(sent.map(report => [report.status, report.last_stage, report.character_count]),
    [["started", "capture_started", 300000]]);
  assert.equal(sent[0].diagnostics.capture_chars, 300000);
  assert.equal(sent[0].failure_reason, null);
  assert.equal(sent[0].completed_at, undefined);
  assert.equal(recovered.shared.session[ACTIVE][id(1)], undefined, "expired progress is no longer an active transfer");
  assert.equal(recovered.evaluate(`activeTransferSourceTabs.has("${id(1)}")`), false);
  if (release !== "another transfer") {
    // A later tab close cannot manufacture a terminal outcome for expired work.
    await recovered.listeners.removed(42);
    await recovered.settled();
    assert.equal(sent.length, 1);
    assert.deepEqual(recovered.shared.local[OUTBOX], []);
  } else {
    assert.ok(recovered.shared.session[ACTIVE][id(2)], "the other capture stays deferred");
  }
});

test("deferred snapshots still expire beyond the bounded recovery window", async () => {
  const sent = [];
  const fetch = async (_, options) => { sent.push(JSON.parse(options.body)); return success(); };
  const background = worker(fetch);
  await background.settled();
  const deadlineAt = NOW + 26 * 60000;
  await startDeferredCapture(background, deadlineAt);
  const restarted = worker(fetch, background.shared, deadlineAt + 6 * 60000 + 1);
  await restarted.settled();
  assert.deepEqual(sent.map(report => report.last_stage), ["intent_started"], "only the older durable intent remains");
  assert.equal(restarted.shared.local[DIAGNOSTICS].counts.expired_progress, 1);
  assert.deepEqual(restarted.shared.session[ACTIVE], {});
});

clockTest("a rejected expired-progress queue write retains the checkpoint for ordinary retry", async t => {
  const sent = [];
  const background = worker(async (_, options) => { sent.push(JSON.parse(options.body)); return success(); }, profile(), () => Date.now());
  await background.settled();
  await startDeferredCapture(background, Date.now() + 26 * 60000);
  background.evaluate(`globalThis.originalLocalWrite = chrome.storage.local.set;
    chrome.storage.local.set = async values => {
      if (values["${OUTBOX}"]?.some(entry => entry.payload.last_stage === "capture_started")) throw new Error("outbox unavailable");
      return originalLocalWrite(values);
    }`);
  for (let n = 0; n < 9; n++) {
    t.mock.timers.tick(3 * 60000);
    await background.settled();
  }
  assert.ok(background.shared.session[ACTIVE][id(1)]?.outboxPending, "failed append must not erase the newest checkpoint");
  background.evaluate("chrome.storage.local.set = originalLocalWrite");
  background.listeners.alarm({ name: "retry-transfer-telemetry" });
  await background.settled();
  assert.deepEqual(sent.map(report => report.last_stage).at(-1), "capture_started");
  assert.equal(sent.at(-1).status, "started");
  assert.deepEqual(background.shared.session[ACTIVE], {});
});

test("Firefox: declined diagnostics discard old queues and do not record new attempts", async () => {
  const consent = { granted: false };
  const shared = profile({ [OUTBOX]: [{ payload: payload(), deliveryId: id(44) }] });
  const background = worker(() => assert.fail("opted-out telemetry must not leave the browser"), shared, NOW, "1.4.36", consent);
  await background.settled();
  assert.equal((await background.ack(event())).ok, false);
  await background.settled();
  assert.deepEqual(shared.local[OUTBOX], []);
  assert.deepEqual(shared.local[ACTIVE], {});
  assert.equal(shared.local[INSTALL], undefined);
  assert.equal(background.evaluate("preparedSummaryTelemetry.size"), 0);
});

test("an accepted clipping observation reaches only consented diagnostics, not the failure outcome", async () => {
  const { validateTelemetryPayload } = require("../api/telemetry-validation");
  const edge = await import("../supabase/functions/transfer-telemetry/validation.mjs");
  const marker = { event: "paste_verify", at_ms: 550, code: "paste_unconfirmed" };
  const completed = event(1, { status: "succeeded", lastStage: "completed", diagnostics: {
    version: 1, paste_populated: true, paste_events: [marker, { event: "paste_complete", at_ms: 551 }]
  } });
  for (const granted of [true, false]) {
    const posts = [];
    const background = worker((_url, options) => { posts.push(JSON.parse(options.body)); return success(); },
      profile(), NOW, "1.4.36", { granted });
    await background.settled();
    assert.equal((await background.ack(completed)).ok, granted);
    await background.settled();
    assert.deepEqual(background.shared.local[OUTBOX] || [], []);
    if (!granted) {
      await startOwnedPaste(background);
      assert.equal((await pasteCheckpoint(background, "verified", { paste_populated: true, paste_events: [marker] })).ok, false);
      assert.deepEqual(posts, []);
      assert.deepEqual(background.shared.local[ACTIVE], {});
      assert.equal(background.shared.local[INSTALL], undefined);
      continue;
    }
    assert.equal(posts.length, 1);
    for (const validate of [validateTelemetryPayload, edge.validateTelemetryPayload]) {
      const allowed = validate(posts[0]);
      assert.deepEqual(allowed.diagnostics.paste_events[0], marker);
      assert.equal(allowed.diagnostics.error_code, undefined);
      assert.equal(allowed.status, "succeeded");
      assert.equal(allowed.last_stage, "completed");
      assert.equal(allowed.failure_reason, null);
    }
  }
});

test("Firefox: consent revocation aborts delivery and drops retries without breaking the worker", async () => {
  const consent = { granted: true };
  let requestSignal;
  const background = worker((_url, options) => new Promise((resolve, reject) => {
    requestSignal = options.signal;
    options.signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
  }), profile(), NOW, "1.4.36", consent);
  await background.settled();
  await background.ack(event());
  for (let index = 0; index < 20 && !requestSignal; index++) await new Promise(setImmediate);
  assert.ok(requestSignal);
  background.evaluate(`
    globalThis.stops = [];
    chrome.tabs.query = async () => [{id: 1, url: "https://chatgpt.com/c/test"}, {id: 2, url: "https://example.org"}];
    chrome.tabs.sendMessage = async (id, message) => stops.push([id, message.type]);
  `);
  consent.granted = false;
  background.listeners.permissionRemoved({ data_collection: ["technicalAndInteraction"] });
  await background.settled();
  assert.equal(requestSignal.aborted, true);
  assert.deepEqual(structuredClone(background.evaluate("stops")), [[1, "STOP_FOLLOW_UP_OBSERVATION"]]);
  assert.deepEqual(background.shared.local[OUTBOX], []);
  assert.equal((await background.ack(event(2))).ok, false);
});

test("Firefox: diagnostics fail closed if the browser cannot read consent", async () => {
  const background = worker(() => assert.fail("unknown consent cannot transmit"), profile(), NOW, "1.4.36",
    { getAll: async () => { throw new Error("unavailable"); } });
  await background.settled();
  assert.equal((await background.ack(event())).ok, false);
});

function recoveryCheckpoint(background, checkpoint, options = {}, sender = {}) {
  return new Promise(resolve => background.listeners.message({ type: "RECORD_RECOVERY_CHECKPOINT", transferId: id(1),
    destination: "gemini", checkpoint, surface: "dialog", ...options },
  { id: "fixture-extension", frameId: 0, tab: { id: 42, url: "https://claude.ai/new" }, ...sender }, resolve));
}

test("destination observations wait for cold identity storage and survive an already queued terminal report", async () => {
  const delivered = [];
  const background = worker(async (_url, options) => { delivered.push(JSON.parse(options.body)); return success(); });
  await background.settled();
  blockStorage(background, "local", "get");
  const initial = background.ack(event(1, { destinationPlatform: "gemini" }));
  await new Promise(setImmediate);
  assert.equal(background.evaluate(`activeTransferTelemetry.has("${id(1)}")`), false);
  background.evaluate(`recordDestinationObservation(getTransferOperation("${id(1)}", { id: 42 }, Date.now()+60000),
    "destination_prepare", {}, { destination: DESTINATIONS.gemini })`);
  const terminal = background.ack(event(1, { destinationPlatform: "gemini", status: "failed", lastStage: "paste_started", failureReason: "paste_failed" }));
  background.evaluate("releaseStorage()");
  await Promise.all([initial, terminal]);
  await background.settled();
  assert.equal(delivered.at(-1).status, "failed");
  assert.equal(delivered.at(-1).diagnostics.delivery_events[0].event, "destination_prepare");
});

test("pending JSON checkpoints persist the newest milestone through offline delivery and worker restart", async () => {
  const background = worker(async () => { throw new Error("offline"); });
  await background.settled();
  for (const [seq, step] of [[1, "request"], [2, "read"], [1, "request"]]) {
    await background.ack(event(1, { lastStage: "capture_started", diagnostics: { version: 1, json_attempts: [{
      mode: "fresh", outcome: "started", step, step_stage: "history", history_request_sent: true, progress_seq: seq
    }] } }));
  }
  await background.settled();
  assert.equal(background.shared.local[OUTBOX][0].payload.diagnostics.json_attempts[0].step, "read");
  const delivered = [];
  const restarted = worker(async (_url, options) => { delivered.push(JSON.parse(options.body)); return success(); }, background.shared);
  await restarted.settled();
  await restarted.retry();
  assert.equal(delivered.at(-1).diagnostics.json_attempts[0].step, "read");
  assert.equal(delivered.at(-1).diagnostics.json_attempts[0].outcome, "started");
});

test("copy recovery enriches a failed transfer without replacing terminal facts, including after worker restart", async () => {
  const background = worker(async () => { throw new Error("offline"); });
  await background.settled();
  await background.ack(event(1, { destinationPlatform: "gemini", status: "failed", lastStage: "paste_started", failureReason: "paste_failed",
    diagnostics: { version: 1, error_code: "message_timeout", message_reply: "timeout" } }));
  assert.equal((await recoveryCheckpoint(background, "box_shown")).ok, true);
  assert.equal((await recoveryCheckpoint(background, "copy_succeeded", { method: "native" })).ok, true);
  assert.equal((await recoveryCheckpoint(background, "copy_succeeded", { method: "native" })).ok, false);
  await background.ack(event(1, { destinationPlatform: "gemini", status: "succeeded", lastStage: "completed",
    diagnostics: { version: 1, error_code: "editor_missing", recovery_events: [] } }));
  await background.settled();
  const queued = background.shared.local[OUTBOX][0].payload;
  assert.equal(queued.status, "failed");
  assert.equal(queued.failure_reason, "paste_failed");
  assert.equal(queued.diagnostics.error_code, "message_timeout");
  assert.deepEqual(queued.diagnostics.recovery_events.map(entry => entry.event), ["box_shown", "copy_succeeded"]);
  const delivered = [];
  const restarted = worker(async (_url, options) => { delivered.push(JSON.parse(options.body)); return success(); }, background.shared);
  await restarted.settled();
  await restarted.retry();
  assert.deepEqual(delivered.at(-1).diagnostics, queued.diagnostics);
  assert.equal((await recoveryCheckpoint(restarted, "copy_failed", { method: "manual_selection" })).ok, true);
  await restarted.settled();
  assert.equal(delivered.at(-1).status, "failed");
  assert.equal(delivered.at(-1).diagnostics.recovery_events.length, 3);
});

test("recovery checkpoints require an owned source or dispatched destination and reject private fields", async () => {
  const background = worker(async () => success());
  await background.settled();
  await background.ack(event(1, { destinationPlatform: "gemini", lastStage: "paste_started" }));
  for (const sender of [{ id: "other-extension" }, { frameId: 1 }, { tab: { id: 85, url: "https://gemini.google.com/app" } },
    { tab: { id: 42, url: "https://chatgpt.com/" } }])
    assert.equal((await recoveryCheckpoint(background, "box_shown", {}, sender)).ok, false);
  assert.equal((await recoveryCheckpoint(background, "copy_succeeded")).ok, false);
  assert.equal((await recoveryCheckpoint(background, "copy_failed", { method: "native", text: "PRIVATE" })).ok, false);
  await startOwnedPaste(background);
  background.evaluate("fixturePasteTrace.operation.tabIds.add(84)");
  assert.equal((await recoveryCheckpoint(background, "copy_unconfirmed", { method: "clipboard", stopConfirmed: false },
    { tab: { id: 84, url: "https://gemini.google.com/app" } })).ok, true);
  await background.settled();
  const active = background.evaluate(`activeTransferTelemetry.get("${id(1)}")`);
  assert.equal(active.diagnostics.recovery_events[0].side, "destination");
  assert.equal(active.diagnostics.recovery_events[0].stop_confirmed, false);
  assert.equal(active.status, "started");
});

test("post-terminal retention reports preserve success and reject blaming the user or an unknown actor", async () => {
  const background = worker(async () => { throw new Error("offline"); }); await background.settled();
  await background.ack(event(1, { destinationPlatform: "gemini", lastStage: "paste_started" })); await startOwnedPaste(background);
  background.evaluate("fixturePasteTrace.operation.tabIds.add(84)");
  await background.ack(event(1, { destinationPlatform: "gemini", status: "succeeded", lastStage: "completed" }));
  const sender = { tab: { id: 84, url: "https://gemini.google.com/app" } };
  for (const cause of ["user", "unknown"]) assert.equal((await recoveryCheckpoint(background, "retention_failed",
    { surface: "retention", cause, reason: "paste_not_retained" }, sender)).ok, false);
  assert.equal((await recoveryCheckpoint(background, "retention_user_handled", { surface: "retention", cause: "user" }, sender)).ok, true);
  await background.settled();
  const payload = background.shared.local[OUTBOX][0].payload;
  assert.equal(payload.status, "succeeded"); assert.equal(payload.failure_reason, null);
  assert.equal(payload.diagnostics.recovery_events[0].event, "retention_user_handled");
});

function pasteCheckpoint(background, checkpoint, diagnostics = {}, sender = {}, overrides = {}) {
  return new Promise(resolve => background.listeners.message({ type: "RECORD_PASTE_CHECKPOINT", transferId: id(1),
    destination: "gemini", checkpoint, diagnostics: { version: 1, ...diagnostics }, ...overrides },
  { id: "fixture-extension", frameId: 0, tab: { id: 84, url: "https://gemini.google.com/app" }, ...sender }, resolve));
}

clockTest("composer-search observations persist without a ready editor and reject bursts or late scans", async t => {
  t.mock.timers.setTime(NOW);
  const background = worker(async () => { throw new Error("offline"); }, profile(), () => Date.now());
  await background.settled();
  await background.ack(event(1, { destinationPlatform: "gemini", lastStage: "paste_started" }));
  const pending = startOwnedPaste(background, { stalled: true });
  await new Promise(setImmediate);
  const scan = { editor_seen: false, editor_match_count: 2, editor_ready_count: 0, editor_disabled_count: 2,
    destination_loading: true, destination_error_prompt: false, destination_challenge_prompt: true };
  assert.equal((await pasteCheckpoint(background, "searching", scan)).ok, true);
  assert.equal((await pasteCheckpoint(background, "searching", scan)).ok, false);
  await background.settled();
  assert.equal(background.shared.local[OUTBOX][0].payload.diagnostics.editor_disabled_count, 2);
  assert.equal(background.shared.local[OUTBOX][0].payload.diagnostics.destination_challenge_prompt, true);
  assert.equal(background.shared.local[OUTBOX][0].payload.diagnostics.last_operation, "editor_wait");
  assert.equal((await pasteCheckpoint(background, "editor_found", { editor_seen: true })).ok, true);
  assert.equal((await pasteCheckpoint(background, "searching", scan)).ok, false);
  await assert.rejects(pending);
});

function blockStorage(background, area, method) {
  background.evaluate(`globalThis.originalStorageMethod = chrome.storage.${area}.${method};
    globalThis.storageBlock = new Promise(resolve => { globalThis.releaseStorage = resolve; });
    globalThis.storageBlocked = new Promise(resolve => { globalThis.noteStorageBlocked = resolve; });
    chrome.storage.${area}.${method} = async (...args) => {
      noteStorageBlocked();
      await storageBlock;
      return originalStorageMethod(...args);
    };`);
  const release = () => background.evaluate(`chrome.storage.${area}.${method} = originalStorageMethod; releaseStorage();`);
  release.began = background.evaluate("storageBlocked");
  return release;
}

function summaryWithin(background, deadlineAt = null, conversation = "Complete captured transcript", transferId = id(1)) {
  let timeout;
  const request = new Promise(resolve => background.listeners.message({
    type: "SUMMARIZE_WITH_BACKEND", conversation, transferId, deadlineAt
  }, {}, resolve));
  const observed = Promise.race([request, new Promise(resolve => { timeout = setTimeout(() => resolve(null), 1100); })])
    .finally(() => clearTimeout(timeout));
  return { request, observed };
}

for (const recovered of [true, false]) clockTest(`browser response failures survive ${recovered ? "retry success" : "two failed reads"}, stale progress and worker restart`, async t => {
  t.mock.timers.setTime(NOW);
  let requests = 0;
  const background = worker((url, options) => {
    if (!url.endsWith("/api/summarize")) return rejection(503, "temporary_unavailable");
    requests++;
    return { ok: true, status: 200, headers: new Headers({ "x-vercel-id": "PRIVATE_REQUEST_ID" }), json: async () => {
      if (recovered && requests === 2) return { summary: "PRIVATE_COMPLETE_SUMMARY" };
      throw new TypeError("PRIVATE_NETWORK_EXCEPTION https://PRIVATE/file.txt");
    } };
  }, profile(), () => Date.now());
  await background.settled();
  await background.ack(event());
  const result = await summaryWithin(background, null, "PRIVATE_CHAT_SENTINEL").request;
  assert.equal(result.ok, recovered);
  assert.equal(requests, 2);
  await background.settled();
  const records = JSON.parse(JSON.stringify(result.diagnostics.summary_response_failures));
  assert.equal(records.length, recovered ? 1 : 2);
  assert.deepEqual(records.map(record => record.attempt), recovered ? [1] : [1, 2]);
  assert.equal(records[0].reason, "body_read_failed");
  // Delayed source progress and terminal snapshots can contain less evidence.
  await background.ack(event(1, { diagnostics: { version: 1, summary_response_failures: records.slice(0, 1) } }));
  await background.ack(event(1, { status: recovered ? "succeeded" : "failed",
    lastStage: recovered ? "completed" : "summary_response_started", failureReason: recovered ? null : "summary_failed",
    diagnostics: { version: 1, summary_response_failures: records.slice(0, 1) } }));
  await background.settled();
  assert.deepEqual(background.shared.local[OUTBOX][0].payload.diagnostics.summary_response_failures, records);
  const delivered = [];
  const restarted = worker((_url, options) => { delivered.push(JSON.parse(options.body)); return success(); },
    background.shared, background.shared.local[DIAGNOSTICS].retry.nextAttemptAt);
  await restarted.settled();
  assert.deepEqual(delivered.at(-1).diagnostics.summary_response_failures, records);
  assert.equal(delivered.at(-1).status, recovered ? "succeeded" : "failed");
  assert.doesNotMatch(JSON.stringify(delivered), /PRIVATE|https:|filename|stack|"headers"|"summary"/);
});

clockTest("large fetch failure survives local recovery, stale source reports and worker restart without source acknowledgement", async t => {
  t.mock.timers.setTime(NOW);
  const background = worker(url => {
    if (new URL(url).pathname === "/api/large-summary") throw new TypeError("PRIVATE_CONNECTION_ERROR https://PRIVATE/file.txt");
    return rejection(503, "temporary_unavailable");
  }, profile(), () => Date.now());
  await background.settled(); await background.ack(event());
  // Stay above the ordinary route ceiling so the failed fetch is a multipart request.
  const result = await summaryWithin(background, null, "x".repeat(3004376)).request;
  assert.equal(result.ok, false);
  assert.equal(result.diagnostics.error_code, "summary_transport_failed");
  await background.settled();
  const observed = background.shared.local[OUTBOX][0].payload.diagnostics.summary_response_failures;
  assert.equal(observed[0].reason, "fetch_failed");
  assert.equal(observed[0].http_status, undefined);
  // This terminal source report deliberately has none of the worker evidence.
  await background.ack(event(1, { status: "failed", lastStage: "summary_completed", failureReason: "summary_failed",
    reportedModel: "local-direct", diagnostics: { version: 1, summary_mode: "local_fallback" } }));
  await background.settled();
  const delivered = [];
  const restarted = worker((_url, options) => { delivered.push(JSON.parse(options.body)); return success(); },
    background.shared, background.shared.local[DIAGNOSTICS].retry.nextAttemptAt);
  await restarted.settled();
  assert.deepEqual(delivered.at(-1).diagnostics.summary_response_failures, observed);
  assert.equal(delivered.at(-1).diagnostics.summary_mode, "local_fallback");
  assert.doesNotMatch(JSON.stringify(delivered), /PRIVATE|https:|stack|headers|receipt/);
});

test("worker queues the failed response before a retry or source reply completes", async () => {
  let requests = 0, finish, began;
  const retryBegan = new Promise(resolve => { began = resolve; });
  const background = worker(url => {
    if (!url.endsWith("/api/summarize")) return rejection(503, "temporary_unavailable");
    requests++;
    return { ok: true, status: 200, json: () => {
      if (requests === 1) return Promise.reject(new TypeError("PRIVATE_CONNECTION_ERROR"));
      began();
      return new Promise(resolve => { finish = resolve; });
    } };
  });
  await background.settled(); await background.ack(event());
  const pending = summaryWithin(background).request;
  await retryBegan;
  try {
    await background.settled();
    const checkpoint = background.shared.local[OUTBOX][0].payload.diagnostics;
    assert.ok(checkpoint);
    assert.equal(checkpoint.summary_response_failures[0].attempt, 1);
  } finally {
    finish({ summary: "Complete carry" });
    assert.equal((await pending).ok, true);
    await background.settled();
  }
});

test("optional response logging never waits for stalled storage before retrying and returning a summary", async () => {
  let requests = 0;
  const background = worker(url => {
    if (!url.endsWith("/api/summarize")) return success();
    requests++;
    return { ok: true, status: 200, json: async () => {
      if (requests === 1) throw new TypeError("PRIVATE_CONNECTION_ERROR");
      return { summary: "Complete carry" };
    } };
  });
  await background.settled(); await background.ack(event()); await background.settled();
  const release = blockStorage(background, "local", "set");
  try {
    const result = await summaryWithin(background).observed;
    assert.equal(result?.ok, true);
    assert.equal(result.diagnostics.summary_response_failures.length, 1);
    assert.equal(requests, 2);
  } finally { release(); await background.settled(); }
});

test("worker teardown cannot turn toolbar badge updates into uncaught rejections", async () => {
  const background = worker(success);
  await background.settled();
  for (const method of ["setBadgeBackgroundColor", "setBadgeText"]) {
    background.evaluate(`globalThis.originalBadgeMethod = chrome.action.${method};
      chrome.action.${method} = async () => { throw new Error("No SW"); };`);
    await assert.doesNotReject(async () => background.evaluate('setBadge("ERR", "#b42318", 0)'));
    await assert.doesNotReject(async () => background.evaluate("clearBadge()"));
    background.evaluate(`chrome.action.${method} = originalBadgeMethod;`);
  }
  background.evaluate(`globalThis.originalTimeout = setTimeout;
    setTimeout = callback => { globalThis.badgeTimer = callback; };`);
  await background.evaluate('setBadge("OK", "#1f8f4d", 2500)');
  background.evaluate(`setTimeout = originalTimeout;
    chrome.action.setBadgeText = async () => { throw new Error("No SW"); };`);
  await assert.doesNotReject(async () => background.evaluate("badgeTimer()"));
  background.evaluate(`globalThis.pickerCalls = 0;
    chrome.tabs.sendMessage = async () => { pickerCalls++; return { ok: true }; };`);
  await assert.doesNotReject(async () => background.listeners.click({ id: 42, url: "https://claude.ai/chat/example" }));
  assert.equal(background.evaluate("pickerCalls"), 1, "an optional badge failure cannot block the toolbar picker");
  await assert.doesNotReject(async () => background.listeners.click({ id: 43, url: "https://example.com/" }));
  background.listeners.message({ type: "CONTEXT_TRANSFER_ERROR", error: "fixture failure" }, {}, () => {});
  await new Promise(setImmediate);
});

test("raw transcript storage events handle a stopped worker without changing the saved receipt", async () => {
  const background = worker(success);
  await background.settled();
  background.evaluate('chrome.alarms.create = async () => { throw new Error("No SW"); };');
  const key = "context-generator-last-transfer-stats-v1";
  const stats = { rawScrapedText: "PRIVATE_TRANSCRIPT_SENTINEL", rawScrapedTextExpiresAt: new Date(NOW + 60000).toISOString() };
  background.shared.local[key] = structuredClone(stats);
  background.listeners.storageChanged({ [key]: { newValue: stats } }, "local");
  await new Promise(setImmediate);
  assert.deepEqual(background.shared.local[key], stats);
});

test("failed retry alarms retain queued reports for the next worker startup", async () => {
  for (const failure of ["throw", "reject"]) {
    const shared = profile();
    const background = worker(() => rejection(503, "temporary"), shared);
    await background.settled();
    background.evaluate(`chrome.alarms.create = ${failure === "reject" ? "async " : ""}() => { throw new Error("No SW"); };`);
    assert.equal((await background.ack(event(72))).ok, true);
    await background.settled();
    await new Promise(setImmediate);
    assert.equal(shared.local[OUTBOX].length, 1);
    assert.ok(shared.local[DIAGNOSTICS].retry.nextAttemptAt > NOW);
    const deliveries = [];
    const restarted = worker((_url, options) => { deliveries.push(JSON.parse(options.body)); return success(); },
      shared, shared.local[DIAGNOSTICS].retry.nextAttemptAt);
    await restarted.settled();
    assert.equal(shared.local[OUTBOX].length, 0);
    assert.ok(deliveries.some(row => row.attempt_id === id(72)));
  }
});

test("raw transcript expiry removes only private text at the deadline and recovers legacy receipts", async () => {
  const key = "context-generator-last-transfer-stats-v1";
  const day = 24 * 60 * 60 * 1000;
  for (const kind of ["scheduled", "legacy", "missing time"]) {
    const metadata = { status: "completed", model: "gemini-3.6-flash", diagnostics: { version: 1, paste_populated: true },
      ...(kind === "missing time" ? {} : { completedAt: new Date(NOW - day).toISOString() }) };
    const stats = { ...metadata, rawScrapedText: "PRIVATE_TRANSCRIPT_SENTINEL",
      ...(kind === "scheduled" ? { rawScrapedTextExpiresAt: new Date(NOW + day).toISOString() } : {}) };
    const shared = profile({ [key]: stats });
    const background = worker(success, shared);
    await background.settled();
    await new Promise(setImmediate);
    if (kind === "scheduled") {
      assert.deepEqual(shared.local[key], stats, "Unexpired text must remain available");
      const alarmName = background.evaluate("RAW_TRANSCRIPT_EXPIRY_ALARM");
      assert.ok(background.alarms.some(alarm => alarm.name === alarmName && alarm.when === NOW + day));
      background.clock.now = NOW + day;
      background.listeners.alarm({ name: alarmName });
      await new Promise(setImmediate);
    }
    assert.deepEqual(shared.local[key], metadata, `${kind}: keep the complete receipt after removing expired text`);
    assert.doesNotMatch(JSON.stringify(shared.local[key]), /PRIVATE_TRANSCRIPT_SENTINEL/);
  }
});

test("slow delivery never blocks durable terminal appends, and acknowledgement preserves newer revisions", async () => {
  let release;
  let requestStarted;
  const began = new Promise(resolve => { requestStarted = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  const requests = [];
  const background = worker(async (_url, options) => {
    requests.push(JSON.parse(options.body));
    if (requests.length === 1) { requestStarted(); await blocked; }
    return success();
  });
  await background.settled();
  await background.ack(event());
  await began;
  assert.equal((await background.ack(event(1, {
    status: "failed", lastStage: "paste_started", failureReason: "paste_failed"
  }))).ok, true);
  await background.ack(event(2));
  await background.persisted();
  assert.equal(background.shared.local[OUTBOX].length, 2);
  assert.equal(background.shared.local[OUTBOX][0].payload.status, "failed");
  release();
  await background.settled();
  assert.deepEqual(requests.map(input => [input.attempt_id, input.status]), [[id(1), "started"], [id(1), "failed"], [id(2), "started"]]);
  assert.deepEqual(background.shared.local[OUTBOX], []);
});

test("legacy queues compact per attempt and deliver terminal outcomes then receipts before progress", async () => {
  const inputs = [
    payload(1), payload(1, { last_stage: "summary_completed" }), payload(2),
    payload(3, { status: "failed", last_stage: "paste_started", failure_reason: "paste_failed" }),
    payload(4, { last_stage: "summary_completed", summary_proof: "a".repeat(64) })
  ];
  const shared = profile({ [OUTBOX]: inputs.map((input, index) => ({ deliveryId: id(200 + index), payload: input })) });
  const delivered = [];
  const background = worker(async (_url, options) => { delivered.push(JSON.parse(options.body)); return success(); }, shared);
  await background.settled();
  assert.deepEqual(delivered.map(input => input.attempt_id), [id(3), id(4), id(1), id(2)]);
  assert.equal(delivered[2].last_stage, "summary_completed");
  assert.equal(delivered[0].completed_at, undefined, "legacy completion times must remain unknown");
  assert.deepEqual(shared.local[OUTBOX], []);
});

test("permanent rejected entries are quarantined without blocking valid terminal reports", async () => {
  const shared = profile({ [OUTBOX]: [1, 2].map(number => ({ deliveryId: id(number + 100), payload: payload(number, {
    status: "succeeded", last_stage: "completed", completed_at: "2026-10-02T09:59:45.000Z"
  }) })) });
  const delivered = [];
  const background = worker(async (_url, options) => {
    const input = JSON.parse(options.body);
    delivered.push(input);
    return input.attempt_id === id(1) ? rejection(422, "invalid_payload") : success();
  }, shared);
  await background.settled();
  assert.equal(delivered.length, 2);
  assert.deepEqual(shared.local[OUTBOX], []);
  assert.equal(shared.local[DIAGNOSTICS].counts.quarantined_remote, 1);
  assert.equal(shared.local[DIAGNOSTICS].recent[0].status, "succeeded");
  assert.equal(shared.local[DIAGNOSTICS].recent[0].httpStatus, 422);
  assert.doesNotMatch(JSON.stringify(shared.local[DIAGNOSTICS]), /SENSITIVE_RESPONSE_BODY/);
});

test("rejection reasons are bounded and stored with queue removal without replaying reports", async () => {
  const cases = [
    [422, "invalid_summary_proof"], [400, "invalid_payload"], [409, "attempt_identity_mismatch"],
    [400, "invalid_schema"], [400, "invalid_json"], [413, "request_too_large"],
    [415, "unsupported_content_type"], [422, "PRIVATE_RESPONSE_CODE"], [400, null]
  ];
  const shared = profile({ [DIAGNOSTICS]: { counts: {}, recent: Array.from({ length: 100 }, () => ({ reason: "expired_progress" })) },
    [OUTBOX]: cases.map((_, i) => ({ deliveryId: id(i + 100), payload: payload(i + 1, {
      status: "succeeded", last_stage: "completed"
    }) })) });
  const posts = [];
  const background = worker(async (_url, options) => {
    const input = JSON.parse(options.body);
    posts.push(input.attempt_id);
    const index = cases.findIndex((_, i) => input.attempt_id === id(i + 1));
    return rejection(...cases[index]);
  }, shared);
  background.evaluate(`globalThis.fixtureWrites = [];
    const originalSet = chrome.storage.local.set;
    chrome.storage.local.set = entries => {
      fixtureWrites.push(JSON.parse(JSON.stringify(entries)));
      return originalSet(entries);
    };`);
  await background.settled();
  const writes = structuredClone(background.evaluate("fixtureWrites"));
  const diagnostics = shared.local[DIAGNOSTICS];
  assert.equal(diagnostics.recent.length, 100);
  assert.equal(diagnostics.counts.quarantined_remote, cases.length);
  assert.deepEqual(shared.local[OUTBOX], []);
  cases.forEach(([httpStatus, code], i) => {
    const attemptId = id(i + 1);
    const expectedCode = i < 7 ? code : "unknown";
    const removal = writes.find(write => Array.isArray(write[OUTBOX])
      && !write[OUTBOX].some(entry => entry.payload.attempt_id === attemptId));
    const note = removal?.[DIAGNOSTICS]?.recent.find(entry => entry.attemptId === attemptId);
    assert.deepEqual([note?.reason, note?.status, note?.httpStatus, note?.rejectionCode],
      ["quarantined_remote", "succeeded", httpStatus, expectedCode],
      "Removing a report and saving its rejection evidence must share one storage write.");
  });
  assert.doesNotMatch(JSON.stringify(diagnostics), /PRIVATE_RESPONSE_CODE|SENSITIVE_RESPONSE_BODY|install_id/);
  const restarted = worker(async () => { assert.fail("rejected report must not replay"); }, shared);
  await restarted.settled(); await restarted.retry();
  assert.deepEqual(posts, cases.map((_, i) => id(i + 1)));
  assert.deepEqual(shared.local[DIAGNOSTICS], diagnostics);
});

test("unexpected successful HTTP responses retain the report until the recorder acknowledges it", async () => {
  const shared = profile(), requests = [];
  let acknowledged = false;
  const background = worker(async (_url, options) => {
    requests.push(options);
    return acknowledged ? success() : { ok: true, status: 200, json: async () => ({}) };
  }, shared);
  await background.settled();
  await background.ack(event(1, { status: "succeeded", lastStage: "completed" }));
  await background.settled();
  assert.equal(shared.local[OUTBOX].length, 1, "A generic HTTP 200 is not the recorder's acknowledgement.");
  assert.equal(requests[0].redirect, "error");
  assert.equal(requests[0].credentials, "omit");
  acknowledged = true;
  await background.retry();
  assert.equal(shared.local[OUTBOX].length, 0);
  assert.equal(shared.local[DIAGNOSTICS].counts.delivered, 1);
});

test("a rejected terminal queue write survives worker restart and retries without another source message", async () => {
  const shared = profile();
  const first = worker(async () => { throw new Error("offline"); }, shared);
  await first.settled();
  await first.ack(event());
  await first.settled();
  first.evaluate(`const original = chrome.storage.local.set;
    chrome.storage.local.set = entries => Object.hasOwn(entries, ${JSON.stringify(OUTBOX)})
      ? Promise.reject(new Error("temporary queue write failure")) : original(entries);`);
  const acknowledged = await first.ack(event(1, { status: "succeeded", lastStage: "completed",
    reportedModel: "local-direct", diagnostics: { version: 1, paste_populated: true } }));
  await first.settled();
  assert.equal(acknowledged.ok, true, "The session fallback must accept the report durably.");
  const requests = [];
  const restarted = worker(async (_url, options) => { requests.push(JSON.parse(options.body)); return success(); }, shared, NOW + 60000);
  await restarted.settled();
  const terminal = requests.find(input => input.status === "succeeded");
  assert.ok(terminal, "Restart must recover the final report without another content-script event.");
  assert.equal(terminal.reported_model, "local-direct");
  assert.equal(terminal.diagnostics.paste_populated, true);
  assert.equal(shared.local[OUTBOX].length, 0);
  const count = requests.length;
  const again = worker(async (_url, options) => { requests.push(JSON.parse(options.body)); return success(); }, shared, NOW + 70000);
  await again.settled();
  assert.equal(requests.length, count, "A recovered report must not be replayed indefinitely.");
});

test("unavailable optional session storage cannot prevent a durable final report from draining", async () => {
  const requests = [], shared = profile();
  const background = worker(async (_url, options) => { requests.push(JSON.parse(options.body)); return success(); }, shared);
  await background.settled();
  background.evaluate(`chrome.storage.session.get = async () => { throw new Error("session unavailable"); };`);
  assert.equal((await background.ack(event(1, { status: "succeeded", lastStage: "completed" }))).ok, true);
  await background.settled();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].status, "succeeded");
  assert.equal(shared.local[OUTBOX].length, 0);
});

test("an unreadable fallback with an empty local queue retains a retry wakeup", async () => {
  const shared = profile({ [INSTALL]: id(999) }, { [ACTIVE]: { [id(1)]: {
    event: event(1, { status: "succeeded", lastStage: "completed" }), tabId: 42,
    expiresAt: NOW + 360000, outboxPending: true
  } } });
  const requests = [];
  const background = worker(async (_url, options) => { requests.push(JSON.parse(options.body)); return success(); }, shared);
  background.evaluate(`globalThis.originalSessionGet = chrome.storage.session.get;
    chrome.storage.session.get = async () => { throw new Error("session temporarily unavailable"); };`);
  await background.settled();
  assert.ok(background.alarms.some(alarm => alarm.name === "retry-transfer-telemetry" && alarm.when <= NOW + 300000));
  assert.equal(requests.length, 0);
  background.evaluate("chrome.storage.session.get = originalSessionGet");
  background.clock.now = NOW + 300000;
  await background.retry();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].status, "succeeded");
});

test("a signed receipt retained after a queue write failure is replayed after restart without a final source report", async () => {
  const shared = profile(), proof = "e".repeat(64), confirmedAt = new Date(NOW).toISOString();
  const first = worker(async url => {
    if (url.endsWith("/api/telemetry")) throw new Error("offline");
    first.evaluate(`const original = chrome.storage.local.set;
      chrome.storage.local.set = entries => Object.hasOwn(entries, ${JSON.stringify(OUTBOX)})
        ? Promise.reject(new Error("queue unavailable")) : original(entries);`);
    return { ok: true, status: 200, json: async () => ({ summary: "PRIVATE_SUMMARY", summaryProofV3: proof,
      summaryConfirmedAt: confirmedAt, summaryModel: "gemini-3.5-flash-lite" }) };
  }, shared);
  await first.settled();
  await first.ack(event(1, { lastStage: "summary_request_started" }));
  await first.settled();
  assert.equal((await first.evaluate(`summarizeWithBackend("PRIVATE_TRANSCRIPT", "${id(1)}")`)).summary, "PRIVATE_SUMMARY");
  await first.settled();
  const requests = [];
  const restarted = worker(async (_url, options) => { requests.push(JSON.parse(options.body)); return success(); }, shared, NOW + 60000);
  await restarted.settled();
  const recovered = requests.find(input => input.summary_proof === proof);
  assert.ok(recovered);
  assert.equal(recovered.summary_confirmed_at, confirmedAt);
  assert.equal(recovered.model, "gemini-3.5-flash-lite");
  assert.equal(recovered.extension_version, "1.4.6");
  assert.equal(recovered.status, "started", "Summary proof cannot invent a paste outcome.");
  assert.equal(recovered.last_stage, "summary_completed");
  assert.doesNotMatch(JSON.stringify(shared), /PRIVATE_SUMMARY|PRIVATE_TRANSCRIPT/);
});

test("a queued preview receipt waits through endpoint switches and worker restart for its issuing backend", async () => {
  const endpoints = origin => ({ summary: origin + "/api/summarize", telemetry: origin + "/api/telemetry" });
  const firstHost = endpoints("https://cap-test-preview-a.vercel.app");
  const secondHost = endpoints("https://cap-test-preview-b.vercel.app");
  const shared = profile({ [OUTBOX]: [{ payload: payload(90), deliveryId: id(120) }] });
  const proof = "e".repeat(64);
  const confirmedAt = new Date(NOW).toISOString();
  const request = [], deliveries = [];
  const first = worker(async (url, options) => {
    request.push([url, JSON.parse(options.body)]);
    if (url === firstHost.summary) return { ok: true, status: 200, json: async () => ({
      summary: "PRIVATE_SYNTHETIC_SUMMARY", summaryProofV3: proof,
      summaryConfirmedAt: confirmedAt, summaryModel: "gemini-4-hydrogen"
    }) };
    return rejection(503, "temporary");
  }, shared, NOW, "40.0.1", null, firstHost);
  await first.settled();
  assert.deepEqual(request, [], "preview does not drain the existing production outbox");
  assert.equal((await first.ack(event(1, { lastStage: "summary_request_started" }))).ok, true);
  assert.equal((await first.evaluate(`summarizeWithBackend("PRIVATE_SYNTHETIC_TRANSCRIPT", "${id(1)}")`)).summary, "PRIVATE_SYNTHETIC_SUMMARY");
  assert.equal((await first.ack(event(1, { lastStage: "completed", status: "succeeded" }))).ok, true);
  await first.settled();
  assert.ok(request.some(row => row[0] === firstHost.summary && row[1].telemetry.attempt_id === id(1)));
  const respond = (url, options) => {
    const data = JSON.parse(options.body);
    deliveries.push([url, data, options.redirect]);
    return data.summary_proof && url !== firstHost.telemetry ? rejection(422, "invalid_payload") : success();
  };
  const prod = worker(respond, shared, NOW + 1000);
  await prod.settled();
  assert.deepEqual(deliveries.map(row => row[1].attempt_id), [id(90)], "production drains its own queue only, without inheriting preview backoff");
  const other = worker(respond, shared, NOW + 2000, "40.0.1", null, secondHost);
  await other.settled();
  assert.equal(deliveries.length, 1, "other preview cannot replay the original preview queue");
  assert.equal((await other.ack(event(2))).ok, true);
  await other.settled();
  assert.equal(deliveries[1][0], secondHost.telemetry, "another preview can deliver its own entries");
  const restored = worker(respond, shared, NOW + 60000, "40.0.1", null, firstHost);
  await restored.settled();
  assert.deepEqual(deliveries.map(row => row[0]), [
    "https://context-generator-five.vercel.app/api/telemetry", secondHost.telemetry, firstHost.telemetry
  ]);
  const [, reported, redirect] = deliveries.at(-1);
  assert.equal(redirect, "error");
  assert.equal(reported.summary_proof, proof);
  assert.equal(reported.model, "gemini-4-hydrogen");
  assert.equal(reported.status, "succeeded");
  assert.equal(reported.last_stage, "completed");
  assert.equal(reported.summary_confirmed_at, confirmedAt);
  assert.doesNotMatch(JSON.stringify(reported), /vercel\.app|PRIVATE_SYNTHETIC/);
  assert.deepEqual(shared.local[OUTBOX], []);
});

test("a production Hydrogen receipt is marked locally, survives restart and does not go to a preview", async () => {
  const shared = profile(), proof = "e".repeat(64), confirmedAt = new Date(NOW).toISOString();
  const production = "https://context-generator-five.vercel.app";
  const first = worker(async (url, options) => {
    if (url === production + "/api/telemetry") return rejection(503, "temporary");
    assert.equal(url, production + "/api/summarize");
    assert.equal(options.headers.Accept, "application/x-ndjson; cap-bound-models=1");
    return { ok: true, status: 200, json: async () => ({
      summary: "PRIVATE_SYNTHETIC_SUMMARY", summaryProofV3: proof, summaryConfirmedAt: confirmedAt,
      summaryModel: "gemini-4-hydrogen" }) };
  }, shared, NOW, "40.0.1");
  await first.settled();
  assert.equal((await first.ack(event(1, { lastStage: "summary_request_started" }))).ok, true);
  assert.equal((await first.evaluate(`summarizeWithBackend("PRIVATE_SYNTHETIC_TRANSCRIPT", "${id(1)}")`)).summary, "PRIVATE_SYNTHETIC_SUMMARY");
  assert.equal((await first.ack(event(1, { lastStage: "completed", status: "succeeded", reportedModel: "gemini-4-hydrogen" }))).ok, true);
  await first.settled();
  assert.equal(shared.local[OUTBOX][0].deliveryScope, "production");
  assert.equal(shared.local[OUTBOX][0].payload.summary_proof, proof);
  const preview = worker(() => assert.fail("a preview must not send the production receipt"), shared, NOW + 1000, "40.0.1", null, {
    summary: "https://cap-receipt-test.vercel.app/api/summarize", telemetry: "https://cap-receipt-test.vercel.app/api/telemetry"
  });
  await preview.settled();
  assert.equal(shared.local[OUTBOX][0].payload.summary_proof, proof);
  const deliveries = [];
  const restarted = worker((url, options) => {
    assert.equal(url, production + "/api/telemetry");
    deliveries.push(JSON.parse(options.body));
    return success();
  }, shared, NOW + 60000, "40.0.1");
  await restarted.settled();
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].summary_proof, proof);
  assert.equal(deliveries[0].model, "gemini-4-hydrogen");
  assert.equal(deliveries[0].reported_model, "gemini-4-hydrogen");
  assert.equal(deliveries[0].status, "succeeded");
  assert.equal(deliveries[0].deliveryScope, undefined, "issuing deployment is local metadata only");
  assert.doesNotMatch(JSON.stringify(deliveries[0]), /PRIVATE_SYNTHETIC/);
  assert.deepEqual(shared.local[OUTBOX], []);
});

test("the issuing preview retains its fallback receipt when queue writes fail and the endpoint changes", async () => {
  const endpoints = { summary: "https://cap-recovery-preview.vercel.app/api/summarize",
    telemetry: "https://cap-recovery-preview.vercel.app/api/telemetry" };
  const shared = profile(), proof = "d".repeat(64), confirmedAt = new Date(NOW).toISOString();
  const first = worker(async url => {
    if (url === endpoints.telemetry) return rejection(503, "temporary");
    assert.equal(url, endpoints.summary);
    first.evaluate(`const original = chrome.storage.local.set;
      chrome.storage.local.set = entries => Object.hasOwn(entries, ${JSON.stringify(OUTBOX)})
        ? Promise.reject(new Error("queue unavailable")) : original(entries);`);
    return { ok: true, status: 200, json: async () => ({ summary: "PRIVATE_SYNTHETIC_SUMMARY",
      summaryProofV3: proof, summaryConfirmedAt: confirmedAt, summaryModel: "gemini-4-hydrogen" }) };
  }, shared, NOW, "40.0.1", null, endpoints);
  await first.settled();
  await first.ack(event(1, { lastStage: "summary_request_started" }));
  await first.settled();
  assert.equal((await first.evaluate(`summarizeWithBackend("PRIVATE_SYNTHETIC_TRANSCRIPT", "${id(1)}")`)).summary, "PRIVATE_SYNTHETIC_SUMMARY");
  await first.settled();
  assert.ok(!shared.local[OUTBOX].some(row => row.payload.summary_proof === proof), "proof exists only in active recovery storage");
  assert.match(JSON.stringify(shared.session[ACTIVE]), new RegExp(proof));
  const production = worker(() => assert.fail("the preview must not replay via production"), shared, NOW + 1000);
  await production.settled();
  assert.match(JSON.stringify(shared.session[ACTIVE]), new RegExp(proof));
  const posts = [];
  const resumed = worker((url, options) => {
    assert.equal(url, endpoints.telemetry);
    posts.push(JSON.parse(options.body));
    return success();
  }, shared, NOW + 60000, "40.0.1", null, endpoints);
  await resumed.settled();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].summary_proof, proof);
  assert.equal(posts[0].status, "started", "proof alone must still never imply the paste was successful");
  assert.equal(posts[0].last_stage, "summary_completed");
  assert.doesNotMatch(JSON.stringify(posts[0]), /PRIVATE_SYNTHETIC|vercel\.app/);
  assert.deepEqual(shared.local[OUTBOX], []);
});

test("a legacy terminal revision does not erase the production binding of a queued proof", async () => {
  const proof = "d".repeat(64);
  const receipt = payload(1, { last_stage: "summary_completed", summary_proof: proof,
    summary_confirmed_at: new Date(NOW).toISOString(), model: "gemini-4-hydrogen" });
  const shared = profile({ [OUTBOX]: [
    { payload: receipt, deliveryId: id(2), deliveryScope: "production" },
    { payload: payload(1, { status: "succeeded", last_stage: "completed" }), deliveryId: id(3) }
  ] });
  const preview = worker(() => assert.fail("preview cannot deliver production revisions"), shared, NOW, "40.0.1", null, {
    summary: "https://cap-legacy-test.vercel.app/api/summarize", telemetry: "https://cap-legacy-test.vercel.app/api/telemetry"
  });
  await preview.settled();
  assert.equal(shared.local[OUTBOX].length, 1);
  assert.equal(shared.local[OUTBOX][0].deliveryScope, "production");
  const delivered = [];
  const production = worker((url, options) => {
    assert.equal(url, "https://context-generator-five.vercel.app/api/telemetry");
    delivered.push(JSON.parse(options.body)); return success();
  }, shared, NOW + 1000, "40.0.1");
  await production.settled();
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].summary_proof, proof);
  assert.equal(delivered[0].model, "gemini-4-hydrogen");
  assert.equal(delivered[0].status, "succeeded");
  assert.deepEqual(shared.local[OUTBOX], []);
});

test("an unbound Hydrogen receipt is never sent to production or guessed to belong to a preview", async () => {
  const receipt = payload(1, { last_stage: "summary_completed", summary_proof: "a".repeat(64),
    summary_confirmed_at: new Date(NOW).toISOString(), model: "gemini-4-hydrogen" });
  const shared = profile({ [OUTBOX]: [{ payload: receipt, deliveryId: id(2) }] });
  const nope = () => assert.fail("no trustworthy issuing backend is known");
  const prod = worker(nope, shared);
  await prod.settled();
  const other = worker(nope, shared, NOW + 1000, "40.0.1", null, {
    summary: "https://unrelated-preview.vercel.app/api/summarize",
    telemetry: "https://unrelated-preview.vercel.app/api/telemetry"
  });
  await other.settled();
  assert.equal(shared.local[OUTBOX].length, 1, "do not drop unbound proof on an endpoint mismatch");
  assert.equal(shared.local[OUTBOX][0].payload.summary_proof, receipt.summary_proof);
  const expired = worker(nope, shared, NOW + 7 * 24 * 60 * 60 * 1000 + 1);
  await expired.settled();
  assert.deepEqual(shared.local[OUTBOX], [], "the ordinary age bound still applies");
});

test("a mismatched or unapproved summary and telemetry endpoint does not send stored records", async () => {
  for (const endpoints of [
    { summary: "https://a.vercel.app/api/summarize", telemetry: "https://b.vercel.app/api/telemetry" },
    { summary: "https://a.vercel.app.example.invalid/api/summarize", telemetry: "https://a.vercel.app.example.invalid/api/telemetry" }
  ]) {
    const shared = profile({ [OUTBOX]: [{ payload: payload(42), deliveryId: id(43) }] });
    const background = worker(() => assert.fail("unsafe pairing cannot deliver"), shared, NOW, "40.0.1", null, endpoints);
    await background.settled();
    assert.equal((await background.ack(event())).ok, false);
    assert.equal(shared.local[OUTBOX].length, 1);
  }
});

test("invalid reports and unavailable stores are not acknowledged as durably accepted", async () => {
  const background = worker(async () => success());
  await background.settled();
  assert.equal((await background.ack(event(1, { lastStage: "not_a_stage" }))).ok, false);
  background.evaluate(`chrome.storage.local.set = chrome.storage.session.set = async () => { throw new Error("PRIVATE_STORAGE_ERROR"); };`);
  assert.equal((await background.ack(event())).ok, false);
  await background.settled();
});

test("expired session fallback reports are diagnosed instead of replayed or silently removed", async () => {
  const shared = profile({ [INSTALL]: id(999) }, { [ACTIVE]: { [id(1)]: {
    event: event(1, { status: "succeeded", lastStage: "completed" }), tabId: 42,
    expiresAt: NOW - 1, outboxPending: true
  } } });
  let requests = 0;
  const background = worker(async () => { requests++; return success(); }, shared);
  await background.settled();
  assert.equal(requests, 0);
  assert.equal(shared.local[DIAGNOSTICS].counts.expired_terminal, 1);
  assert.equal(shared.local[DIAGNOSTICS].recent[0].attemptId, id(1));
  assert.deepEqual(shared.session[ACTIVE], {});
});

test("session recovery capacity protects unsent final reports before lower-priority snapshots", async () => {
  const shared = profile(), background = worker(async () => success(), shared);
  await background.settled();
  const entries = Object.fromEntries(Array.from({ length: 500 }, (_value, index) => [id(index + 1), {
    event: event(index + 1, { status: "succeeded", lastStage: "completed" }),
    tabId: 42, expiresAt: NOW + 300000, outboxPending: true
  }]));
  // The last existing pending copy is an unsigned progress report, which is
  // less valuable than the new terminal outcome when this store is full.
  entries[id(500)].event = event(500);
  shared.session[ACTIVE] = entries;
  background.evaluate(`activeTransferTelemetry.set("${id(501)}", ${JSON.stringify(event(501, { status: "succeeded", lastStage: "completed" }))});`);
  await background.evaluate(`persistActiveTransferTelemetry("${id(501)}", true)`);
  assert.equal(Object.keys(shared.session[ACTIVE]).length, 500);
  assert.ok(shared.session[ACTIVE][id(1)], "Do not evict a pending terminal just because it is older.");
  assert.ok(shared.session[ACTIVE][id(501)]);
  assert.equal(shared.session[ACTIVE][id(500)], undefined);
  assert.equal(shared.local[DIAGNOSTICS].counts.overflow_progress, 1);
});

test("malformed stored payloads never transmit content or copy it into quarantine diagnostics", async () => {
  const shared = profile({ [OUTBOX]: [
    { deliveryId: id(100), payload: payload(1, { conversation: "SENSITIVE_CHAT", summary: "SENSITIVE_SUMMARY" }) },
    { deliveryId: id(101), payload: payload(2) }
  ] });
  const delivered = [];
  const background = worker(async (_url, options) => { delivered.push(JSON.parse(options.body)); return success(); }, shared);
  await background.settled();
  assert.deepEqual(delivered.map(input => input.attempt_id), [id(2)]);
  assert.equal(shared.local[DIAGNOSTICS].counts.quarantined_local, 1);
  assert.doesNotMatch(JSON.stringify(shared.local[DIAGNOSTICS]), /SENSITIVE_CHAT|SENSITIVE_SUMMARY/);
});

test("temporary failures back off durably across restart, honor Retry-After, and retain terminal reports", async () => {
  const shared = profile({ [INSTALL]: id(999) });
  let online = false;
  let attempts = 0;
  const delivered = [];
  const fetchImpl = async (_url, options) => {
    attempts++;
    if (online) delivered.push(JSON.parse(options.body));
    return online ? success() : rejection(429, "rate_limited", "600");
  };
  const first = worker(fetchImpl, shared);
  await first.settled();
  await first.ack(event());
  await first.settled();
  const retryAt = shared.local[DIAGNOSTICS].retry.nextAttemptAt;
  assert.equal(retryAt - NOW, 600000);
  await first.ack(event(1, { lastStage: "summary_request_started" }));
  await first.ack(event(1, { status: "failed", lastStage: "summary_response_started", failureReason: "summary_service_busy" }));
  await first.settled();
  assert.equal(attempts, 1, "new progress must not hammer an unavailable endpoint");
  const restarted = worker(fetchImpl, shared);
  await restarted.settled();
  assert.equal(attempts, 1);
  assert.equal(shared.local[INSTALL], id(999));
  assert.equal(shared.local[OUTBOX].length, 1);
  assert.equal(shared.local[OUTBOX][0].payload.status, "failed");
  online = true;
  await restarted.retry();
  assert.equal(attempts, 2);
  assert.equal(delivered[0].last_stage, "summary_response_started");
  assert.equal(delivered[0].failure_reason, "summary_service_busy");
  assert.deepEqual(shared.local[OUTBOX], []);
  assert.equal(shared.local[DIAGNOSTICS].retry, undefined);
});

test("a retryable report does not starve a later transfer across worker restart", async () => {
  const shared = profile({ [INSTALL]: id(999) });
  const sent = [];
  let recovered = false;
  const relay = async (_url, options) => {
    const { attempt_id } = JSON.parse(options.body);
    sent.push(attempt_id);
    return attempt_id === id(1) && !recovered ? rejection(503, "temporary") : success();
  };
  const terminal = n => event(n, { status: "succeeded", lastStage: "completed" });
  const first = worker(relay, shared);
  await first.settled();
  await first.ack(terminal(1));
  await first.settled();
  await first.ack(terminal(2));
  await first.settled();
  const restarted = worker(relay, shared);
  await restarted.settled();
  assert.deepEqual(sent, [id(1)], "new work and restart honor the existing global delay");
  await restarted.retry();
  assert.deepEqual(sent, [id(1), id(2), id(1)], "B can commit even while A still fails");
  assert.deepEqual(shared.local[OUTBOX].map(e => e.payload.attempt_id), [id(1)]);
  recovered = true;
  await restarted.retry();
  assert.deepEqual(sent, [id(1), id(2), id(1), id(1)]);
  assert.deepEqual(shared.local[OUTBOX], []);
});

test("shared service failures get one rotating transfer per backoff, never an early probe", async () => {
  const shared = profile({ [INSTALL]: id(999) });
  const sent = [];
  const bg = worker(async (_url, options) => {
    sent.push(JSON.parse(options.body).attempt_id);
    return rejection(429, "rate_limited", "120");
  }, shared);
  await bg.settled();
  for (const n of [1, 2, 3]) {
    await bg.ack(event(n, { status: "succeeded", lastStage: "completed" }));
    await bg.settled();
  }
  for (const expected of [id(2), id(3), id(1)]) {
    const before = sent.length;
    const due = shared.local[DIAGNOSTICS].retry.nextAttemptAt;
    assert.ok(due >= bg.clock.now + 120000);
    bg.clock.now = due - 1;
    bg.listeners.alarm({ name: "retry-transfer-telemetry" });
    await bg.settled();
    assert.equal(sent.length, before);
    await bg.retry();
    assert.equal(sent.length, before + 1);
    assert.equal(sent.at(-1), expected);
  }
  assert.equal(shared.local[OUTBOX].length, 3, "none acknowledged during the outage");
});

test("configuration failures pause delivery longer and retry delay stays bounded", async () => {
  const background = worker(async () => rejection(503, "telemetry_unavailable", "999999"));
  await background.settled();
  await background.ack(event());
  await background.settled();
  assert.equal(background.shared.local[DIAGNOSTICS].retry.kind, "configuration");
  assert.equal(background.shared.local[DIAGNOSTICS].retry.nextAttemptAt - NOW, 3600000);
  await background.retry();
  assert.equal(background.shared.local[DIAGNOSTICS].retry.failures, 2);
  assert.ok(background.shared.local[DIAGNOSTICS].retry.nextAttemptAt - background.clock.now <= 3600000);
  assert.equal(background.shared.local[OUTBOX].length, 1);
});

test("detailed failure observations survive compaction, restart and late conflicting progress", async () => {
  const shared = profile({ [INSTALL]: id(999) });
  const first = worker(async () => rejection(503, "unavailable"), shared);
  await first.settled();
  const jsonAttempts = [{ outcome: "failed", mode: "prefetch", failure_check: "network_error", raw_bytes: 200 },
    { outcome: "succeeded", mode: "retry", raw_bytes: 400, raw_limit_bytes: 6000000 }];
  await first.ack(event(1, { diagnostics: { version: 1, capture_method: "deepseek-json", capture_chars: 300000, json_attempts: jsonAttempts } }));
  await first.ack(event(1, { status: "failed", lastStage: "paste_started", failureReason: "paste_failed",
    diagnostics: { version: 1, error_code: "editor_missing", error_origin: "destination", editor_seen: false, paste_attempts: 8 } }));
  await first.settled();
  const expected = structuredClone(shared.local[OUTBOX][0].payload.diagnostics);
  assert.deepEqual(expected.json_attempts, jsonAttempts);
  const delivered = [];
  const restarted = worker(async (_url, options) => { delivered.push(JSON.parse(options.body)); return success(); }, shared);
  await restarted.settled();
  await restarted.ack(event(1, { lastStage: "capture_completed", diagnostics: { version: 1, capture_chars: 1 } }));
  await restarted.ack(event(1, { status: "failed", lastStage: "paste_started", failureReason: "paste_failed",
    diagnostics: { version: 1, error_code: "paste_not_retained" } }));
  await restarted.settled();
  await restarted.retry();
  assert.deepEqual(delivered.at(-1).diagnostics, expected);
  assert.equal(delivered.at(-1).diagnostics.capture_chars, 300000);
  assert.equal(delivered.at(-1).diagnostics.error_code, "editor_missing");
  assert.deepEqual(shared.local[OUTBOX], []);
});

test("closing a tracked destination leaves the transfer and its telemetry active", async () => {
  const background = worker(async () => { throw new Error("offline"); });
  await background.settled();
  await background.ack(event());
  await background.settled();
  background.evaluate(`getTransferOperation("${id(1)}", { id: 42 }).tabIds.add(100)`);
  await background.listeners.removed(100);
  await background.settled();
  assert.equal(background.shared.session[ACTIVE][id(1)].event.status, "started");
  assert.ok(background.shared.local[OUTBOX].every(entry => entry.payload.status === "started"));
  assert.equal(background.evaluate(`transferOperations.get("${id(1)}").controller.signal.aborted`), false);
});

test("active state and optional v3 served-model receipt survive worker restart before tab cancellation", async () => {
  for (const withReceipt of [false, true]) {
    const shared = profile();
    const proof = "b".repeat(64);
    const confirmedAt = "2026-10-02T10:00:03.000Z";
    const summaryRequests = [];
    const fetchImpl = async (url, options) => {
      if (url.endsWith("/api/telemetry")) throw new Error("offline");
      summaryRequests.push(JSON.parse(options.body));
      return { ok: true, status: 200, json: async () => ({ summary: "SENSITIVE_SUMMARY", summaryProof: "a".repeat(64),
        summaryProofV2: "c".repeat(64), summaryProofV3: proof, summaryModel: "gemini-3.5-flash-lite", summaryConfirmedAt: confirmedAt }) };
    };
    const first = worker(fetchImpl, shared);
    await first.settled();
    await first.ack(event(1, { lastStage: "summary_request_started", characterCount: null }));
    if (withReceipt) {
      await first.evaluate(`summarizeWithBackend("SENSITIVE_TRANSCRIPT", "${id(1)}")`);
      await first.settled();
      assert.equal(summaryRequests[0].telemetry.attempt_id, id(1));
      assert.equal(shared.session[ACTIVE][id(1)].summary_proof, proof);
      assert.equal(shared.session[ACTIVE][id(1)].summary_confirmed_at, confirmedAt);
      assert.equal(shared.session[ACTIVE][id(1)].model, "gemini-3.5-flash-lite");
    }
    const second = worker(fetchImpl, shared, NOW + 10000, "1.4.7");
    await second.settled();
    await second.listeners.removed(42);
    await second.settled();
    const queued = shared.local[OUTBOX][0].payload;
    assert.equal(queued.status, "failed");
    assert.equal(queued.failure_reason, "user_cancelled");
    assert.equal(queued.summary_proof, withReceipt ? proof : undefined);
    assert.equal(queued.summary_confirmed_at, withReceipt ? confirmedAt : undefined);
    assert.equal(queued.model, withReceipt ? "gemini-3.5-flash-lite" : undefined);
    assert.equal(queued.character_count, null);
    assert.equal(queued.extension_version, "1.4.6", "a worker update must preserve the signed version");
    assert.equal(queued.completed_at, "2026-10-02T10:00:10.000Z");
    const retained = shared.session[ACTIVE][id(1)];
    assert.equal(retained.event.status, "failed");
    assert.equal(retained.event.failureReason, "user_cancelled");
    // A received signed receipt advances both recovery stores beyond the source's last event.
    assert.equal(queued.last_stage, withReceipt ? "summary_completed" : "summary_request_started");
    assert.equal(retained.event.lastStage, withReceipt ? "summary_completed" : "summary_request_started");
    assert.ok(retained.expiresAt > NOW + 10000);
    assert.doesNotMatch(JSON.stringify(shared), /SENSITIVE_SUMMARY|SENSITIVE_TRANSCRIPT/);
  }
});

test("unsigned serving reports survive progress, worker restart and delivery without inventing proof", async () => {
  const shared = profile();
  const first = worker(async () => { throw new Error("offline"); }, shared);
  await first.settled();
  await first.ack(event(1, { lastStage: "summary_completed", reportedModel: "gemini-3.5-flash-lite" }));
  await first.ack(event()); // Delayed pre-summary progress cannot erase attribution.
  await first.ack(event(1, { lastStage: "paste_started" }));
  await first.settled();
  assert.equal(shared.session[ACTIVE][id(1)].event.reportedModel, "gemini-3.5-flash-lite");
  const received = [];
  const second = worker(async (_url, options) => { received.push(JSON.parse(options.body)); return success(); }, shared);
  await second.settled();
  await second.ack(event(1, { status: "succeeded", lastStage: "completed" }));
  await second.retry();
  const terminal = received.findLast(input => input.status === "succeeded");
  assert.equal(terminal.reported_model, "gemini-3.5-flash-lite");
  for (const field of ["summary_proof", "summary_confirmed_at", "model"]) assert.equal(terminal[field], undefined);
});

test("late serving reports preserve the first terminal outcome and reject text or pre-summary attribution", async () => {
  const shared = profile();
  const background = worker(async () => { throw new Error("offline"); }, shared);
  await background.settled();
  for (const input of [event(2, { reportedModel: "local-direct" }),
    event(3, { lastStage: "summary_completed", reportedModel: "SENSITIVE_TRANSCRIPT" })]) await background.ack(input);
  await background.ack(event(1, { status: "succeeded", lastStage: "completed" }));
  await background.ack(event(1, { lastStage: "summary_completed", reportedModel: "local-direct" }));
  await background.ack(event(1, { status: "failed", lastStage: "paste_started", failureReason: "paste_failed", reportedModel: "gemini-3.6-flash" }));
  await background.settled();
  assert.equal(shared.local[OUTBOX].length, 1);
  assert.equal(shared.local[OUTBOX][0].payload.status, "succeeded");
  assert.equal(shared.local[OUTBOX][0].payload.reported_model, "local-direct");
  assert.doesNotMatch(JSON.stringify(shared), /SENSITIVE_TRANSCRIPT/);
});

test("queue merges keep the first v3 proof/model pair through legacy progress and retries", async () => {
  const { createSummaryProof, verifySummaryProof } = await import("../supabase/functions/_shared/summary-proof.mjs");
  const key = "queue-model-test-key-0123456789abcdef";
  const signed = payload(1, { last_stage: "summary_completed", reported_model: "gemini-3.6-flash",
    model: "local-direct", summary_confirmed_at: "2026-10-02T10:00:00.000Z" });
  signed.summary_proof = await createSummaryProof(signed, key);
  const legacy = { ...signed };
  delete legacy.model;
  legacy.summary_proof = await createSummaryProof(legacy, key);
  const replacement = { ...signed, model: "gemini-3.6-flash" };
  replacement.summary_proof = await createSummaryProof(replacement, key);
  const shared = profile({ [OUTBOX]: [signed, legacy, replacement].map((value, index) => ({ deliveryId: id(100 + index), payload: value })) });
  const received = [];
  const background = worker(async (_url, options) => { received.push(JSON.parse(options.body)); return success(); }, shared);
  await background.settled();
  assert.equal(received.length, 1);
  assert.equal(received[0].model, "local-direct");
  assert.equal(received[0].reported_model, "gemini-3.6-flash", "A report must not replace authenticated attribution.");
  assert.equal(received[0].summary_proof, signed.summary_proof);
  assert.equal(await verifySummaryProof(received[0], key), true);
});

test("an unsigned legacy queue keeps its original version across update, summary and terminal reports", async () => {
  const shared = profile({
    [INSTALL]: id(999),
    [OUTBOX]: [{ deliveryId: id(100), payload: payload(1, { extension_version: "1.4.5" }) }],
    [DIAGNOSTICS]: { counts: {}, recent: [], retry: { failures: 1, nextAttemptAt: NOW + 60000, kind: "retry" } }
  }, { [ACTIVE]: { [id(1)]: { event: event(), tabId: 42, expiresAt: NOW + 300000 } } });
  let summaryContext;
  const background = worker(async (url, options) => {
    if (url.endsWith("/api/telemetry")) throw new Error("offline");
    summaryContext = JSON.parse(options.body).telemetry;
    return { ok: true, status: 200, json: async () => ({ summary: "result", summaryProof: "b".repeat(64) }) };
  }, shared, NOW, "1.4.6");
  await background.settled();
  await background.ack(event(1, { lastStage: "summary_request_started" }));
  await background.evaluate(`summarizeWithBackend("transcript", "${id(1)}")`);
  await background.ack(event(1, { status: "succeeded", lastStage: "completed" }));
  await background.settled();
  assert.equal(summaryContext.extension_version, "1.4.5");
  assert.equal(shared.local[OUTBOX][0].payload.extension_version, "1.4.5");
  assert.equal(shared.local[OUTBOX][0].payload.status, "succeeded");
  assert.equal(shared.local[OUTBOX][0].payload.summary_proof, "b".repeat(64));
});

test("compaction keeps a newer signed receipt paired with its authenticated version", async () => {
  const { createSummaryProof, verifySummaryProof } = await import("../supabase/functions/_shared/summary-proof.mjs");
  const signingKey = "test-only-cross-update-signing-key-0123456789";
  const signed = payload(1, { extension_version: "1.4.6", last_stage: "summary_completed",
    summary_confirmed_at: "2026-10-02T10:00:00.000Z" });
  signed.summary_proof = await createSummaryProof(signed, signingKey);
  const shared = profile({ [OUTBOX]: [
    { deliveryId: id(100), payload: payload(1, { extension_version: "1.4.5" }) },
    { deliveryId: id(101), payload: signed }
  ] });
  const received = [];
  const background = worker(async (_url, options) => { received.push(JSON.parse(options.body)); return success(); }, shared);
  await background.settled();
  assert.equal(received.length, 1);
  assert.equal(received[0].extension_version, "1.4.6");
  assert.equal(await verifySummaryProof(received[0], signingKey), true);
});

test("worker delivery checkpoints survive without the source's final report", async () => {
  for (const outcome of ["success", "failure"]) {
    const delivered = [];
    const background = worker(async (_url, options) => { delivered.push(JSON.parse(options.body)); return success(); });
    await background.settled();
    await background.ack(event(1, { destinationPlatform: "grok", lastStage: "paste_started", reportedModel: "local-direct" }));
    await background.settled();
    background.evaluate(`transferToDestinationObserved = (...args) => new Promise((resolve, reject) => {
      const trace = args[7];
      globalThis.finishFixtureDelivery = () => {
        CapTransferDiagnostics.update(trace.diagnostics, { message_reply: "${outcome === "success" ? "ack_success" : "ack_failed"}",
          ...( ${outcome === "success"} ? { paste_populated: true } : {}) });
        if (${outcome === "success"}) resolve({ timing: {} });
        else reject(Object.assign(new Error("PRIVATE_NATIVE_ERROR"), { code: "paste_failed", diagnosticCode: "message_receiver_missing" }));
      };
    });`);
    const pending = background.evaluate(`transferToDestination("grok", "PRIVATE_CARRY", null, "${id(1)}", true, null, { id: 42 })`);
    pending.catch(() => {});
    await new Promise(setImmediate);
    await background.settled();
    assert.equal(delivered.at(-1).diagnostics?.delivery_events?.[0]?.event, "paste_start");
    background.evaluate("finishFixtureDelivery()");
    if (outcome === "success") await pending;
    else await assert.rejects(pending, /PRIVATE_NATIVE_ERROR/);
    await background.settled();
    const checkpoint = delivered.at(-1);
    assert.equal(checkpoint.status, "started", "a delivery checkpoint cannot invent the source's final outcome");
    assert.equal(checkpoint.last_stage, "paste_started");
    assert.equal(checkpoint.diagnostics.message_reply, outcome === "success" ? "ack_success" : "ack_failed");
    if (outcome === "success") assert.equal(checkpoint.diagnostics.paste_populated, true);
    else assert.equal(checkpoint.diagnostics.error_code, "message_receiver_missing");
    assert.doesNotMatch(JSON.stringify(delivered), /PRIVATE_CARRY|PRIVATE_NATIVE_ERROR/);
  }
});

clockTest("destination paste progress survives a lost paste reply and a sparse terminal report", async t => {
  t.mock.timers.setTime(NOW);
  const delivered = [];
  const background = worker(async (_url, options) => { delivered.push(JSON.parse(options.body)); return success(); },
    profile(), () => Date.now());
  await background.settled();
  await background.ack(event(1, { destinationPlatform: "gemini", lastStage: "paste_started" }));
  await background.settled();
  const pending = startOwnedPaste(background, { stalled: true });
  // The real tab is checked for login redirects before paste is dispatched.
  await new Promise(setImmediate);
  for (const [checkpoint, diagnostics] of [
    ["received", { paste_ms: 0 }],
    ["editor_found", { paste_ms: 10, editor_seen: true, editor_kind: "contenteditable", editor_match_count: 3,
      editor_disabled_count: 2, editor_ready_count: 1, editor_document_focused: true }],
    ["insert_started", { paste_ms: 15, editor_seen: true, editor_insert_attempted: true }],
    ["insert_blocked", { paste_ms: 16, editor_seen: true, insertion_blocked_reason: "focus_changed" }],
    ["inserted", { paste_ms: 20, editor_seen: true, editor_text_chars: 457957, editor_insert_attempted: true, insertion_method: "insert_text" }]
  ]) assert.equal((await pasteCheckpoint(background, checkpoint, diagnostics)).ok, true);
  await background.settled();
  assert.deepEqual(delivered.at(-1).diagnostics.paste_events.map(entry => entry.event), ["paste_start", "editor_wait", "editor_insert", "editor_insert", "paste_verify"]);
  await assert.rejects(pending, error => error.code === "paste_unconfirmed" && error.diagnosticCode === "message_timeout");
  assert.equal(background.evaluate("fixturePasteTrace.diagnostics.editor_text_chars"), 457957);
  await background.ack(event(1, { destinationPlatform: "gemini", status: "failed", lastStage: "paste_started", failureReason: "paste_failed",
    diagnostics: { version: 1, error_code: "message_timeout", paste_events: [] } }));
  await background.settled();
  const terminal = delivered.at(-1);
  assert.equal(terminal.status, "failed");
  assert.equal(terminal.failure_reason, "paste_failed");
  assert.equal(terminal.diagnostics.editor_text_chars, 457957);
  assert.equal(terminal.diagnostics.editor_match_count, 3);
  assert.equal(terminal.diagnostics.editor_disabled_count, 2);
  assert.equal(terminal.diagnostics.editor_ready_count, 1);
  assert.equal(terminal.diagnostics.editor_insert_attempted, true);
  assert.equal(terminal.diagnostics.insertion_method, "insert_text");
  assert.equal(terminal.diagnostics.paste_events.length, 5);
  assert.equal(terminal.diagnostics.insertion_blocked_reason, "focus_changed");
  assert.equal(terminal.diagnostics.paste_populated, undefined, "insertion is not verified delivery");
  assert.equal((await pasteCheckpoint(background, "verified", { paste_populated: true })).ok, false);
  assert.doesNotMatch(JSON.stringify(delivered), /PRIVATE_CARRY/);
});

test("paste checkpoints require the dispatched destination and a fixed private-data-free observation", async () => {
  const delivered = [];
  const background = worker(async (_url, options) => { delivered.push(JSON.parse(options.body)); return success(); });
  await background.settled();
  await background.ack(event(1, { destinationPlatform: "gemini", lastStage: "paste_started" }));
  await background.settled();
  await startOwnedPaste(background);
  for (const sender of [
    { id: "other-extension" }, { frameId: 1 }, { tab: { id: 42, url: "https://gemini.google.com/app" } },
    { tab: { id: 85, url: "https://gemini.google.com/app" } }, { tab: { id: 84, url: "https://chatgpt.com/" } }
  ]) assert.equal((await pasteCheckpoint(background, "received", {}, sender)).ok, false);
  assert.equal((await pasteCheckpoint(background, "received", { message: "PRIVATE_ERROR" })).ok, false);
  assert.equal((await pasteCheckpoint(background, "received", {}, {}, { text: "PRIVATE_CARRY" })).ok, false);
  assert.equal((await pasteCheckpoint(background, "verified")).ok, false);
  assert.equal((await pasteCheckpoint(background, "received")).ok, true);
  assert.equal((await pasteCheckpoint(background, "received")).ok, false, "duplicate milestone is bounded");
  assert.equal((await pasteCheckpoint(background, "inserted", { editor_seen: true, editor_text_chars: 30 })).ok, true);
  assert.equal((await pasteCheckpoint(background, "editor_found", { editor_seen: true })).ok, false, "stale observation cannot regress progress");
  background.evaluate(`transferOperations.get("${id(1)}").controller.abort()`);
  assert.equal((await pasteCheckpoint(background, "verified", { paste_populated: true })).ok, false);
  await background.settled();
  assert.equal(background.evaluate(`activeTransferSourceTabs.get("${id(1)}")`), 42, "the destination must never become the source owner");
  assert.doesNotMatch(JSON.stringify(delivered), /PRIVATE_ERROR|PRIVATE_CARRY/);
});

test("accepted paste checkpoints survive blocked storage, terminal races and worker restart", async () => {
  const background = worker(async () => { throw new Error("offline"); });
  await background.settled();
  await background.ack(event(1, { destinationPlatform: "gemini", lastStage: "paste_started" }));
  await background.settled();
  await startOwnedPaste(background);
  const release = blockStorage(background, "local", "get");
  const checkpoint = pasteCheckpoint(background, "received", { paste_ms: 0 });
  const marker = { event: "paste_verify", at_ms: 19, code: "paste_unconfirmed" };
  const unrelatedEvents = Array.from({ length: 30 }, (_, i) => ({ event: "paste_start", at_ms: i }));
  const verified = pasteCheckpoint(background, "verified", { paste_ms: 20, paste_populated: true, editor_text_chars: 30,
    paste_events: [...unrelatedEvents, marker, marker] });
  const terminal = background.ack(event(1, { destinationPlatform: "gemini", status: "failed", lastStage: "paste_started", failureReason: "paste_failed",
    diagnostics: { version: 1, error_code: "message_timeout", paste_events: [] } }));
  try {
    assert.equal(background.evaluate("fixturePasteTrace.diagnostics.paste_populated"), true, "a checkpoint enriches the active trace before storage settles");
  } finally { release(); }
  assert.equal((await checkpoint).ok, true);
  assert.equal((await verified).ok, true);
  await terminal;
  await background.settled();
  const delivered = [];
  const restarted = worker(async (_url, options) => { delivered.push(JSON.parse(options.body)); return success(); }, background.shared);
  await restarted.settled();
  await restarted.retry();
  assert.equal(delivered.at(-1).status, "failed");
  assert.equal(delivered.at(-1).diagnostics.paste_populated, true, "a paste observation must not rewrite the terminal outcome");
  assert.deepEqual(delivered.at(-1).diagnostics.paste_events,
    [{ event: "paste_start", at_ms: 0 }, marker, { event: "paste_complete", at_ms: 20 }],
    "Only one valid clipping marker may supplement the bounded worker-owned milestones");
});

for (const waitAt of ["before dispatch", "after destination receipt"]) {
  test(`manual Copy during paste retains the worker cutoff: ${waitAt}`, async () => {
    const background = worker(async () => { throw new Error("offline"); });
    await background.settled();
    const transfer = event(1, { destinationPlatform: "deepseek", lastStage: "paste_started" });
    await background.ack(transfer);
    background.evaluate(`
      globalThis.atWait = new Promise(resolve => globalThis.arrived = resolve);
      globalThis.gate = new Promise(resolve => globalThis.releaseGate = resolve);
      const source = { id: 42, url: "https://claude.ai/chat/source" };
      chrome.tabs.get = async tabId => {
        if (tabId === 42 && ${waitAt === "before dispatch"}) { arrived(); await gate; }
        return tabId === 42 ? source : { id: 84, url: "https://chat.deepseek.com/", status: "complete" };
      };
      chrome.tabs.sendMessage = async (_id, message) => {
        if (message.type === "PASTE_CONTEXT") { arrived(); await gate; }
        return { ok: true };
      };
      globalThis.pendingTransfer = transferToDestination("deepseek", "PRIVATE_CARRY", 84, "${id(1)}", true,
        Date.now() + 60000, source).catch(() => {});
    `);
    try {
      await background.evaluate("atWait");
      if (waitAt === "after destination receipt") {
        const received = await pasteCheckpoint(background, "received", { paste_ms: 0 },
          { tab: { id: 84, url: "https://chat.deepseek.com/" } }, { destination: "deepseek" });
        assert.equal(received.ok, true);
      }
      const cancel = () => new Promise(resolve => background.listeners.message({ type: "CANCEL_TRANSFER",
        transferId: id(1), preserveDestination: true }, { id: "fixture-extension", frameId: 0, tab: { id: 42 } }, resolve));
      const terminal = () => background.ack({ ...transfer, status: "failed", failureReason: "user_cancelled",
        diagnostics: { version: 1, error_origin: "source", error_code: "user_cancelled", last_operation: "paste_start",
          events: [{ event: "cancelled", at_ms: 15000, code: "paste_unconfirmed" }] } });
      if (waitAt === "before dispatch") {
        // The source can report first after the live worker timeline has already been capped.
        background.evaluate(`for (let i = 1; i <= 36; i++) CapTransferDiagnostics.event(
          transferOperations.get("${id(1)}").pasteProgress.diagnostics, "destination_prepare", i, "delivery_events");`);
        await terminal(); await cancel();
      }
      else { await cancel(); await terminal(); }
    } finally {
      background.evaluate("releaseGate()");
      await background.evaluate("pendingTransfer");
    }
    await background.settled();
    const report = background.shared.local[OUTBOX].find(entry => entry.payload.attempt_id === id(1)).payload;
    assert.equal(report.status, "failed");
    assert.equal(report.failure_reason, "user_cancelled");
    assert.equal(report.diagnostics.error_origin, "source");
    assert.equal(report.diagnostics.diagnostics_revision, 4);
    assert.equal(report.diagnostics.message_attempts, waitAt === "before dispatch" ? 0 : 1);
    if (waitAt === "before dispatch") assert.equal(report.diagnostics.events_truncated, true);
    assert.ok(report.diagnostics.delivery_events.some(step => step.event === "paste_start"));
    assert.equal(report.diagnostics.delivery_events.some(step => step.event === "message_send"), waitAt !== "before dispatch");
    assert.equal(report.diagnostics.paste_events?.some(step => step.event === "paste_start") || false, waitAt !== "before dispatch");
    assert.equal(report.diagnostics.paste_populated, undefined);
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE_CARRY|claude\.ai|chat\.deepseek/);
  });
}

test("delivery diagnosis never waits for blocked storage", async () => {
  const background = worker(success);
  await background.settled();
  await background.ack(event(1, { destinationPlatform: "grok", lastStage: "paste_started" }));
  await background.settled();
  background.evaluate('transferToDestinationObserved = async () => ({ timing: {} })');
  const release = blockStorage(background, "session", "get");
  let finished = false;
  const pending = background.evaluate(`transferToDestination("grok", "PRIVATE_CARRY", null, "${id(1)}", true, null, { id: 42 })`).then(() => { finished = true; });
  try {
    for (let round = 0; round < 10 && !finished; round++) await new Promise(setImmediate);
    assert.equal(finished, true, "optional diagnosis cannot block the delivery reply");
  } finally { release(); await pending; await background.settled(); }
});

test("DOM deadline extensions survive worker restart beyond the old six-minute report expiry", async () => {
  const delivered = [];
  const fetch = async (_url, options) => { delivered.push(JSON.parse(options.body)); return success(); };
  const background = worker(fetch);
  await background.settled();
  await background.ack(event(1, { lastStage: "capture_started" }));
  await background.settled();
  background.evaluate('chrome.runtime.id = "extension-id"');
  const deadlineAt = NOW + 26 * 60000;
  const reply = await new Promise(resolve => background.listeners.message({
    type: "EXTEND_DOM_CAPTURE_DEADLINE", transferId: id(1), deadlineAt
  }, { id: "extension-id", frameId: 0, tab: { id: 42, url: "https://claude.ai/chat/source" } }, resolve));
  assert.equal(reply.ok, true);
  await background.persisted();
  assert.equal(background.shared.session[ACTIVE][id(1)].expiresAt, deadlineAt);

  // No new scroll snapshot while the browser sleeps; reload must still retain
  // the real interruption instead of dropping this still-allowed attempt.
  const restarted = worker(fetch, background.shared, NOW + 7 * 60000);
  await restarted.settled();
  await restarted.listeners.updated(42, { status: "loading" });
  await restarted.settled();
  assert.equal(restarted.shared.session[ACTIVE][id(1)].event.failureReason, "client_interrupted");
  assert.ok(delivered.some(payload => payload.attempt_id === id(1) && payload.failure_reason === "client_interrupted"));
});

test("source document reload retains an interrupted report when the old page cannot reply", async () => {
  const delivered = [];
  const background = worker(async (_url, options) => { delivered.push(JSON.parse(options.body)); return success(); });
  await background.settled();
  await background.ack(event(1, { lastStage: "paste_started", reportedModel: "local-direct" }));
  await background.settled();
  await background.listeners.updated?.(42, { status: "loading", url: "https://deepseek.invalid/PRIVATE_CHAT" });
  await background.settled();
  assert.equal(delivered.at(-1).status, "failed");
  assert.equal(delivered.at(-1).failure_reason, "client_interrupted");
  assert.equal(delivered.at(-1).last_stage, "paste_started");
  assert.equal(delivered.at(-1).diagnostics.error_code, "conversation_changed");
  assert.equal(delivered.at(-1).diagnostics.source_changed, true);
  assert.equal(delivered.at(-1).diagnostics.events.at(-1).code, "conversation_changed");
  assert.equal(delivered.at(-1).reported_model, "local-direct");
  assert.doesNotMatch(JSON.stringify(delivered), /PRIVATE_CHAT|deepseek\.invalid/);
});

for (const closed of [false, true]) test(`source ${closed ? "closure" : "reload"} is reported when optional session restoration rejects`, async () => {
  const delivered = [];
  const background = worker(async (_url, options) => { delivered.push(JSON.parse(options.body)); return success(); });
  await background.settled();
  await background.ack(event(1, { lastStage: "paste_started", reportedModel: "local-direct" }));
  await background.settled();
  background.evaluate(`chrome.storage.session.get = async () => { throw new Error("session unavailable"); };`);
  if (closed) {
    background.evaluate(`const op = getTransferOperation("${id(1)}", { id: 42, url: "https://claude.ai/chat/source" }, Date.now() + 60000);
      op.destinationId = "chatgpt";
      op.pasteProgress = { diagnostics: { version: 1 }, nativeSends: 1 };`);
    await background.listeners.removed(42);
  } else await background.listeners.updated(42, { status: "loading" });
  await background.settled();
  assert.equal(delivered.at(-1).status, "failed");
  assert.equal(delivered.at(-1).failure_reason, closed ? "user_cancelled" : "client_interrupted");
  assert.equal(delivered.at(-1).diagnostics.error_code, closed ? "source_tab_closed" : "conversation_changed");
  if (closed) assert.equal(delivered.at(-1).diagnostics.message_attempts, 1);
  assert.equal(delivered.at(-1).last_stage, "paste_started");
  assert.equal(delivered.at(-1).reported_model, "local-direct");
  // A failed restore must not revive an expired in-memory attempt later.
  await background.ack(event(2));
  await background.settled();
  background.clock.now += 7 * 60 * 1000;
  const count = delivered.length;
  await background.listeners.removed(42);
  await background.settled();
  assert.equal(delivered.length, count);
});

test("source reload cancels only its owned work and preserves completed and newer reports", async () => {
  const background = worker(async () => { throw new Error("offline"); });
  await background.settled();
  await background.ack(event(1, { lastStage: "paste_started" }));
  await background.ack(event(2, { status: "succeeded", lastStage: "completed" }));
  await background.ack(event(3, { attemptedAt: new Date(NOW + 1).toISOString() }));
  await background.settled();
  background.evaluate(`getTransferOperation("${id(1)}", { id: 42 }).tabIds.add(100); getTransferOperation("other-source", { id: 99 }).tabIds.add(42);`);
  await background.listeners.updated(100, { status: "loading" });
  await background.listeners.updated(42, { status: "complete" });
  assert.equal(background.shared.session[ACTIVE][id(1)].event.status, "started");
  await background.listeners.updated(42, { status: "loading" });
  await background.settled();
  assert.equal(background.shared.session[ACTIVE][id(1)].event.failureReason, "client_interrupted");
  assert.equal(background.shared.session[ACTIVE][id(2)].event.status, "succeeded");
  assert.equal(background.shared.session[ACTIVE][id(3)].event.status, "started");
  assert.equal(background.evaluate(`transferOperations.get("${id(1)}").controller.signal.aborted`), true);
  assert.equal(background.evaluate('transferOperations.get("other-source").controller.signal.aborted'), false);
});

test("expired active attempts become unknown diagnostics without manufactured failure events", async () => {
  const shared = profile({}, { [ACTIVE]: {
    [id(1)]: { event: event(), tabId: 42, expiresAt: NOW - 1 },
    [id(2)]: { event: event(2, { status: "failed", failureReason: "paste_failed" }), tabId: 42, expiresAt: NOW - 1 }
  } });
  const delivered = [];
  const background = worker(async (_url, options) => { delivered.push(JSON.parse(options.body)); return success(); }, shared);
  await background.settled();
  await background.listeners.removed(42);
  await background.settled();
  assert.deepEqual(delivered, []);
  assert.deepEqual(shared.session[ACTIVE], {});
  assert.equal(shared.local[DIAGNOSTICS].counts.outcome_unknown, 1);
  assert.equal(shared.local[DIAGNOSTICS].recent[0].status, "started");
});

test("active expiry is rechecked on tab removal even when the same worker stays alive", async () => {
  const background = worker(async () => { throw new Error("offline"); });
  await background.settled();
  await background.ack(event());
  await background.settled();
  background.clock.now += 7 * 60 * 1000;
  await background.listeners.removed(42);
  await background.settled();
  assert.equal(background.shared.local[OUTBOX][0].payload.status, "started");
  assert.equal(background.shared.local[DIAGNOSTICS].counts.outcome_unknown, 1);
  assert.deepEqual(background.shared.session[ACTIVE], {});
});

test("compaction keeps progress monotonic and the first terminal outcome and timestamp sticky", async () => {
  const background = worker(async () => { throw new Error("offline"); });
  await background.settled();
  await background.ack(event(1, { lastStage: "summary_completed" }));
  await background.ack(event(1, { lastStage: "capture_started", characterCount: null }));
  await background.ack(event(1, { status: "failed", lastStage: "paste_started", failureReason: "paste_failed" }));
  background.clock.now += 2000;
  await background.ack(event(1, { status: "succeeded", lastStage: "completed" }));
  await background.settled();
  const queued = background.shared.local[OUTBOX][0].payload;
  assert.equal(queued.status, "failed");
  assert.equal(queued.last_stage, "paste_started");
  assert.equal(queued.failure_reason, "paste_failed");
  assert.equal(queued.character_count, 30);
  assert.equal(queued.completed_at, "2026-10-02T10:00:00.000Z");
  assert.equal(background.shared.local[OUTBOX].length, 1);
});

test("queue bounds remove progress before terminals and record expired or overflowed terminal outcomes", async () => {
  const inputs = [];
  for (let number = 1; number <= 505; number++) inputs.push({ deliveryId: id(number + 1000), payload: payload(number), queuedAt: NOW });
  for (let number = 506; number <= 510; number++) inputs.push({ deliveryId: id(number + 1000), payload: payload(number, {
    status: "succeeded", last_stage: "completed"
  }), queuedAt: NOW });
  inputs.push({ deliveryId: id(1600), payload: payload(600, { status: "failed", failure_reason: "paste_failed" }), queuedAt: NOW - 8 * 24 * 60 * 60 * 1000 });
  const shared = profile({ [OUTBOX]: inputs });
  const background = worker(async () => { throw new Error("offline"); }, shared);
  await background.settled();
  assert.equal(shared.local[OUTBOX].length, 500);
  assert.equal(shared.local[OUTBOX].filter(entry => entry.payload.status === "succeeded").length, 5);
  assert.equal(shared.local[DIAGNOSTICS].counts.overflow_progress, 10);
  assert.equal(shared.local[DIAGNOSTICS].counts.expired_terminal, 1);
  assert.ok(shared.local[DIAGNOSTICS].recent.some(input => input.attemptId === id(600) && input.reason === "expired_terminal"));
  const allTerminal = profile({ [OUTBOX]: Array.from({ length: 601 }, (_entry, number) => ({ deliveryId: id(number + 2000), payload: payload(number + 1, {
    status: "succeeded", last_stage: "completed"
  }), queuedAt: NOW })) });
  const second = worker(async () => { throw new Error("offline"); }, allTerminal);
  await second.settled();
  assert.equal(allTerminal.local[OUTBOX].length, 500);
  assert.equal(allTerminal.local[DIAGNOSTICS].counts.overflow_terminal, 101);
  assert.equal(allTerminal.local[DIAGNOSTICS].recent.length, 100);
  allTerminal.local[OUTBOX].push({ deliveryId: id(9900), payload: payload(9900, {
    summary_proof: "a".repeat(64), last_stage: "summary_completed"
  }), queuedAt: NOW });
  const third = worker(async () => { throw new Error("offline"); }, allTerminal);
  await third.settled();
  assert.equal(allTerminal.local[DIAGNOSTICS].counts.overflow_terminal, 101, "a proof must be trimmed before a terminal outcome");
  assert.equal(allTerminal.local[DIAGNOSTICS].counts.overflow_confirmation, 1);
  assert.equal(allTerminal.local[DIAGNOSTICS].recent.at(-1).summaryConfirmed, true);
  allTerminal.local[OUTBOX].push({ deliveryId: id(9901), queuedAt: NOW,
    payload: { attempt_id: id(9901), install_id: id(999), rating: 4 } });
  await worker(async () => { throw new Error("offline"); }, allTerminal).settled();
  assert.equal(allTerminal.local[DIAGNOSTICS].counts.overflow_rating, 1);
  assert.equal(allTerminal.local[DIAGNOSTICS].counts.overflow_terminal, 101);
});

for (const scenario of [
  { name: "terminal over progress", terminals: false, signed: false, terminal: true, dropped: 1, reason: "overflow_progress" },
  { name: "receipt over progress", terminals: false, signed: true, terminal: false, dropped: 1, reason: "overflow_progress" },
  { name: "new terminal in a terminal-only queue", terminals: true, signed: false, terminal: true, dropped: 1, reason: "overflow_terminal" },
  { name: "progress below terminals", terminals: true, signed: false, terminal: false, dropped: 501, reason: "overflow_progress" },
  { name: "receipt below terminals", terminals: true, signed: true, terminal: false, dropped: 501, reason: "overflow_confirmation" }
]) test(`outbox appends ${scenario.name} with one bounded durable snapshot when later writes fail`, async () => {
  const proof = "d".repeat(64);
  const incoming = event(501, { status: scenario.terminal ? "succeeded" : "started",
    lastStage: scenario.terminal ? "completed" : scenario.signed ? "summary_completed" : "capture_completed" });
  // Match persisted field order so the single-write guard observes the append,
  // rather than a preliminary serialization cleanup.
  const entries = Array.from({ length: 500 }, (_, i) => ({ deliveryId: id(i + 10000),
    payload: payload(i + 1, scenario.terminals ? { status: "succeeded", last_stage: "completed" } : {}), queuedAt: NOW }));
  const shared = profile({
    [DIAGNOSTICS]: { counts: {}, recent: [], retry: { failures: 1, nextAttemptAt: NOW + 60000, kind: "retry" } }
  }, scenario.signed ? { [ACTIVE]: { [id(501)]: {
    event: event(501), tabId: 42, expiresAt: NOW + 300000, summary_proof: proof,
    summary_confirmed_at: new Date(NOW).toISOString(), model: "gemini-3.5-flash-lite"
  } } } : {});
  const background = worker(async () => { throw new Error("offline"); }, shared);
  await background.settled();
  // Seed after startup: this fixture owns append atomicity. The preceding
  // queue-bounds test covers restoring full queues, including 601 terminals.
  shared.local[OUTBOX] = entries;
  // Simulate storage becoming unavailable after its first outbox commit.
  // A post-write cleanup cannot repair an already oversized durable snapshot.
  background.evaluate(`globalThis.outboxWriteSizes = []; const originalSet = chrome.storage.local.set;
    chrome.storage.local.set = async entries => {
      const outbox = entries[${JSON.stringify(OUTBOX)}];
      if (Array.isArray(outbox)) {
        outboxWriteSizes.push(outbox.length);
        if (outboxWriteSizes.length > 1) throw new Error("storage unavailable after first outbox commit");
      }
      return originalSet(entries);
    };`);
  const acknowledgement = await background.ack(incoming);
  assert.equal(acknowledgement.ok, true, JSON.stringify(acknowledgement));
  await background.settled();
  assert.deepEqual(Array.from(background.evaluate("outboxWriteSizes")), [500]);
  assert.equal(shared.local[OUTBOX].length, 500);
  assert.ok(shared.local[OUTBOX].every(entry => entry.payload.attempt_id !== id(scenario.dropped)));
  assert.equal(shared.local[DIAGNOSTICS].counts[scenario.reason], 1);
  assert.equal(shared.local[DIAGNOSTICS].recent.at(-1).attemptId, id(scenario.dropped));
  assert.doesNotMatch(JSON.stringify(shared.local[DIAGNOSTICS]), new RegExp(proof));
  const retained = shared.local[OUTBOX].find(entry => entry.payload.attempt_id === id(501));
  if (scenario.dropped === 501) assert.equal(retained, undefined);
  else {
    assert.equal(retained.payload.status, incoming.status);
    assert.equal(retained.payload.last_stage, incoming.lastStage);
    if (scenario.signed) {
      assert.equal(retained.payload.summary_proof, proof);
      assert.equal(retained.payload.model, "gemini-3.5-flash-lite");
    }
  }
});

clockTest("slow storage progress bursts retain summary attribution within the existing optional deadline", async t => {
  t.mock.timers.setTime(NOW);
  const requests = [];
  const background = worker(async (url, options) => {
    if (url.endsWith("/api/telemetry")) throw new Error("offline");
    requests.push(JSON.parse(options.body));
    return { ok: true, status: 200, json: async () => ({ summary: "available summary" }) };
  }, profile(), () => Date.now());
  await background.settled();
  // Thirty milliseconds per storage operation models a responsive but slow
  // profile. Progress snapshots queue without waiting in the source page.
  background.evaluate(`for (const area of ["local", "session"]) for (const method of ["get", "set"]) {
    const original = chrome.storage[area][method];
    chrome.storage[area][method] = async (...args) => {
      await new Promise(resolve => setTimeout(resolve, 30));
      return original(...args);
    };
  }`);
  const stages = ["intent_started", "capture_started", "capture_completed", "summary_request_started"];
  const snapshots = stages.map(lastStage => background.ack(event(1, { lastStage })));
  const startedAt = Date.now();
  const operation = summaryWithin(background, NOW + 5000);
  try {
    const result = await operation.observed;
    assert.equal(result?.summary, "available summary");
    assert.equal(requests.length, 1);
    assert.equal(requests[0].telemetry?.attempt_id, id(1), "Responsive storage must retain attribution through the progress burst.");
    assert.equal(requests[0].telemetry.last_stage, "summary_request_started");
    assert.ok(Date.now() - startedAt < 1000);
  } finally {
    await operation.request;
    await Promise.all(snapshots);
    await background.settled();
  }
});

test("active restore still removes expired and malformed records and sanitizes a retained signed receipt", async () => {
  const proof = "c".repeat(64);
  const shared = profile({}, { [ACTIVE]: {
    [id(1)]: { event: { ...event(), extensionVersion: "1.4.5", untrusted: "SENSITIVE_ACTIVE_VALUE" }, tabId: 42,
      expiresAt: NOW + 300000, summary_proof: proof, summary_confirmed_at: new Date(NOW).toISOString(),
      model: "gemini-3.5-flash-lite", untrusted: "SENSITIVE_ACTIVE_VALUE" },
    [id(2)]: { event: event(2), tabId: 42, expiresAt: NOW - 1 },
    [id(3)]: { event: event(4), tabId: 42, expiresAt: NOW + 300000 }
  } });
  const background = worker(async () => { throw new Error("offline"); }, shared);
  await background.settled();
  assert.deepEqual(Object.keys(shared.session[ACTIVE]), [id(1)]);
  assert.equal(shared.session[ACTIVE][id(1)].summary_proof, proof);
  assert.equal(shared.session[ACTIVE][id(1)].event.extensionVersion, "1.4.5");
  assert.doesNotMatch(JSON.stringify(shared), /SENSITIVE_ACTIVE_VALUE/);
  assert.equal(shared.local[DIAGNOSTICS].counts.outcome_unknown, 1);
  await background.listeners.removed(42);
  await background.settled();
  assert.equal(shared.local[OUTBOX][0].payload.failure_reason, "user_cancelled");
  assert.equal(shared.local[OUTBOX][0].payload.summary_proof, proof);
});

for (const area of ["local", "session"]) {
  clockTest(`stalled ${area} telemetry reads allow summaries, cache reuse and later requests`, async t => {
    t.mock.timers.setTime(NOW);
    const summaryRequests = [];
    const background = worker(async (url, options) => {
      if (url.endsWith("/api/telemetry")) throw new Error("offline");
      summaryRequests.push(JSON.parse(options.body));
      return { ok: true, status: 200, json: async () => ({ summary: "available summary", timing: { model: "gemini-3.5-flash-lite" } }) };
    }, profile(), () => Date.now());
    await background.settled();
    await background.ack(event());
    await background.settled();
    const release = blockStorage(background, area, "get");
    const first = summaryWithin(background, NOW + 5000);
    let later;
    try {
      const response = await first.observed;
      assert.equal(response?.ok, true, "A stalled attribution read must not hold the summary indefinitely.");
      assert.equal(response.summary, "available summary");
      assert.equal(response.timing.backend.model, "gemini-3.5-flash-lite");
      assert.ok(Date.now() - NOW < 100, "Prepared attribution must bypass the blocked storage queue.");
      const cached = await summaryWithin(background, NOW + 5000).observed;
      assert.equal(cached?.timing.source, "cache");
      assert.equal(cached?.timing.backend.model, "gemini-3.5-flash-lite");
      later = summaryWithin(background, NOW + 5000, "Another captured transcript");
      assert.equal((await later.observed)?.ok, true, "The blocked queue must not freeze later summaries.");
      assert.equal(summaryRequests.length, 2);
      assert.ok(summaryRequests.every(input => input.telemetry?.attempt_id === id(1)), "Prepared attribution survives stalled storage.");
    } finally {
      release();
      await first.request;
      await later?.request;
      await background.settled();
    }
    assert.equal(summaryRequests.length, 2, "Late attribution reads must not resend summary requests.");
    await background.ack(event(1, { lastStage: "summary_completed", reportedModel: "gemini-3.5-flash-lite" }));
    await background.ack(event(1, { status: "succeeded", lastStage: "completed" }));
    await background.settled();
    const terminal = background.shared.local[OUTBOX][0].payload;
    assert.equal(terminal.reported_model, "gemini-3.5-flash-lite", "A storage timeout must not lose the model when the source reports its actual result.");
    assert.equal(terminal.summary_proof, undefined);
    assert.equal(terminal.model, undefined);
    await background.ack(event(2));
    const recovered = await summaryWithin(background, Date.now() + 5000, "Transcript after storage recovery", id(2)).observed;
    assert.equal(recovered?.ok, true);
    assert.equal(summaryRequests[2].telemetry.attempt_id, id(2), "A new transfer must regain signing context after storage recovers.");
    await background.settled();
  });

  clockTest(`stalled ${area} receipt writes return the summary and preserve its late terminal proof`, async t => {
    t.mock.timers.setTime(NOW);
    const proof = "e".repeat(64), confirmedAt = new Date(NOW).toISOString();
    let release, requests = 0;
    const background = worker(async url => {
      if (url.endsWith("/api/telemetry")) throw new Error("offline");
      requests++;
      return { ok: true, status: 200, json: async () => {
        release = blockStorage(background, area, "set");
        return { summary: "generated summary", summaryProofV3: proof, summaryModel: "gemini-3.5-flash-lite", summaryConfirmedAt: confirmedAt };
      } };
    }, profile(), () => Date.now());
    await background.settled();
    await background.ack(event());
    await background.settled();
    const first = summaryWithin(background, NOW + 5000);
    let terminal;
    try {
      const response = await first.observed;
      assert.equal(response?.ok, true, "A completed summary must not wait indefinitely for its receipt write.");
      assert.equal(response.summary, "generated summary");
      assert.ok(Date.now() - NOW <= 1000);
      assert.equal((await summaryWithin(background, NOW + 5000).observed)?.timing.source, "cache");
      assert.equal(requests, 1);
      terminal = background.ack(event(1, { status: "succeeded", lastStage: "completed" }));
    } finally {
      release?.();
      await first.request;
      await terminal;
      await background.settled();
    }
    const retained = background.shared.local[OUTBOX][0].payload;
    assert.equal(retained.status, "succeeded");
    assert.equal(retained.summary_proof, proof);
    assert.equal(retained.summary_confirmed_at, confirmedAt);
    assert.equal(retained.model, "gemini-3.5-flash-lite");
    assert.equal(background.shared.session[ACTIVE][id(1)].summary_proof, proof);
  });

  for (const stage of ["snapshot", "receipt"]) clockTest(`transfer expiry interrupts a stalled ${area} ${stage} without late success`, async t => {
    t.mock.timers.setTime(NOW);
    let release, requests = 0;
    const background = worker(async url => {
      if (url.endsWith("/api/telemetry")) throw new Error("offline");
      requests++;
      return { ok: true, status: 200, json: async () => {
        if (stage === "receipt") release = blockStorage(background, area, "set");
        return { summary: "generated summary", summaryProofV2: "f".repeat(64), summaryConfirmedAt: new Date(NOW).toISOString() };
      } };
    }, profile(), () => Date.now());
    await background.settled();
    await background.ack(event());
    await background.settled();
    if (stage === "snapshot") {
      // A restarted worker has durable capture state but no prepared memory snapshot.
      background.evaluate("preparedSummaryTelemetry.clear()");
      release = blockStorage(background, area, "get");
    }
    const operation = summaryWithin(background, NOW + 50);
    try {
      const response = await operation.observed;
      assert.equal(response?.ok, false, "Expiry must reply while the storage operation is still stalled.");
      assert.equal(response.code, "transfer_timeout");
      assert.equal(Date.now(), NOW + 50);
      assert.equal(requests, stage === "snapshot" ? 0 : 1);
      assert.equal(background.evaluate("summaryInflight.size"), 0);
      assert.equal(background.evaluate("summaryCache.size"), 0);
    } finally {
      release?.();
      await operation.request;
      await background.settled();
    }
  });

  clockTest(`an expired ${area} receipt completion rejects success before a delayed timer fires`, async t => {
    t.mock.timers.setTime(NOW);
    let release, signal, receiptStarted;
    const began = new Promise(resolve => { receiptStarted = resolve; });
    const background = worker(async (url, options) => {
      if (url.endsWith("/api/telemetry")) throw new Error("offline");
      signal = options.signal;
      return { ok: true, status: 200, json: async () => {
        release = blockStorage(background, area, "set");
        receiptStarted();
        return { summary: "generated summary", summaryProofV2: "f".repeat(64), summaryConfirmedAt: new Date(NOW).toISOString() };
      } };
    });
    await background.settled();
    await background.ack(event());
    await background.settled();
    const operation = summaryWithin(background, NOW + 50);
    try {
      await began;
      await release.began;
      assert.equal(signal.aborted, false);
      // Elapsed time can exceed the deadline while queued response/storage
      // microtasks run ahead of timer tasks on a busy worker.
      background.clock.now = NOW + 100;
      release();
      const response = await operation.observed;
      assert.equal(response?.ok, false);
      assert.equal(response.code, "transfer_timeout");
      assert.equal(background.evaluate("summaryCache.size"), 0);
    } finally {
      release?.();
      await operation.request;
      await background.settled();
    }
  });

  for (const prepared of [false, true]) test(`telemetry storage ${area} read failure cannot block a ${prepared ? "prepared" : "cold"} summary`, async () => {
    const summaryRequests = [];
    const background = worker(async (url, options) => {
      if (url.endsWith("/api/telemetry")) throw new Error("offline");
      summaryRequests.push(JSON.parse(options.body));
      return { ok: true, status: 200, json: async () => ({ summary: "available summary" }) };
    });
    await background.settled();
    await background.ack(event());
    await background.settled();
    if (!prepared) background.evaluate("preparedSummaryTelemetry.clear()");
    background.evaluate(`chrome.storage.${area}.get = async () => { throw new Error("storage unavailable"); }`);
    const response = await new Promise(resolve => background.listeners.message({
      type: "SUMMARIZE_WITH_BACKEND", conversation: "transcript", transferId: id(1)
    }, {}, resolve));
    await background.settled();
    assert.equal(response.ok, true);
    assert.equal(response.summary, "available summary");
    assert.equal(summaryRequests.length, 1);
    assert.equal(summaryRequests[0].telemetry?.attempt_id, prepared ? id(1) : undefined);
  });

  test(`telemetry storage ${area} write failure cannot discard a successful summary or its recoverable receipt`, async () => {
    const proof = "d".repeat(64);
    const confirmedAt = "2026-10-02T10:00:03.000Z";
    const background = worker(async url => {
      if (url.endsWith("/api/telemetry")) throw new Error("offline");
      return { ok: true, status: 200, json: async () => {
        // Fail only after the provider has returned a valid summary. The other
        // storage area must still preserve proof for the later terminal report.
        background.evaluate(`globalThis.originalStorageSet = chrome.storage.${area}.set;
          chrome.storage.${area}.set = async () => { throw new Error("storage unavailable"); }`);
        return { summary: "generated summary", summaryProofV2: proof, summaryConfirmedAt: confirmedAt };
      } };
    });
    await background.settled();
    await background.ack(event());
    await background.settled();
    const response = await new Promise(resolve => background.listeners.message({
      type: "SUMMARIZE_WITH_BACKEND", conversation: "transcript", transferId: id(1)
    }, {}, resolve));
    await background.settled();
    assert.equal(response.ok, true);
    assert.equal(response.summary, "generated summary");
    const retainedReceipt = area === "local"
      ? background.shared.session[ACTIVE][id(1)]
      : background.shared.local[OUTBOX][0].payload;
    assert.equal(retainedReceipt.summary_proof, proof);
    assert.equal(retainedReceipt.summary_confirmed_at, confirmedAt);
    background.evaluate(`chrome.storage.${area}.set = globalThis.originalStorageSet`);
    await background.ack(event(1, { status: "succeeded", lastStage: "completed" }));
    await background.settled();
    const queued = background.shared.local[OUTBOX];
    assert.equal(queued.length, 1);
    assert.equal(queued[0].payload.status, "succeeded");
    assert.equal(queued[0].payload.summary_proof, proof);
    assert.equal(queued[0].payload.summary_confirmed_at, confirmedAt);
  });
}

clockTest("prepared capture metadata starts AI immediately through a blocked progress write and retains its signed receipt", async t => {
  t.mock.timers.setTime(NOW);
  const proof = "e".repeat(64), confirmedAt = new Date(NOW).toISOString();
  let request, fetchedAt;
  const background = worker(async (url, options) => {
    if (url.endsWith("/api/telemetry")) throw new Error("offline");
    fetchedAt = Date.now(); request = JSON.parse(options.body);
    return { ok: true, status: 200, json: async () => ({ summary: "generated summary", summaryProofV3: proof,
      summaryModel: "gemini-3.5-flash-lite", summaryConfirmedAt: confirmedAt }) };
  }, profile(), () => Date.now());
  await background.settled();
  await background.ack(event(1, { lastStage: "capture_started", characterCount: null }));
  await background.settled();
  const release = blockStorage(background, "session", "set");
  const progress = background.ack(event(1, { lastStage: "capture_completed", characterCount: 40000 }));
  await release.began;
  const latest = background.ack(event(1, { lastStage: "summary_request_started", characterCount: 40000 }));
  const operation = summaryWithin(background, NOW + 5000);
  try {
    assert.equal((await operation.observed)?.summary, "generated summary");
    assert.ok(fetchedAt - NOW < 100, "AI starts before optional receipt persistence waits.");
    assert.equal(request.telemetry.character_count, 40000);
    assert.equal(request.telemetry.last_stage, "summary_request_started");
  } finally {
    release(); await progress; await latest; await operation.request; await background.settled();
  }
  await background.ack(event(1, { status: "succeeded", lastStage: "completed", characterCount: 40000 }));
  await background.settled();
  const terminal = background.shared.local[OUTBOX][0].payload;
  assert.equal(terminal.summary_proof, proof);
  assert.equal(terminal.model, "gemini-3.5-flash-lite");
  assert.equal(terminal.character_count, 40000);
});

for (const area of ["local", "session"]) {
  clockTest(`a cold worker still bounds stalled ${area} attribution recovery`, async t => {
    t.mock.timers.setTime(NOW);
    let request;
    const background = worker(async (url, options) => {
      if (url.endsWith("/api/telemetry")) throw new Error("offline");
      request = JSON.parse(options.body);
      return { ok: true, status: 200, json: async () => ({ summary: "available summary" }) };
    }, profile({ [INSTALL]: id(999) }, { [ACTIVE]: { [id(1)]: { event: event(), tabId: 42, expiresAt: NOW + 300000 } } }), () => Date.now());
    await background.settled();
    const release = blockStorage(background, area, "get");
    const operation = summaryWithin(background, NOW + 5000);
    try {
      assert.equal((await operation.observed)?.summary, "available summary");
      assert.equal(request.telemetry, undefined);
      assert.equal(Date.now() - NOW, 1000);
    } finally {
      release(); await operation.request; await background.settled();
    }
  });
}

test("prepared attribution rejects conflicting identity and preserves terminal and expiry boundaries", async () => {
  const background = worker(async () => { throw new Error("offline"); });
  await background.settled();
  await background.ack(event());
  await background.ack(event(1, { sourcePlatform: "gemini", characterCount: 999 }));
  const prepared = background.evaluate(`getPreparedSummaryTelemetry("${id(1)}")`);
  assert.equal(prepared.source_platform, "claude");
  assert.equal(prepared.character_count, 30);
  await background.ack(event(1, { status: "failed", failureReason: "paste_failed" }));
  await background.ack(event(1, { lastStage: "summary_request_started" }));
  assert.equal(background.evaluate(`getPreparedSummaryTelemetry("${id(1)}")`), null);
  await background.ack(event(2));
  background.clock.now += 360001;
  assert.equal(background.evaluate(`getPreparedSummaryTelemetry("${id(2)}")`), null);
  await background.settled();
});

clockTest("the summary transport deadline also interrupts receipt storage without a transfer deadline", async t => {
  t.mock.timers.setTime(NOW);
  let release, signal, receiptStarted;
  const began = new Promise(resolve => { receiptStarted = resolve; });
  const background = worker(async (url, options) => {
    if (url.endsWith("/api/telemetry")) throw new Error("offline");
    signal = options.signal;
    return { ok: true, status: 200, json: async () => {
      release = blockStorage(background, "local", "set");
      receiptStarted();
      return { summary: "generated summary", summaryProofV2: "f".repeat(64), summaryConfirmedAt: new Date(NOW).toISOString() };
    } };
  }, profile(), () => Date.now());
  await background.settled();
  await background.ack(event());
  await background.settled();
  const operation = summaryWithin(background);
  try {
    await began;
    await release.began;
    t.mock.timers.tick(320000);
    const response = await operation.request;
    assert.equal(signal.aborted, true);
    assert.equal(response.ok, false);
    assert.equal(background.evaluate("summaryCache.size"), 0);
  } finally {
    release?.();
    await operation.request;
    await background.settled();
  }
});

test("JSON attempts survive stale source snapshots, durable compaction and worker restart",async()=>{
  const background=worker(async()=>{throw new Error("offline");}); await background.settled();
  const first={mode:"prefetch",outcome:"failed",step:"route",step_stage:"history",failure_check:"routing_unavailable",hook_ready:true,route_found:false,progress_seq:2};
  const retry={mode:"retry",outcome:"started",step:"read",step_stage:"history",progress_seq:5};
  const report=entries=>({version:1,json_attempts:entries});
  await background.ack(event(1,{diagnostics:report([first,retry])}));
  await background.ack(event(1,{diagnostics:report([{...retry,step:"hook",progress_seq:1}])}));
  await background.settled();
  const read=()=>background.shared.local[OUTBOX][0].payload.diagnostics.json_attempts;
  assert.deepEqual(read(),[first,retry]);
  const final={...retry,outcome:"failed",failure_check:"timeout",progress_seq:6};
  await background.ack(event(1,{diagnostics:report([final])}));
  await background.ack(event(1,{status:"failed",failureReason:"capture_failed",diagnostics:report([{...retry,progress_seq:99}])}));
  await background.settled(); assert.deepEqual(read(),[first,final]);
  const delivered=[];
  const restarted=worker(async(_url,options)=>{delivered.push(JSON.parse(options.body));return success();},background.shared);
  await restarted.settled(); await restarted.retry();
  assert.deepEqual(delivered.at(-1).diagnostics.json_attempts,[first,final]);
});

function followUpReport(bg, value, platform = "chatgpt", number = 1) {
  const urls = { chatgpt: "https://chatgpt.com/c/synthetic", claude: "https://claude.ai/chat/synthetic",
    gemini: "https://gemini.google.com/app/synthetic", grok: "https://grok.com/c/synthetic",
    deepseek: "https://chat.deepseek.com/a/chat/s/synthetic" };
  return new Promise(resolve => bg.listeners.message({
    type: "REPORT_FOLLOW_UP_COUNT", transferId: id(number), count: value, destination: platform
  }, { id: "fixture-extension", frameId: 0, tab: { id: number + 40, url: urls[platform] } }, resolve));
}

test("healthy follow-up totals durably coalesce for three seconds on every platform, including a lone send", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW });
  const shared = profile({ [INSTALL]: id(999) }), sent = [];
  const bg = worker(async (_, options) => { sent.push({ body: JSON.parse(options.body), at: Date.now() }); return success(); },
    shared, () => Date.now());
  const platforms = ["chatgpt", "claude", "gemini", "grok", "deepseek"];
  await bg.settled();
  for (const [i, p] of platforms.entries()) {
    await bg.ack(event(i + 1, { destinationPlatform: p, status: "succeeded", lastStage: "completed" }));
  }
  await bg.settled();
  sent.length = 0;
  assert.equal((await followUpReport(bg, 0)).ok, true);
  assert.equal(shared.local[OUTBOX][0].payload.follow_up_count, 0, "ack means durable, not delivered");
  assert.equal(sent.length, 0);
  assert.ok(bg.alarms.some(a => a.name === "flush-transfer-counts" && a.delayInMinutes === 1), "durable alarm fallback stays");
  t.mock.timers.tick(1000);
  assert.equal((await followUpReport(bg, 1)).ok, true);
  for (const [i, p] of platforms.entries()) {
    if (i) assert.equal((await followUpReport(bg, i + 1, p, i + 1)).ok, true);
  }
  t.mock.timers.tick(1999);
  assert.equal((await followUpReport(bg, 3)).ok, true);
  assert.equal(sent.length, 0, "the first deadline is not reset by newer totals");
  t.mock.timers.tick(1);
  await bg.settled();
  assert.deepEqual(sent.map(x => [x.body.destination_platform, x.body.follow_up_count]).sort(),
    [["chatgpt", 3], ["claude", 2], ["deepseek", 5], ["gemini", 3], ["grok", 4]]);
  assert.ok(sent.every(x => x.at === NOW + 3000), "healthy delivery starts after three seconds");
  assert.deepEqual(shared.local[OUTBOX], []);
  // One follow-up must reach the server even if the user never sends again.
  sent.length = 0;
  assert.equal((await followUpReport(bg, 4)).ok, true);
  t.mock.timers.tick(2999);
  assert.equal(sent.length, 0);
  t.mock.timers.tick(1);
  await bg.settled();
  assert.deepEqual(sent.map(x => x.body.follow_up_count), [4]);
  bg.listeners.alarm({ name: "flush-transfer-counts" }); // Late fallback is harmless.
  await bg.settled();
  assert.equal(sent.length, 1);
});

test("a count superseding an in-flight fast delivery remains durable and is delivered", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW });
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const shared = profile({ [INSTALL]: id(999) }), counts = [];
  const bg = worker(async (_, options) => {
    const p = JSON.parse(options.body);
    if (p.follow_up_count !== undefined) {
      counts.push(p.follow_up_count);
      if (p.follow_up_count === 1) { started.resolve(); return release.promise; }
    }
    return success();
  }, shared, () => Date.now());
  await bg.settled();
  await bg.ack(event(1, { status: "succeeded", lastStage: "completed" }));
  await bg.settled();
  assert.equal((await followUpReport(bg, 1)).ok, true);
  t.mock.timers.tick(3000);
  await started.promise;
  const older = shared.local[OUTBOX][0].deliveryId;
  assert.equal((await followUpReport(bg, 2)).ok, true);
  assert.notEqual(shared.local[OUTBOX][0].deliveryId, older);
  assert.equal(shared.local[OUTBOX][0].payload.follow_up_count, 2);
  release.resolve(success());
  await bg.settled();
  assert.deepEqual(counts, [1, 2]);
  assert.deepEqual(shared.local[OUTBOX], []);
  t.mock.timers.tick(3000);
  await bg.settled();
  assert.deepEqual(counts, [1, 2]);
});

test("fast count wakeups respect independent retry deadlines and consent withdrawal", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW });
  const consent = { granted: true }, shared = profile({ [INSTALL]: id(999) }), counts = [];
  const bg = worker(async (_, options) => {
    const p = JSON.parse(options.body);
    if (p.follow_up_count !== undefined) {
      counts.push(p.follow_up_count);
      if (p.follow_up_count === 1) return rejection(429, "telemetry_rate_limited", "90");
    }
    return success();
  }, shared, () => Date.now(), "1.4.6", consent);
  await bg.settled();
  await bg.ack(event(1, { status: "succeeded", lastStage: "completed" }));
  await bg.settled();
  assert.equal((await followUpReport(bg, 1)).ok, true);
  t.mock.timers.tick(3000);
  await bg.settled();
  const due = shared.local[OUTBOX][0].countRetryAt;
  assert.equal(due, NOW + 93000);
  assert.equal((await followUpReport(bg, 2)).ok, true);
  assert.equal(shared.local[OUTBOX][0].countRetryAt, due);
  t.mock.timers.tick(3000);
  await bg.settled();
  assert.deepEqual(counts, [1], "a fast wakeup cannot bypass Retry-After");
  t.mock.timers.tick(due - Date.now());
  bg.listeners.alarm({ name: "retry-transfer-counts" });
  await bg.settled();
  assert.deepEqual(counts, [1, 2]);
  assert.equal((await followUpReport(bg, 3)).ok, true);
  consent.granted = false;
  bg.listeners.permissionRemoved({ data_collection: ["technicalAndInteraction"] });
  await bg.settled();
  assert.deepEqual(shared.local[OUTBOX], []);
  t.mock.timers.tick(3000);
  await bg.settled();
  assert.deepEqual(counts, [1, 2], "withdrawal clears pending count delivery");
});

test("follow-up totals survive restart separately from a queued transfer and honor consent", async () => {
  const shared = profile({ [INSTALL]: id(999) }), sent = [];
  const send = async (_, options) => { sent.push(JSON.parse(options.body)); return success(); };
  const bg = worker(send, shared);
  await bg.settled();
  const count = (bg, value, frameId = 0) => new Promise(resolve => bg.listeners.message({
    type: "REPORT_FOLLOW_UP_COUNT", transferId: id(1), count: value, destination: "chatgpt"
  }, { id: "fixture-extension", frameId, tab: { id: 5, url: "https://chatgpt.com/c/private" } }, resolve));
  assert.equal((await count(bg, 9, 1)).ok, false);
  assert.equal((await count(bg, -1)).ok, false);
  for (const n of [0, 5, 12, 5]) assert.equal((await count(bg, n)).ok, true);
  assert.equal(shared.local[OUTBOX].length, 1);
  assert.equal(sent.length, 0);
  await bg.evaluate('appendTelemetryOutbox(' + JSON.stringify(payload(1, {status:"succeeded",last_stage:"completed"})) + ')');
  assert.equal(shared.local[OUTBOX].length, 2);
  // A restarted worker has lost its in-memory three-second timer.
  bg.evaluate("clearFollowUpFlush()");
  const restarted = worker(send, shared);
  await restarted.retry();
  assert.equal(sent[0].status, "succeeded");
  assert.deepEqual(sent[1], { attempt_id: id(1), install_id: id(999), destination_platform: "chatgpt", follow_up_count: 12 });
  const declined = worker(send, profile(), NOW, "1.4.6", { granted: false });
  assert.equal((await count(declined, 5)).ok, false);
  assert.equal(sent.length, 2);
});

test("a missing transfer keeps its count across restart without delaying the terminal report", async () => {
  const count = { attempt_id: id(1), install_id: id(999), destination_platform: "chatgpt", follow_up_count: 5 };
  const shared = profile({ [INSTALL]: id(999), [OUTBOX]: [{ deliveryId: id(31), payload: count, queuedAt: NOW }] });
  const sent = [];
  const send = async (_, options) => {
    sent.push(JSON.parse(options.body));
    return sent.length === 1 ? rejection(503, "telemetry_upstream_unavailable") : success();
  };
  const first = worker(send, shared);
  await first.retry();
  const retryAt = shared.local[OUTBOX][0].countRetryAt;
  assert.ok(retryAt > NOW);
  assert.equal(shared.local[DIAGNOSTICS]?.retry, undefined);
  const second = worker(send, shared);
  await second.ack(event(1, { status: "succeeded", lastStage: "completed" }));
  await second.settled();
  assert.equal(sent[1].status, "succeeded");
  assert.equal(shared.local[OUTBOX].length, 1);
  second.clock.now = retryAt;
  second.listeners.alarm({ name: "retry-transfer-counts" });
  await second.settled();
  assert.deepEqual(sent[2], count);
  assert.equal(shared.local[OUTBOX].length, 0);
});

test("expired and displaced counts have their own diagnostics", async () => {
  const bg = worker(success);
  await bg.settled();
  await bg.evaluate(`compactTelemetryOutbox(Array.from({ length: TELEMETRY_OUTBOX_MAX_ENTRIES + 2 }, (_, index) => ({
    deliveryId: crypto.randomUUID(), queuedAt: Date.now() - (index ? 0 : TELEMETRY_OUTBOX_MAX_AGE_MS),
    payload: { attempt_id: crypto.randomUUID(), install_id: "${id(999)}", destination_platform: "claude", follow_up_count: 1 }
  })))`);
  assert.deepEqual(bg.shared.local[DIAGNOSTICS].counts, { expired_count: 1, overflow_count: 1 });
});

test("summary feedback belongs to the first success across visits, concurrent tabs and restarts", async () => {
  for (const local of [true, false]) {
    const shared = profile({ [INSTALL]: id(999) }), sent = [];
    const send = async (_, options) => {
      sent.push(JSON.parse(options.body));
      return { ...success(), headers: { get: name => name === "x-summary-feedback" && options.headers["X-Check-Feedback"] } };
    };
    const bg = worker(send, shared);
    await bg.settled();
    const complete = n => event(n, { status: "succeeded", lastStage: "completed",
      ...(local ? { reportedModel: "local-direct" } : {}) });
    await bg.ack(event(1, { status: "failed", lastStage: "paste_started", failureReason: "user_cancelled" }));
    await bg.ack(complete(2));
    await bg.settled();
    const ask = (target, tab, fields = {}) => new Promise(resolve => target.listeners.message({
      type: "CLAIM_SUMMARY_FEEDBACK", transferId: id(2), visit: NOW, ...fields
    }, { id: "fixture-extension", frameId: 0, tab: { id: tab, url: "https://chatgpt.com/c/example" } }, r => resolve(r.ok)));
    assert.equal(await ask(bg, 1), false);
    assert.equal(await ask(bg, 1, { transferId: id(1), tenth: true }), false);
    const restarted = worker(send, shared, NOW + 1000);
    await restarted.settled();
    assert.equal(await ask(restarted, 1, { visit: NOW + 1000 }), false, "revisiting never qualifies");
    const trigger = { tenth: true };
    assert.deepEqual(await Promise.all([ask(restarted, 1, trigger), ask(restarted, 2, trigger)]), [true, false]);
    await restarted.ack(complete(3));
    await restarted.settled();
    const again = worker(send, shared, NOW + 2000);
    await again.settled();
    assert.equal(await ask(again, 2, trigger), false);
    assert.equal(await ask(again, 2, { transferId: id(3), tenth: true }), false);
    const rate = { type: "RATE_SUMMARY", rating: 3 };
    assert.equal(await ask(again, 2, rate), false);
    const refused = worker(send, profile(shared.local), NOW, "1.4.6", { granted: false });
    assert.equal(await ask(refused, 1, rate), false);
    assert.equal(await ask(again, 1, rate), true);
    assert.equal(await ask(again, 1, rate), false);
    await again.settled();
    assert.deepEqual(sent.filter(p => p.rating), [{ attempt_id: id(2), install_id: id(999), rating: 3 }]);
    const reasons = { type: "SUMMARY_REASONS", rating: 3, reasons: ["missing_details", "progress"] };
    const later = worker(send, shared, NOW + 3000);
    await later.settled();
    assert.equal(await ask(later, 2, reasons), false);
    assert.equal(await ask(later, 1, { ...reasons, rating: 2 }), false);
    assert.equal(await ask(later, 1, { ...reasons, reasons: ["free text"] }), false);
    assert.equal(await ask(later, 1, reasons), true);
    assert.equal(await ask(later, 1, reasons), false);
    await later.settled();
    assert.deepEqual(sent.at(-1), { attempt_id: id(2), install_id: id(999), rating: 3, reasons: reasons.reasons });
  }
});

test("a rating retries separately from follow-ups and disappears on consent withdrawal", async () => {
  const key = "context-generator-summary-feedback-v1";
  const shared = profile({ [INSTALL]: id(999), [key]: { attempt: id(1), ready: true, claimed: 1, scope: "production" } });
  const bg = worker(async () => rejection(503, "temporary"), shared);
  await bg.settled();
  const submit = fields => new Promise(resolve => bg.listeners.message({ transferId: id(1), ...fields },
    { id: "fixture-extension", frameId: 0, tab: { id: 1, url: "https://chatgpt.com/c/example" } }, r => resolve(r.ok)));
  assert.ok(await submit({ type: "REPORT_FOLLOW_UP_COUNT", destination: "chatgpt", count: 10 }));
  assert.ok(await submit({ type: "RATE_SUMMARY", rating: 5 }));
  await bg.settled();
  assert.equal(shared.local[OUTBOX].length, 2);
  assert.equal(shared.local[key], "done");
  const sent = [];
  const send = async (_, options) => { sent.push(JSON.parse(options.body)); return success(); };
  const revoked = profile(shared.local);
  await worker(send, revoked, NOW + 86400000, "1.4.6", { granted: false }).settled();
  assert.deepEqual(revoked.local[OUTBOX], []);
  assert.equal(sent.length, 0);
  await worker(send, shared, NOW + 86400000).settled();
  assert.equal(sent.length, 2);
  assert.equal(sent.find(p => p.rating)?.rating, 5);
  assert.equal(sent.find(p => p.follow_up_count)?.follow_up_count, 10);
});

test("a pre-rating relay or Edge cannot discard a pending rating during rollback", async () => {
  const rating = { install_id: id(999), attempt_id: id(1), rating: 4 };
  for (const code of ["invalid_schema", "invalid_payload"]) {
    const shared = profile({ [INSTALL]: id(999), [OUTBOX]: [
      { deliveryId: id(2), queuedAt: NOW, payload: rating }
    ] });
    await worker(async () => rejection(400, code), shared).settled();
    assert.deepEqual(shared.local[OUTBOX][0]?.payload, rating);
    const sent = [];
    await worker(async (_, options) => {
      sent.push(JSON.parse(options.body));
      return success();
    }, shared, NOW + 3600001).settled();
    assert.deepEqual(sent, [rating]);
    assert.deepEqual(shared.local[OUTBOX], []);
  }
});

test("accepted follow-up count retries transient delivery after 30 seconds without losing its terminal identity", async () => {
  const shared = profile({ [INSTALL]: id(999) }), sent = [], rows = new Map();
  let failOnce = true;
  const bg = worker(async (_, options) => {
    const p = JSON.parse(options.body); sent.push(p);
    if (p.status) rows.set(p.attempt_id, { status: p.status, count: null });
    if (p.follow_up_count !== undefined) {
      if (p.follow_up_count === 2 && failOnce) { failOnce = false; throw new Error("PRIVATE_TRANSPORT_ERROR"); }
      const row = rows.get(p.attempt_id);
      assert.equal(row?.status, "succeeded");
      row.count = Math.max(row.count ?? -1, p.follow_up_count);
    }
    return success();
  }, shared);
  await bg.settled();
  const report = n => new Promise(resolve => bg.listeners.message({
    type: "REPORT_FOLLOW_UP_COUNT", transferId: id(1), count: n, destination: "claude"
  }, { id: "fixture-extension", frameId: 0, tab: { id: 5, url: "https://claude.ai/chat/synthetic" } }, resolve));
  await bg.ack(event(2, { sourcePlatform: "claude", destinationPlatform: "claude", characterCount: 154,
    status: "failed", lastStage: "paste_started", failureReason: "user_cancelled" }));
  await bg.settled();
  assert.equal((await report(0)).ok, true);
  await bg.ack(event(1, { sourcePlatform: "claude", destinationPlatform: "claude", characterCount: 154,
    status: "succeeded", lastStage: "completed", reportedModel: "local-direct" }));
  await bg.settled();
  assert.equal(rows.get(id(1)).count, 0);
  assert.equal((await report(1)).ok, true);
  assert.equal((await report(2)).ok, true);
  bg.clock.now = NOW + 60000;
  bg.listeners.alarm({ name: "flush-transfer-counts" });
  await bg.settled();
  assert.equal(rows.get(id(1)).count, 0);
  assert.equal(rows.get(id(2)).count, null, "failed attempt with same size stays separate");
  const entry = shared.local[OUTBOX][0], due = bg.clock.now + 30000;
  assert.equal(entry.payload.follow_up_count, 2);
  assert.equal(entry.countRetryAt, due);
  assert.equal(entry.countRetryFailures, 1);
  const retry = shared.local[DIAGNOSTICS].recent.at(-1);
  assert.deepEqual({ reason: retry.reason, attemptId: retry.attemptId, count: retry.followUpCount,
    failure: retry.failureKind, kind: retry.retryKind, failures: retry.retryFailures, retryAt: retry.retryAt }, {
    reason: "count_retry", attemptId: id(1), count: 2, failure: "transport", kind: "transient",
    failures: 1, retryAt: new Date(due).toISOString()
  });
  assert.doesNotMatch(JSON.stringify(shared.local[DIAGNOSTICS]), /PRIVATE_TRANSPORT_ERROR/);
  const numeric = () => sent.filter(p => p.follow_up_count !== undefined).map(p => p.follow_up_count);
  bg.clock.now = due - 1;
  bg.listeners.alarm({ name: "retry-transfer-counts" });
  await bg.settled();
  assert.deepEqual(numeric(), [0, 2], "do not try the count before its deadline");
  bg.clock.now = due;
  bg.listeners.alarm({ name: "retry-transfer-counts" });
  await bg.settled();
  assert.deepEqual(numeric(), [0, 2, 2]);
  assert.equal(rows.get(id(1)).count, 2);
  assert.deepEqual(shared.local[OUTBOX], []);
  assert.equal(shared.local[DIAGNOSTICS].lastDelivery.followUpCount, 2);
  bg.listeners.alarm({ name: "retry-transfer-counts" });
  await bg.settled();
  assert.deepEqual(numeric(), [0, 2, 2], "late alarm does not duplicate a confirmed delivery");
});

test("a newer count honors an older in-flight Retry-After and durable failure progression without blocking other transfers", async () => {
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const shared = profile({ [INSTALL]: id(999) }), sent = [];
  const first = worker(async (_, options) => {
    const p = JSON.parse(options.body); sent.push(p);
    if (p.follow_up_count === 1) { started.resolve(); return release.promise; }
    return success();
  }, shared);
  await first.settled();
  await first.ack(event(1, { status: "succeeded", lastStage: "completed" }));
  await first.settled();
  const submit = (bg, n) => new Promise(resolve => bg.listeners.message({
    type: "REPORT_FOLLOW_UP_COUNT", transferId: id(1), count: n, destination: "chatgpt"
  }, { id: "fixture-extension", frameId: 0, tab: { id: 5, url: "https://chatgpt.com/c/synthetic" } }, resolve));
  assert.equal((await submit(first, 1)).ok, true);
  first.listeners.alarm({ name: "flush-transfer-counts" });
  await started.promise;
  const oldDeliveryId = shared.local[OUTBOX][0].deliveryId;
  assert.equal((await submit(first, 2)).ok, true);
  assert.notEqual(shared.local[OUTBOX][0].deliveryId, oldDeliveryId);
  release.resolve(rejection(429, "telemetry_rate_limited", "90"));
  await first.settled();
  const counts = () => sent.filter(p => p.follow_up_count !== undefined).map(p => p.follow_up_count);
  assert.deepEqual(counts(), [1]);
  assert.equal(shared.local[OUTBOX][0].payload.follow_up_count, 2);
  assert.equal(shared.local[OUTBOX][0].countRetryAt, NOW + 90000);
  assert.equal(shared.local[OUTBOX][0].countRetryFailures, 1);
  assert.equal(shared.local[DIAGNOSTICS].recent.at(-1).httpStatus, 429);
  assert.equal(shared.local[DIAGNOSTICS].recent.at(-1).failureKind, "http");
  const second = worker(async (_, options) => {
    const p = JSON.parse(options.body); sent.push(p);
    return p.follow_up_count !== undefined ? rejection(503, "telemetry_upstream_unavailable") : success();
  }, shared, NOW + 1000);
  await second.settled();
  await second.ack(event(3, { status: "succeeded", lastStage: "completed" }));
  await second.settled();
  assert.equal(sent.at(-1).attempt_id, id(3), "isolated count backoff must not hold a terminal report");
  assert.deepEqual(counts(), [1]);
  assert.equal((await submit(second, 1)).ok, true, "an older total cannot lower the buffered count");
  assert.equal(shared.local[OUTBOX][0].payload.follow_up_count, 2);
  assert.equal(shared.local[OUTBOX][0].countRetryAt, NOW + 90000);
  second.clock.now = NOW + 90000;
  second.listeners.alarm({ name: "retry-transfer-counts" });
  await second.settled();
  assert.deepEqual(counts(), [1, 2]);
  const retry = shared.local[OUTBOX][0];
  assert.equal(retry.countRetryFailures, 2);
  assert.equal(retry.countRetryAt, NOW + 150000, "second transient failure waits 60 seconds");
  assert.equal(shared.local[DIAGNOSTICS].retry, undefined, "no global retry throttle");
  const third = worker(async (_, options) => { sent.push(JSON.parse(options.body)); return success(); },
    shared, retry.countRetryAt - 1);
  await third.settled();
  assert.deepEqual(counts(), [1, 2]);
  third.clock.now = retry.countRetryAt;
  third.listeners.alarm({ name: "retry-transfer-counts" });
  await third.settled();
  assert.deepEqual(counts(), [1, 2, 2]);
  assert.deepEqual(shared.local[OUTBOX], []);
});

test("count retry retains backoff when compacting newer revisions, caps progression, and keeps configurations at least five minutes", async () => {
  const count = n => ({ attempt_id: id(1), install_id: id(999), destination_platform: "claude", follow_up_count: n });
  const shared = profile({ [INSTALL]: id(999), [OUTBOX]: [
    { deliveryId: id(31), payload: count(1), queuedAt: NOW, countRetryAt: NOW + 12000, countRetryFailures: 12 },
    { deliveryId: id(32), payload: count(2), queuedAt: NOW + 1000 }
  ] });
  const sent = [];
  const first = worker(async (_, options) => { sent.push(JSON.parse(options.body)); return rejection(503, "telemetry_upstream_unavailable"); }, shared);
  await first.settled();
  assert.deepEqual(sent, []);
  assert.equal(shared.local[OUTBOX][0].payload.follow_up_count, 2);
  assert.equal(shared.local[OUTBOX][0].countRetryAt, NOW + 12000);
  assert.equal(shared.local[OUTBOX][0].countRetryFailures, 12);
  first.clock.now = NOW + 12000;
  first.listeners.alarm({ name: "retry-transfer-counts" });
  await first.settled();
  assert.equal(shared.local[OUTBOX][0].countRetryFailures, 12);
  assert.equal(shared.local[OUTBOX][0].countRetryAt, NOW + 12000 + 3600000);
  for (const retryAfter of [null, "420"]) {
    const bg = worker(async () => rejection(403, "client_not_allowed", retryAfter), profile({ [INSTALL]: id(999) }));
    await bg.settled();
    bg.evaluate("Math.random = () => 0");
    await bg.evaluate("appendTelemetryOutbox(" + JSON.stringify(count(2)) + ")");
    bg.listeners.alarm({ name: "flush-transfer-counts" });
    await bg.settled();
    assert.equal(bg.shared.local[OUTBOX][0].countRetryAt, NOW + (retryAfter ? 420000 : 300000));
    const diagnostic = bg.shared.local[DIAGNOSTICS].recent.at(-1);
    assert.equal(diagnostic.retryKind, "configuration");
    assert.equal(diagnostic.failureKind, "http");
    assert.equal(diagnostic.httpStatus, 403);
  }
});

clockTest("a count timeout records only a fixed local failure category and uses transient retry timing", async () => {
  const count = { attempt_id: id(1), install_id: id(999), destination_platform: "claude", follow_up_count: 2 };
  const shared = profile({ [INSTALL]: id(999), [OUTBOX]: [{ deliveryId: id(31), payload: count, queuedAt: Date.now() }] });
  const bg = worker(async (_, options) => new Promise((_, reject) => {
    options.signal.addEventListener("abort", () => reject(new Error("PRIVATE_TIMEOUT_DETAILS")), { once: true });
  }), shared, () => Date.now());
  await bg.settled();
  const diagnostic = shared.local[DIAGNOSTICS].recent.at(-1), entry = shared.local[OUTBOX][0];
  assert.equal(diagnostic.reason, "count_retry");
  assert.equal(diagnostic.failureKind, "timeout");
  assert.equal(diagnostic.retryKind, "transient");
  assert.equal(diagnostic.followUpCount, 2);
  assert.equal(diagnostic.httpStatus, undefined);
  assert.equal(entry.countRetryFailures, 1);
  assert.equal(entry.countRetryAt - Date.parse(diagnostic.at), 30000);
  assert.doesNotMatch(JSON.stringify(shared.local[DIAGNOSTICS]), /PRIVATE_TIMEOUT_DETAILS/);
});


test("missing feedback acknowledgement survives restart; a bounded lookup makes the original attempt ready", async () => {
  const key = "context-generator-summary-feedback-v1", shared = profile({ [INSTALL]: id(999) });
  const sent = [], consent = { granted: true };
  const send = async (_, options) => {
    const body = JSON.parse(options.body);
    sent.push(body);
    return body.kind === "summary_feedback_check" ? { ...success(), headers: { get: name => name === "x-summary-feedback" ? "1" : null } } : success();
  };
  const first = worker(send, shared, NOW, "1.4.6", consent);
  await first.settled();
  const complete = n => event(n, { status: "succeeded", lastStage: "completed" });
  await first.ack(complete(1));
  await first.settled();
  assert.equal(shared.local[key].attempt, id(1));
  assert.equal(shared.local[key].ready, undefined);
  assert.equal(shared.local[key].retries, 0);
  assert.deepEqual(shared.local[OUTBOX], []);
  const due = shared.local[key].retryAt;
  await first.ack(complete(2));
  await first.settled();
  const before = worker(send, shared, due - 1, "1.4.6", consent);
  await before.evaluate("retryFeedbackEligibility()");
  assert.equal(sent.filter(item => item.kind).length, 0);
  const restarted = worker(send, shared, due, "1.4.6", consent);
  await restarted.evaluate("retryFeedbackEligibility()");
  await restarted.settled();
  assert.deepEqual(sent.filter(item => item.kind), [{ kind: "summary_feedback_check", attempt_id: id(1), install_id: id(999) }]);
  assert.deepEqual(shared.local[key], { attempt: id(1), scope: "production", ready: true });
  const result = await new Promise(resolve => restarted.listeners.message({ type: "CLAIM_SUMMARY_FEEDBACK", transferId: id(1), tenth: true },
    { id: "fixture-extension", frameId: 0, tab: { id: 7, url: "https://chatgpt.com/c/example" } }, resolve));
  assert.equal(result.ok, true);
  await restarted.evaluate("retryFeedbackEligibility()");
  assert.equal(sent.filter(item => item.kind).length, 1);
});

test("explicit rejection, unresolved retry limit and consent withdrawal remain one-time and fail closed", async () => {
  const key = "context-generator-summary-feedback-v1";
  for (const mode of ["denied", "never", "withdrawal"]) {
    const shared = profile({ [INSTALL]: id(999) }), consent = { granted: true }, checks = [];
    const send = async (_, options) => {
      const body = JSON.parse(options.body);
      if (body.kind) checks.push(body);
      if (mode === "denied") return { ...success(), headers: { get: name => name === "x-summary-feedback" ? "0" : null } };
      return success();
    };
    const first = worker(send, shared, NOW, "1.4.6", consent);
    await first.settled();
    await first.ack(event(1, { status: "succeeded", lastStage: "completed" }));
    await first.settled();
    if (mode === "denied") { assert.equal(shared.local[key], "done"); continue; }
    if (mode === "withdrawal") consent.granted = false;
    const restarted = worker(send, shared, shared.local[key].retryAt, "1.4.6", consent);
    await restarted.evaluate("retryFeedbackEligibility()");
    await restarted.settled();
    if (mode === "withdrawal") { assert.deepEqual(checks, []); assert.equal(shared.local[key], "done"); continue; }
    while (shared.local[key].retries < 3) {
      restarted.clock.now = shared.local[key].retryAt;
      await restarted.evaluate("retryFeedbackEligibility()");
    }
    restarted.clock.now += 86400000;
    await restarted.evaluate("retryFeedbackEligibility()");
    assert.equal(checks.length, 3);
    assert.equal(shared.local[key].ready, undefined);
    assert.equal(shared.local[key].claimed, undefined);
  }
});
