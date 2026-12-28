const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const test = require("node:test");
const { webcrypto } = require("node:crypto");
const { prepareFeedbackTestExtension } = require("../scripts/prepare-feedback-test-extension");

const ROOT = path.resolve(__dirname, "..");
const INSTALL = "context-generator-install-id-v1";
const FEEDBACK = "context-generator-summary-feedback-v1";
const OUTBOX = "context-generator-telemetry-outbox-v1";
const ACTIVE = "context-generator-active-transfers-v1";
const OLD = "11111111-1111-4111-8111-111111111111";
const FRESH = "22222222-2222-4222-8222-222222222222";
const PAGE = "chrome-extension://test-id/feedback-test.html";
const SENDER = { id: "test-id", url: PAGE };
const PREVIEW = { type: "DEV_FEEDBACK_TEST_PREVIEW" };
const RESET = { type: "DEV_FEEDBACK_TEST_RESET" };

function build(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cap-feedback-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.cpSync(path.join(ROOT, "extension"), path.join(root, "extension"), { recursive: true,
    filter: file => !file.toLowerCase().endsWith(".zip") && path.basename(file) !== "local-preview-auth.js" });
  const original = fs.readFileSync(path.join(root, "extension", "manifest.json"), "utf8");
  const background = fs.readFileSync(path.join(root, "extension", "background.js"), "utf8");
  const output = prepareFeedbackTestExtension(root);
  return { root, output, original, background, manifest: JSON.parse(fs.readFileSync(path.join(output, "manifest.json"), "utf8")) };
}

test("feedback test build is generated separately, repeatable and never changes release source", t => {
  const { root, output, original, background, manifest } = build(t);
  const release = JSON.parse(original);
  assert.equal(output, path.join(root, "dist", "feedback-test"));
  assert.equal(manifest.name, "CapContext Feedback Test (unpacked)");
  assert.equal(manifest.background.service_worker, "feedback-test-worker.js");
  assert.equal(manifest.options_ui.page, "feedback-test.html");
  assert.equal(manifest.incognito, "not_allowed");
  assert.deepEqual(manifest.permissions, release.permissions);
  assert.equal(manifest.key, undefined);
  for (const asset of ["feedback-test-worker.js", "feedback-test.html", "feedback-test.js"]) {
    assert.ok(fs.existsSync(path.join(output, asset)));
    assert.equal(fs.existsSync(path.join(root, "extension", asset)), false);
  }
  assert.equal(fs.readFileSync(path.join(root, "extension", "manifest.json"), "utf8"), original);
  assert.equal(fs.readFileSync(path.join(root, "extension", "background.js"), "utf8"), background);
  assert.equal(fs.readFileSync(path.join(output, "background.js"), "utf8"), background);
  assert.deepEqual(manifest.content_scripts, release.content_scripts);
  assert.equal(fs.readFileSync(path.join(output, "platform-content.js"), "utf8"),
    fs.readFileSync(path.join(root, "extension", "platform-content.js"), "utf8"));
  assert.equal(prepareFeedbackTestExtension(root), output);
  fs.unlinkSync(path.join(output, ".capcontext-feedback-test-build"));
  assert.throws(() => prepareFeedbackTestExtension(root), /Refusing to replace/);
});

async function loadWorker(t, { installType = "development", alterManifest = m => m } = {}) {
  const { output, manifest } = build(t);
  const local = { [INSTALL]: OLD, [FEEDBACK]: "done", [OUTBOX]: [], "unrelated-preference": { enabled: true } };
  const session = {};
  const messages = [], writes = [], requests = [], clearedAlarms = [];
  const environment = { tabs: [], installType, manifest: alterManifest(manifest) };
  const event = { addListener() {} };
  const get = (values, key) => structuredClone(Array.isArray(key)
    ? Object.fromEntries(key.filter(k => Object.hasOwn(values, k)).map(k => [k, values[k]]))
    : typeof key === "string" ? { [key]: values[key] } : values);
  const storage = values => ({
    get: async key => get(values, key),
    set: async update => { writes.push(structuredClone(update)); Object.assign(values, structuredClone(update)); }
  });
  let sequence = 0;
  const remote = require("../extension/remote-controls");
  const ctx = vm.createContext({
    TextEncoder, TextDecoder, AbortController, URL, Date, Math, setTimeout, clearTimeout,
    crypto: { subtle: webcrypto.subtle, randomUUID: () => sequence++ === 0 ? FRESH : webcrypto.randomUUID() },
    console: { debug() {}, warn() {}, log() {}, error() {} },
    CapRemoteControls: { ...remote, create: () => ({ refresh: async () => remote.defaults(), current: () => remote.defaults(), ready: Promise.resolve() }) },
    performance: { now: () => Date.now() },
    fetch: async (url, options) => { requests.push({ url, headers: options?.headers, body: JSON.parse(options.body) });
      return { status: 204, headers: { get: key => key === "x-summary-feedback" ? "1" : null } }; },
    chrome: {
      management: { getSelf: async () => ({ id: "test-id", installType: environment.installType }) },
      runtime: { id: "test-id", getURL: file => "chrome-extension://test-id/" + file,
        getManifest: () => environment.manifest, setUninstallURL: async () => {},
        onInstalled: event, onStartup: event, onMessage: { addListener: listener => messages.push(listener) } },
      action: { onClicked: event, setBadgeBackgroundColor: async () => {}, setBadgeText: async () => {} },
      alarms: { onAlarm: event, get: async () => null, create: async () => {}, clear: async name => { clearedAlarms.push(name); return true; } },
      storage: { local: storage(local), session: storage(session), onChanged: event },
      tabs: { onRemoved: event, onUpdated: event, query: async () => structuredClone(environment.tabs), sendMessage: async () => ({}) },
      windows: { update: async () => ({}) },
      scripting: { executeScript: async () => {} }
    }
  });
  ctx.importScripts = (...names) => {
    for (const name of names) new vm.Script(fs.readFileSync(path.join(output, name), "utf8"), { filename: name }).runInContext(ctx);
  };
  // The real generated worker imports the production classic worker and accesses
  // its lexical bindings exactly as it will under Chromium importScripts.
  new vm.Script(fs.readFileSync(path.join(output, manifest.background.service_worker), "utf8")).runInContext(ctx);
  const evaluate = expression => new vm.Script(expression).runInContext(ctx);
  async function settled() {
    for (let i = 0; i < 20; i++) {
      const promises = evaluate("[telemetryWorkChain, telemetryDeliveryChain, feedbackRetryRunning]");
      await Promise.all(promises);
      const current = evaluate("[telemetryWorkChain, telemetryDeliveryChain, feedbackRetryRunning]");
      if (promises[0] === current[0] && promises[1] === current[1] && promises[2] === current[2]) return;
    }
    throw new Error("worker failed to settle");
  }
  await settled();
  assert.equal(await evaluate("getOrCreateTelemetryInstallId()"), OLD);
  writes.length = 0;
  requests.length = 0;
  return { environment, local, session, writes, requests, clearedAlarms, evaluate, settled,
    request(message, sender = SENDER) {
      return new Promise(resolve => { for (const callback of messages) callback(message, sender, value => resolve(structuredClone(value))); });
    }
  };
}

test("real generated worker previews read-only and rotates only its test identity, then follows normal backend eligibility", async t => {
  const w = await loadWorker(t);
  w.session[ACTIVE] = { old: { event: { status: "succeeded" } } };
  const before = structuredClone(w.local), savedSession = structuredClone(w.session);
  assert.deepEqual(await w.request(PREVIEW), { allowed: true, ready: true });
  assert.deepEqual(w.local, before);
  assert.deepEqual(w.writes, []);
  assert.deepEqual(await w.request(RESET), { allowed: true, ready: true, reset: true });
  assert.deepEqual(w.writes, [{ [INSTALL]: FRESH, [FEEDBACK]: null }]);
  assert.deepEqual(w.local, { ...before, [INSTALL]: FRESH, [FEEDBACK]: null });
  assert.deepEqual(w.session, savedSession);
  assert.equal(await w.evaluate("getOrCreateTelemetryInstallId()"), FRESH);
  assert.deepEqual(w.requests, []);
  // The next genuine terminal report still asks the normal backend to decide.
  const attempt = "33333333-3333-4333-8333-333333333333";
  assert.equal((await w.request({ type: "RECORD_TRANSFER_TELEMETRY", event: {
    attemptId: attempt, attemptedAt: new Date().toISOString(), sourcePlatform: "deepseek",
    destinationPlatform: "deepseek", characterCount: 15, status: "succeeded", lastStage: "completed",
    failureReason: null, reportedModel: "local-direct"
  } }, { id: "test-id", tab: { id: 42 } })).ok, true);
  await w.settled();
  const report = w.requests.find(r => r.body?.attempt_id === attempt);
  assert.equal(report.body.install_id, FRESH);
  assert.equal(report.headers["X-Check-Feedback"], "1");
  assert.equal(w.local[FEEDBACK].ready, true);
  assert.equal(w.local[FEEDBACK].attempt, attempt);
});

test("dev reset refuses packaged builds, other origins, open chats, pending reports and revoked consent", async t => {
  const w = await loadWorker(t);
  const before = structuredClone(w.local);
  const denied = async (message, sender, reason) => {
    assert.equal((await w.request(message, sender)).reason, reason);
    assert.equal(w.local[INSTALL], OLD);
    assert.equal(w.local[FEEDBACK], "done");
  };
  await denied(RESET, { id: "test-id", url: "https://chatgpt.com/c/test" }, "not_test_build");
  await denied(RESET, { id: "different-extension", url: PAGE }, "not_test_build");
  await denied({ ...RESET, unexpected: true }, SENDER, "not_test_build");
  w.environment.installType = "normal";
  await denied(RESET, SENDER, "not_test_build");
  w.environment.installType = "development";
  const name = w.environment.manifest.name;
  w.environment.manifest.name = "cap context";
  await denied(RESET, SENDER, "not_test_build");
  w.environment.manifest.name = name;
  w.environment.tabs = [{ pendingUrl: "https://claude.ai/new" }];
  await denied(RESET, SENDER, "close_ai_tabs");
  w.environment.tabs = [];
  w.evaluate("telemetryDeliveryRunning = true");
  await denied(RESET, SENDER, "pending_transfer");
  w.evaluate("telemetryDeliveryRunning = false");
  const queue = [{ deliveryScope: "different-preview", payload: { follow_up_count: 3 } }];
  w.local[OUTBOX] = structuredClone(queue);
  await denied(RESET, SENDER, "pending_outbox");
  assert.deepEqual(w.local[OUTBOX], queue, "never discard another identity's queue");
  w.local[OUTBOX] = "unexpected";
  await denied(RESET, SENDER, "pending_outbox");
  w.local[OUTBOX] = [];
  w.session[ACTIVE] = { unsafe: { event: { status: "succeeded" }, outboxPending: true } };
  await denied(RESET, SENDER, "pending_transfer");
  delete w.session[ACTIVE];
  w.local[ACTIVE] = { unsafe: { event: { status: "started" } } };
  await denied(RESET, SENDER, "pending_transfer");
  delete w.local[ACTIVE];
  w.evaluate("hasTelemetryConsent = async () => false");
  await denied(RESET, SENDER, "consent_disabled");
  assert.deepEqual(w.local, before);
  assert.deepEqual(w.writes, []);
  assert.deepEqual(w.requests, []);
});

// #662 persists a separate retry candidate when approval headers are missing.
test("reset waits for pending approval and fences old retries after rotating identity", async t => {
  const w = await loadWorker(t);
  const attempt = "44444444-4444-4444-8444-444444444444";
  const pending = { attempt, scope: "production", since: Date.now(), retryInstall: OLD, retries: 0, retryAt: Date.now() + 60000 };
  w.local[FEEDBACK] = structuredClone(pending);
  assert.equal((await w.request(RESET)).reason, "pending_feedback");
  assert.deepEqual(w.local[FEEDBACK], pending);
  assert.equal(w.local[INSTALL], OLD);
  assert.deepEqual(w.writes, []);
  assert.deepEqual(w.requests, []);
  // Let the approved production retry path finish using the old identity.
  w.local[FEEDBACK].retryAt = Date.now() - 1;
  await w.evaluate("retryFeedbackEligibility()");
  await w.settled();
  assert.deepEqual(w.requests.map(r => r.body), [{ kind: "summary_feedback_check", attempt_id: attempt, install_id: OLD }]);
  assert.equal(w.local[FEEDBACK].ready, true);
  w.writes.length = 0;
  // An in-flight check is refused even if storage is otherwise safe.
  w.evaluate("feedbackRetryRunning = Promise.resolve()");
  assert.equal((await w.request(RESET)).reason, "pending_feedback");
  w.evaluate("feedbackRetryRunning = null");
  assert.deepEqual(await w.request(RESET), { allowed: true, ready: true, reset: true });
  assert.deepEqual(w.writes, [{ [INSTALL]: FRESH, [FEEDBACK]: null }]);
  assert.ok(w.clearedAlarms.includes("retry-summary-feedback-eligibility"));
  await w.evaluate("retryFeedbackEligibility()");
  await w.settled();
  assert.equal(w.requests.length, 1, "an obsolete alarm cannot carry the old attempt into the new installation");
  assert.equal(w.local[INSTALL], FRESH);
  assert.equal(w.local[FEEDBACK], null);
});
