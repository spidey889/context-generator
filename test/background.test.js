const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { clockTest } = require("./helpers/clock");
const { loadBackgroundForTransferTest } = require("./helpers/background-transfer");

const source = fs.readFileSync(path.join(__dirname, "..", "extension", "user-notices.js"), "utf8") + "\n"
  + fs.readFileSync(path.join(__dirname, "..", "extension", "summary-request-limits.js"), "utf8") + "\n"
  + fs.readFileSync(path.join(__dirname, "..", "extension", "transfer-diagnostics.js"), "utf8") + "\n"
  + fs.readFileSync(path.join(__dirname, "..", "extension", "background.js"), "utf8");
const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "extension", "manifest.json"), "utf8"));
const compiledBackground = new vm.Script(source, { filename: "extension/background.js" });

function loadBackgroundForSummaryTest(fetchImpl, { tabs = [], injections = [], injectionError = false, bootstrapHooks = null, cssCalls = [], cssError = false, onMessage = () => {}, clock = Date, progressMessages = [], importScripts, consent = null, compression = globalThis.CompressionStream, largeTransfer = null } = {}) {
  let messageListener = null;
  let tabRemovedListener;
  const closedTabs = new Set();
  const event = { addListener: () => {} };
  const sandbox = {
    AbortController,
    TextDecoder,
    TextEncoder, Blob, Response, CompressionStream: compression,
    Date: clock,
    ...(importScripts ? { importScripts, CapLargeTransfer: {}, CapRemoteControls: { create: () => null, disabled: () => false } } : {}),
    ...(largeTransfer ? { CapLargeTransfer: largeTransfer } : {}),
    URL,
    clearTimeout,
    console: { debug() {}, error() {}, log() {}, warn() {} },
    fetch: fetchImpl,
    performance: { now: () => clock.now() },
    setTimeout,
    chrome: {
      ...(consent ? { permissions: { getAll: async () => ({ data_collection: consent.granted ? ["technicalAndInteraction"] : [] }) } } : {}),
      action: {
        onClicked: event,
        setBadgeBackgroundColor: async () => {},
        setBadgeText: async () => {}
      },
      alarms: {
        clear: async () => true,
        create: () => {},
        onAlarm: event
      },
      runtime: {
        id: "cap-context-test",
        ...(consent ? { getManifest: () => ({ browser_specific_settings: { gecko: {
          data_collection_permissions: { optional: ["technicalAndInteraction"] }
        } } }) } : {}),
        onInstalled: bootstrapHooks ? { addListener: fn => { bootstrapHooks.install = fn; } } : event,
        onStartup: bootstrapHooks ? { addListener: fn => { bootstrapHooks.startup = fn; } } : event,
        onMessage: {
          addListener(listener) {
            messageListener = listener;
            onMessage(listener);
          }
        }
      },
      scripting: {
        executeScript: async args => {
          injections.push(args);
          if (bootstrapHooks?.execute) await bootstrapHooks.execute(args);
          if (injectionError) throw new Error("not available");
        },
        insertCSS: async args => { cssCalls.push({ operation: "apply", ...args }); if (cssError) throw new Error("not available"); },
        removeCSS: async args => { cssCalls.push({ operation: "remove", ...args }); if (cssError) throw new Error("not available"); }
      },
      storage: {
        session: bootstrapHooks?.session,
        local: {
          get: async () => ({}),
          set: async () => {}
        },
        onChanged: event
      },
      tabs: {
        get: async id => {
          const tab = tabs.find(tab => tab.id === id);
          if (!tab || closedTabs.has(id)) throw new Error(`No tab with id: ${id}`);
          return tab;
        },
        onRemoved: { addListener: listener => { tabRemovedListener = listener; } },
        ...(bootstrapHooks ? { onUpdated: { addListener: fn => { bootstrapHooks.updated = fn; } } } : {}),
        create: async () => ({}),
        query: async () => bootstrapHooks?.query ? bootstrapHooks.query() : tabs,
        sendMessage: async (tabId, message) => {
          if (message.type === "SUMMARY_NEAR_END") progressMessages.push({ tabId, message });
          return {};
        },
        update: async () => ({})
      },
      windows: { update: async () => ({}) }
    }
  };

  vm.createContext(sandbox);
  compiledBackground.runInContext(sandbox);
  assert.ok(messageListener, "background summary listener was registered");

  const sendSummary = async function (conversation, deadlineAt = null, sourceTabId = null, structured = {}) {
    return new Promise((resolve, reject) => {
      const keepsChannelOpen = messageListener(
        { type: "SUMMARIZE_WITH_BACKEND", conversation, ...structured, transferId: structured.transferId ?? (sourceTabId === null ? "cache-test" : `summary-${sourceTabId}`), deadlineAt },
        { tab: sourceTabId === null ? null : { id: sourceTabId } },
        resolve
      );
      if (keepsChannelOpen !== true) reject(new Error("summary listener did not keep the response channel open"));
    });
  };
  sendSummary.closeTab = id => { closedTabs.add(id); return tabRemovedListener(id); };
  sendSummary.cancel = (id, sender = {}) => new Promise(resolve => messageListener(
    { type: "CANCEL_TRANSFER", transferId: `summary-${id}` },
    { id: "cap-context-test", frameId: 0, tab: { id }, ...sender }, resolve));
  sendSummary.backendError = response => sandbox.createSummaryBackendError(response);
  sendSummary.stubLargeSummary = fn => { sandbox.summarizeLargeWithBackend = fn; };
  sendSummary.seedTelemetry = value => { sandbox.getPreparedSummaryTelemetry = () => value; };
  return sendSummary;
}

test("remote notice requests accept only supported top-frame content scripts", async () => {
  const sender = { id: "cap-context-test", frameId: 0, tab: { id: 1, url: "https://chatgpt.com/" } };
  const worker = loadBackgroundForTransferTest({ noticeStorage: {} });
  for (const invalid of [{ ...sender, frameId: 1 }, { ...sender, id: "other-extension" },
    { ...sender, tab: { id: 1, url: "https://example.com/" } }]) {
    assert.equal(worker.message({ type: "CHECK_USER_NOTICES" }, invalid).ok, false);
    assert.equal(worker.message({ type: "DISMISS_USER_NOTICE", noticeId: "a".repeat(64) }, invalid).ok, false);
  }
  const reply = await worker.request({ type: "CHECK_USER_NOTICES" }, sender);
  assert.equal(reply.ok, true);
  assert.equal(reply.shown, false);
  assert.equal((await worker.request({ type: "DISMISS_USER_NOTICE", noticeId: "a".repeat(64) }, sender)).logged, false);
});

test("production worker never imports the absent local preview dependency", () => {
  const imports = [];
  loadBackgroundForSummaryTest(() => { throw new Error("unexpected fetch"); }, {
    importScripts(file) { imports.push(file); throw new Error("file missing"); }
  });
  assert.deepEqual(imports, [], "Chromium must not discover a nonexistent preview dependency at installation.");
});

test("Firefox: summaries still work after declining diagnostics and omit even a prepared identity", async () => {
  const requests = [];
  const consent = { granted: true };
  const send = loadBackgroundForSummaryTest(async (_url, options) => {
    requests.push(JSON.parse(options.body));
    return { ok: true, json: async () => ({ summary: "Complete summary without analytics." }) };
  }, { consent });
  send.seedTelemetry({ install_id: "private-install", attempt_id: "private-attempt" });
  consent.granted = false;
  const result = await send("Conversation for the Firefox consent fixture.");
  assert.equal(result.ok, true);
  assert.equal(result.summary, "Complete summary without analytics.");
  assert.equal(requests.length, 1);
  assert.equal(Object.hasOwn(requests[0], "telemetry"), false);
  assert.doesNotMatch(JSON.stringify(requests), /private-install|private-attempt/);
});


test("only the settled destination keeps its backup when the source tab closes or reloads", async () => {
  for (const action of ["closeTab", "reloadTab"]) {
    for (const verified of [true, false]) {
      const sourceTab = { id: 5, url: "https://chatgpt.com/c/source", windowId: 1 };
      const worker = loadBackgroundForTransferTest({
        sourceTab, preparedTab: { id: 41, url: "https://chat.deepseek.com/" },
        sendMessageImpl: (_tabId, message) => message.type === "PASTE_CONTEXT" && !verified ? undefined : { ok: true }
      });
      const result = await worker.sendTransfer("deepseek", 41, true, null, sourceTab);
      assert.equal(result.code, verified ? undefined : "paste_unconfirmed");
      await worker[action](sourceTab.id);
      const cancellations = worker.operations.sent.filter(({ message }) => message.type === "CANCEL_TRANSFER");
      assert.deepEqual(cancellations.map(({ tabId, message }) => [tabId, message.preservePasteBackup]), [[5, undefined], [41, true]]);
      assert.deepEqual(worker.operations.removed, []);
    }
  }
});

test("a settled backup survives when source lookup notices closure before the tab event", async () => {
  const sourceTab = { id: 9, url: "https://grok.com/c/source", windowId: 1 };
  const preparedTab = { id: 41, url: "https://chat.deepseek.com/", windowId: 1 };
  const harness = loadBackgroundForTransferTest({ sourceTab, preparedTab });
  assert.equal((await harness.sendTransfer("deepseek", 41, true, null, sourceTab)).ok, true);

  harness.closeTab(sourceTab.id, false);
  const activation = await harness.activateDestination("deepseek", preparedTab.id, null, sourceTab);

  assert.equal(activation.ok, false, "source loss must still stop deferred activation");
  const cancelled = harness.operations.sent.filter(({ message }) => message.type === "CANCEL_TRANSFER");
  assert.deepEqual(cancelled.map(({ tabId, message }) => [tabId, message.preservePasteBackup]),
    [[sourceTab.id, undefined], [preparedTab.id, true]]);
  assert.equal(harness.operations.updated.length, 0);
});

test("source closure while controls are pending cannot start preparation or direct delivery afterward", async () => {
  for (const stage of ["prepare", "delivery"]) {
    let release;
    const settings = new Promise(resolve => { release = resolve; });
    const sourceTab = { id: 5, url: "https://chatgpt.com/c/source", windowId: 1 };
    const remoteConfig = { version: 1, disabled: {} };
    const worker = loadBackgroundForTransferTest({ sourceTab, remoteConfig, remoteRefresh: () => settings });
    const pending = stage === "prepare" ? worker.prepare("claude", sourceTab)
      : worker.sendTransfer("claude", null, false, null, sourceTab);
    await worker.closeTab(5);
    release(remoteConfig);
    assert.equal((await pending).code, "user_cancelled", stage);
    assert.equal(worker.operations.created.length, 0);
    assert.equal(worker.operations.sent.filter(entry => entry.message?.type === "PASTE_CONTEXT").length, 0);
  }
});

test("fresh picker clicks use the browser's placement before another tab lookup", async () => {
  const source = { id: 9, windowId: 7, index: 3, active: true, status: "complete", url: "https://chatgpt.com/c/selected" };
  const sender = { id: "cap-context-test", frameId: 0, tab: source, url: "https://chatgpt.com/" };
  for (const mode of ["fresh", "stale", "frame", "loading", "changed", "switched", "paused"]) {
    const read = Promise.withResolvers();
    const worker = loadBackgroundForTransferTest({ sourceTab: source,
      remoteConfig: { version: 1, disabled: { transfers: mode === "paused" ? ["gemini"] : [] } },
      tabGetImpl: id => id === source.id ? read.promise : undefined });
    const tab = { ...source };
    if (mode === "loading") tab.status = "loading";
    if (mode === "changed") tab.pendingUrl = "https://chatgpt.com/c/other";
    const request = worker.request({ type: "PREPARE_DESTINATION", destination: "gemini", transferId: "picker-" + mode,
      pickerUrl: mode === "switched" ? "https://chatgpt.com/c/previous" : source.url,
      pickerClickedAt: Date.now() - (mode === "stale" ? 500 : 0) }, { ...sender, tab, frameId: mode === "frame" ? 1 : 0 });
    await new Promise(setImmediate);
    const { created, sent } = worker.operations;
    assert.equal(created.length, mode === "fresh" ? 1 : 0, mode);
    read.resolve({ ...source, windowId: 12 });
    const result = await request;
    if (["paused", "changed", "switched"].includes(mode)) {
      assert.equal(result.code, mode === "paused" ? "feature_disabled" : "user_cancelled");
      assert.equal(created.length, 0);
    } else {
      assert.equal(created.length, 1);
      const { active, windowId, index, openerTabId } = created[0].options;
      assert.deepEqual([active, windowId, index, openerTabId], [false, mode === "fresh" ? 7 : 12, 4, 9]);
    }
    assert.ok(!sent.some(({ message }) => message.type === "PASTE_CONTEXT"));
  }
});

test("a rejected picker create retries once with live placement, never racing a slow tab", async () => {
  for (const mode of ["slow", "moved", "changed", "rejected"]) {
    const source = { id: 9, windowId: 7, index: 3, active: true, status: "complete", url: "https://chatgpt.com/c/source" };
    const first = Promise.withResolvers();
    let attempts = 0;
    const worker = loadBackgroundForTransferTest({ sourceTab: source,
      tabGetImpl: id => id === source.id && attempts ? { ...source, windowId: 12,
        url: mode === "changed" ? "https://chatgpt.com/c/other" : source.url } : undefined,
      createTabImpl: async tab => {
        if (++attempts === 1) await first.promise;
        if (mode === "rejected") throw new Error("Browser busy");
        return tab;
      }
    });
    const request = worker.request({ type: "PREPARE_DESTINATION", destination: "claude",
      transferId: "create-" + mode, pickerClickedAt: Date.now(), pickerUrl: source.url },
    { id: "cap-context-test", frameId: 0, tab: source, url: source.url });
    await new Promise(setImmediate);
    assert.equal(attempts, 1);
    if (mode === "slow") first.resolve();
    else first.reject(new Error("Browser busy"));
    const result = await request;
    assert.equal(attempts, ["moved", "rejected"].includes(mode) ? 2 : 1);
    assert.equal(result.ok, ["moved", "slow"].includes(mode));
    const events = result.ok ? result.timing.preparation.events : result.diagnostics.events;
    assert.deepEqual(Array.from(events, item => item.event), [
      "admission", "destination_prepare", "destination_open",
      ...(mode === "slow" ? [] : ["failure", "destination_prepare"]),
      ...(attempts === 2 ? ["destination_open"] : []),
      result.ok ? "completed" : "failure"
    ]);
    assert.ok(events.every((item, index) => item.at_ms >= (events[index - 1]?.at_ms ?? 0)));
    if (result.ok) {
      assert.equal(result.timing.createAttempts, attempts);
      for (const key of ["clickToWorkerMs", "controlsMs", "placementMs", "createMs"]) assert.ok(result.timing[key] >= 0);
    }
    if (mode === "changed") assert.equal(result.code, "user_cancelled");
    if (attempts === 2) assert.equal(worker.operations.created[1].options.windowId, 12);
    assert.ok(worker.operations.created.every(({ options }) => options.active === false));
  }
});

test("remote transfer stops check both source and destination before opening a tab", async () => {
  const sourceTab = { id: 5, url: "https://chatgpt.com/c/source", windowId: 1 };
  for (const site of ["chatgpt", "claude", "*"]) {
    const worker = loadBackgroundForTransferTest({ sourceTab, remoteConfig: { version: 1, disabled: { transfers: [site] } } });
    const result = await worker.prepare("claude", sourceTab);
    assert.equal(result.code, "feature_disabled", site);
    assert.equal(worker.operations.created.length, 0);
    assert.equal(worker.operations.fetched.length, 0);
  }
});

test("automatic-paste stop after native activation prevents dispatch and fresh-tab recovery", async () => {
  const sourceTab = { id: 5, url: "https://chatgpt.com/c/source", windowId: 1 };
  const remoteConfig = { version: 1, disabled: {} };
  const worker = loadBackgroundForTransferTest({ sourceTab, remoteConfig,
    preparedTab: { id: 41, url: "https://claude.ai/new", windowId: 1 },
    tabUpdateImpl: async (_id, options) => { if (options.active) remoteConfig.disabled.automaticPaste = ["claude"]; } });
  const result = await worker.sendTransfer("claude", 41, false, null, sourceTab);
  assert.equal(result.code, "feature_disabled");
  assert.equal(worker.operations.sent.filter(entry => entry.message?.type === "PASTE_CONTEXT").length, 0);
  assert.equal(worker.operations.created.length, 0);
});

for (const paused of [false, true]) clockTest(`paste uses a validated ${paused ? "pause" : "allow"} while saving remote controls stalls`, async t => {
  const { create } = require("../extension/remote-controls");
  const sourceTab = { id: 5, url: "https://chatgpt.com/c/source", windowId: 1 };
  let startSave, finishSave, result;
  const saveStarted = new Promise(resolve => { startSave = resolve; });
  const save = new Promise(resolve => { finishSave = resolve; });
  const client = create({
    chrome: { storage: { local: { get: async () => ({}), set: () => { startSave(); return save; } } } },
    endpoint: () => "https://example.invalid/extension-controls.json",
    fetchImpl: async () => new Response(JSON.stringify({ version: 1, disabled: { automaticPaste: paused ? ["deepseek"] : [] } }),
      { headers: { "Content-Type": "application/json" } })
  });
  const worker = loadBackgroundForTransferTest({
    sourceTab, preparedTab: { id: 41, url: "https://chat.deepseek.com/", windowId: 1 }, remoteClient: client
  });
  const pending = worker.sendTransfer("deepseek", 41, true, Date.now() + 60000, sourceTab).then(reply => { result = reply; });
  const pastes = () => worker.operations.sent.filter(({ message }) => message.type === "PASTE_CONTEXT");
  await saveStarted;
  await new Promise(setImmediate);
  const earlyResult = result, earlyPastes = pastes().length;
  t.mock.timers.tick(61000);
  finishSave();
  await pending;
  assert.ok(earlyResult, `the decision must settle before disk; eventual result: ${result.code || "ok"}`);
  assert.equal(earlyResult.ok, !paused);
  assert.equal(earlyResult.code, paused ? "feature_disabled" : undefined);
  assert.equal(earlyPastes, paused ? 0 : 1);
  assert.equal(pastes().length, earlyPastes, "finishing storage after expiry must not send again");
  assert.equal(worker.operations.created.length, 0);
});

clockTest("a newer pause blocks a waiting destination even while the previous allow is still saving", async () => {
  const { create } = require("../extension/remote-controls");
  const sourceTab = { id: 5, url: "https://chatgpt.com/c/source", windowId: 1 };
  const destinationTab = { id: 41, url: "https://chat.deepseek.com/", windowId: 1 };
  let paused = false, diskWrites = 0, finishDisk, editorReady, dispatch, writes = 0;
  let controlsNow = Date.now();
  const disk = new Promise(resolve => { finishDisk = resolve; });
  const editorGate = new Promise(resolve => { editorReady = resolve; });
  const dispatched = new Promise(resolve => { dispatch = resolve; });
  const client = create({
    chrome: { storage: { local: { get: async () => ({}), set: () => { diskWrites++; return disk; } } } },
    now: () => controlsNow,
    endpoint: () => "https://example.invalid/extension-controls.json",
    fetchImpl: async () => new Response(JSON.stringify({ version: 1, disabled: { automaticPaste: paused ? ["deepseek"] : [] } }),
      { headers: { "Content-Type": "application/json" } })
  });
  const worker = loadBackgroundForTransferTest({ sourceTab, preparedTab: destinationTab, remoteClient: client,
    sendMessageImpl: async (_tabId, message) => {
      if (message.type !== "PASTE_CONTEXT") return { ok: true };
      dispatch();
      await editorGate;
      const permission = await worker.request({ type: "CHECK_TRANSFER_ACTIVE", transferId: message.transferId, sourceTabId: message.sourceTabId },
        { id: "cap-context-test", tab: destinationTab, frameId: 0 });
      if (permission.ok) writes++;
      return permission;
    }
  });
  const pending = worker.sendTransfer("deepseek", destinationTab.id, true, Date.now() + 60000, sourceTab);
  try {
    await dispatched;
    paused = true;
    controlsNow += 60000;
    await client.refresh();
    editorReady();
    assert.equal((await pending).code, "feature_disabled");
    assert.equal(writes, 0);
    assert.equal(diskWrites, 1, "the old allow remains in flight while the pause is already enforced");
    assert.equal(worker.operations.created.length, 0);
  } finally {
    editorReady();
    finishDisk();
  }
});

clockTest("local cache restored after a transfer deadline cannot start a late paste", async t => {
  const { create } = require("../extension/remote-controls");
  const sourceTab = { id: 5, url: "https://chatgpt.com/c/source", windowId: 1 };
  let respond;
  const client = create({
    chrome: { storage: { local: { get: () => new Promise(resolve => { respond = resolve; }), set: async () => {} } } },
    endpoint: () => "https://example.invalid/extension-controls.json",
    fetchImpl: async () => Response.json({ version: 1, disabled: {} })
  });
  const worker = loadBackgroundForTransferTest({ sourceTab, remoteClient: client,
    preparedTab: { id: 41, url: "https://chat.deepseek.com/", windowId: 1 } });
  const pending = worker.sendTransfer("deepseek", 41, true, Date.now() + 500, sourceTab);
  await new Promise(setImmediate);
  assert.equal(typeof respond, "function");
  t.mock.timers.tick(501);
  respond({});
  assert.equal((await pending).code, "transfer_timeout");
  assert.equal(worker.operations.sent.filter(({ message }) => message.type === "PASTE_CONTEXT").length, 0);
  assert.equal(worker.operations.created.length, 0);
});

test("remote controls requests reject unsupported tabs and other extensions", async () => {
  const remoteConfig = { version: 1, disabled: { transfers: ["*"] } };
  const worker = loadBackgroundForTransferTest({ remoteConfig });
  const sender = { id: "cap-context-test", frameId: 0, tab: { id: 1, url: "https://chatgpt.com/" } };
  assert.equal((await worker.request({ type: "GET_REMOTE_CONTROLS" }, sender)).config, remoteConfig);
  for (const invalid of [{ ...sender, frameId: 1 }, { ...sender, id: "other" },
    { ...sender, tab: { id: 1, url: "https://example.com/" } }])
    assert.equal(worker.message({ type: "GET_REMOTE_CONTROLS" }, invalid).ok, false);
});

test("uninstall feedback registers an anonymous public URL for new and existing installations", () => {
  const urls = [];
  const background = loadBackgroundForTransferTest({ setUninstallURL: async url => { urls.push(url); } });
  background.lifecycle.installed({ reason: "install" });
  background.lifecycle.installed({ reason: "update" });
  background.lifecycle.startup();
  assert.equal(urls.length, 4, "worker load, install, update and startup register the form");
  assert.ok(urls.every(url => url === urls[0]));
  const url = new URL(urls[0]);
  assert.equal(url.origin, "https://docs.google.com");
  assert.match(url.pathname, /^\/forms\/d\/e\/[^/]+\/viewform$/);
  assert.equal(url.search, "", "do not append installation, transfer or account data");
  assert.equal(url.hash, "");
  assert.equal(background.operations.created.length, 0, "registration does not open the form");
  assert.equal(background.operations.fetched.length, 0, "registration does not send feedback");
});

test("uninstall feedback registration failure leaves normal startup available", async () => {
  const background = loadBackgroundForTransferTest({ setUninstallURL: async () => { throw new Error("unavailable"); } });
  await new Promise(setImmediate);
  assert.equal(typeof background.clickToolbar, "function");
  assert.equal(background.operations.created.length, 0);
  assert.deepEqual(background.operations.errors, []);
});

test("summary worker rejects oversized JSON before fetch and admits a full Unicode million-character chat", async () => {
  let calls = 0;
  const send = loadBackgroundForSummaryTest(async (_url, request) => {
    calls++;
    const { conversation } = JSON.parse(request.body);
    assert.equal(conversation, "漢".repeat(1000000));
    return new Response(JSON.stringify({ summary: "The full conversation was summarized." }));
  });
  const rejected = await send("\u0001".repeat(1000000));
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, "request_too_large");
  assert.equal(calls, 0);
  assert.match(rejected.error, /4\.4 MB/);
  const accepted = await send("漢".repeat(1000000));
  assert.equal(accepted.ok, true);
  assert.equal(calls, 1);
});

test("a worker without gzip sends up to 3M once without trimming the newly eligible input or changing larger routing", async () => {
  const routes = [];
  let expected;
  const send = loadBackgroundForSummaryTest(async (_url, request) => {
    const payload = JSON.parse(request.body);
    assert.deepEqual(Object.keys(payload), ["conversation"]);
    assert.equal(payload.conversation === expected, true, "send the complete verified transcript");
    routes.push(["single", payload.conversation.length]);
    return Response.json({ summary: "Ordinary summary" });
  }, { compression: null });
  send.stubLargeSummary(async text => {
    assert.equal(text === expected, true, "the splitter also receives the complete original");
    routes.push(["parts", text.length]);
    return { summary: "Large summary" };
  });
  const exact3M = " \r\n" + "x".repeat(2999995) + "\r\n";
  for (const text of ["x".repeat(350000) + " ", "x".repeat(2000000), "x".repeat(2000001), exact3M, exact3M + "x", "漢".repeat(1500000), "\u0001".repeat(1100000)]) {
    expected = text;
    assert.equal((await send(text)).ok, true);
  }
  assert.deepEqual(routes, [["single", 350001], ["single", 2000000], ["single", 2000001], ["single", 3000000], ["parts", 3000001],
    ["parts", 1500000], ["parts", 1100000]]);
});

test("2-3M single requests split before fetch when the wrapped provider body exceeds the shared budget", async () => {
  const bodySizes = [], splitInputs = [];
  let expected;
  const send = loadBackgroundForSummaryTest(async (_url, request) => {
    assert.equal(JSON.parse(request.body).conversation === expected, true);
    bodySizes.push(Buffer.byteLength(request.body));
    return Response.json({ summary: "Ordinary summary" });
  });
  send.stubLargeSummary(async text => {
    assert.equal(text === expected, true);
    splitInputs.push(text.length);
    return { summary: "Multipart summary" };
  });
  // Exactly at the shared wrapped-body ceiling the worker still sends once.
  const fits = "x".repeat(2000000) + "é".repeat(891805);
  // One more two-byte character exceeds it. Raw bytes and the serialized
  // request still fit the transport gates, so only the wrapped-provider check
  // can avoid the guaranteed server 413.
  const over = "x".repeat(2000000) + "é".repeat(891806);
  // Escaped characters grow twice after wrapping while the raw transcript
  // stays small, so this must also split before fetch.
  const escapedOver = '"'.repeat(2000001);
  for (const [text, summary] of [
    [fits, "Ordinary summary"], [over, "Multipart summary"], [escapedOver, "Multipart summary"]
  ]) {
    expected = text;
    assert.equal((await send(text)).summary, summary);
  }
  assert.deepEqual(bodySizes, [Buffer.byteLength(JSON.stringify({ conversation: fits }))]);
  assert.ok(bodySizes[0] < 4400000);
  assert.deepEqual(splitInputs, [over.length, escapedOver.length]);
});

test("gzip starts only above the byte ceiling and preserves the #521 transcript end to end", async () => {
  const { readSummarizeRequest } = require("../api/request-security");
  const atLimit = "é".repeat(2000000);
  const incident = "界".repeat(959832) + "x".repeat(2614397 - 959832);
  assert.equal(Buffer.byteLength(incident), 4534061);
  const cases = [
    [atLimit, false], [atLimit + "x", true], [incident, true],
    [" \r\n" + "漢".repeat(1400000) + "😀e\u0301\ud800\0\r\n\t ", true],
    ["a".repeat(2400000) + "\u0001".repeat(400000), true]
  ];
  let calls = 0;
  const send = loadBackgroundForSummaryTest(async (_url, request) => {
    const [expected, compressed] = cases[calls++];
    assert.equal(request.headers["Content-Type"], compressed ? "application/octet-stream" : "application/json");
    const body = compressed ? Buffer.from(request.body) : request.body;
    assert.ok(Buffer.byteLength(body) <= 4400000);
    const result = await readSummarizeRequest({ headers: request.headers, body });
    assert.ok(result.ok && result.conversation === expected, "preserve all UTF-16 units across the actual wire format");
    return Response.json({ summary: "Complete summary" });
  });
  for (const [text] of cases) assert.equal((await send(text)).summary, "Complete summary");
  assert.equal(calls, cases.length);
});

test("compressed fallback keeps the original on size and network failures only", async () => {
  const input = " \r\n" + "漢".repeat(1500000) + "x".repeat(600000) + "\r\n ";
  for (const [response, split] of [
    [new Response(null, { status: 415 }), true],
    [Response.json({ code: "invalid_gzip" }, { status: 400 }), true],
    [streamedSummaryEvents({ type: "result", data: { ok: false, status: 413, code: "request_too_large" } }), true],
    [streamedSummaryEvents({ type: "delta", text: "partial" },
      { type: "result", data: { ok: false, status: 413, code: "request_too_large" } }), false],
    [Response.json({ code: "request_too_large" }, { status: 413 }), true],
    [Response.json({ code: "summary_failed", contextLengthExceeded: true }, { status: 413 }), true],
    [new Response(null, { status: 502 }), false],
    [new Response(null, { status: 429 }), false],
    [null, true]
  ]) {
    let calls = 0, parts = 0;
    const send = loadBackgroundForSummaryTest(async (_url, request) => {
      calls++;
      assert.equal(request.headers["Content-Type"], "application/octet-stream");
      if (!response) throw new TypeError("fetch failed");
      return response;
    });
    send.stubLargeSummary(async original => {
      assert.ok(original === input);
      parts++;
      return { summary: "Signed parts" };
    });
    assert.equal((await send(input)).ok, split);
    assert.deepEqual([calls, parts], [1, Number(split)]);
  }
});

test("gzip cannot bypass the 3M character cap or send after cancellation", async () => {
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const gate = new TransformStream({
    transform() { started(); }
  });
  let calls = 0;
  const send = loadBackgroundForSummaryTest(async () => { calls++; }, {
    tabs: [{ id: 61 }], compression: class { constructor() { return gate; } }
  });
  let parts = 0;
  send.stubLargeSummary(async original => {
    assert.equal(original.length, 3000001);
    parts++;
    return { summary: "Multipart" };
  });
  assert.equal((await send("界".repeat(3000001))).summary, "Multipart");
  const pending = send("界".repeat(1500000), null, 61);
  await ready;
  await send.cancel(61);
  assert.equal((await pending).ok, false);
  assert.deepEqual([calls, parts], [0, 1]);
});

function streamedSummaryEvents(...events) {
  return new Response(events.map(event => JSON.stringify(event) + "\n").join(""),
    { headers: { "content-type": "application/x-ndjson" } });
}

test("expanded ordinary summaries split once for typed body, legacy, and pre-output model capacity refusals", async () => {
  const text = " \r\n" + "x".repeat(2000000) + "\r\n";
  const deadline = Date.now() + 60000;
  const contextRefusal = { type: "result", data: { ok: false, status: 413, code: "summary_failed", contextLengthExceeded: true } };
  for (const response of [
    Response.json({ code: "conversation_too_large" }, { status: 413 }),
    Response.json({ code: "request_too_large" }, { status: 413 }),
    streamedSummaryEvents({ type: "delta", text: "\n " }, contextRefusal)
  ]) {
    let ordinary = 0, parts = 0;
    const send = loadBackgroundForSummaryTest(async (_url, request) => {
      ordinary++;
      assert.equal(JSON.parse(request.body).conversation === text, true);
      return response;
    });
    send.stubLargeSummary(async (conversation, transferId, deadlineAt) => {
      parts++;
      assert.equal(conversation === text, true, "retry split with the same untrimmed transcript");
      assert.equal(transferId, "cache-test");
      assert.equal(deadlineAt, deadline);
      return { summary: "Multipart recovery" };
    });
    assert.equal((await send(text, deadline)).summary, "Multipart recovery");
    assert.deepEqual([ordinary, parts], [1, 1]);
  }
});

test("large pre-answer network failures switch once to exact signed parts within the original deadline", async () => {
  const text = " \r\n" + "x".repeat(1500000) + " \r\n";
  const deadline = Date.now() + 350000;
  for (const fail of [
    () => { throw new TypeError("Failed to fetch"); },
    () => { throw new DOMException("Timed out", "TimeoutError"); },
    () => new Response(null, { status: 504 }),
    () => ({ ok: true, status: 200, json: async () => { throw new TypeError("network error"); } }),
    () => streamedSummaryEvents({ type: "result", data: { ok: false, status: 502, code: "summary_failed", retryAsParts: true } })
  ]) {
    let ordinary = 0, parts = 0;
    const send = loadBackgroundForSummaryTest(async (_url, request) => {
      assert.match(request.headers.Accept, /cap-network-parts=1/);
      ordinary++;
      return fail();
    });
    send.stubLargeSummary(async (original, _id, until) => {
      assert.ok(original === text);
      assert.equal(until, deadline);
      parts++;
      return { summary: "Recovered" };
    });
    assert.equal((await send(text, deadline)).summary, "Recovered");
    assert.deepEqual([ordinary, parts], [1, 1]);
  }
});

test("a compressed single-request network failure enters bounded multipart recovery without renewing its deadline", async () => {
  const large = require("../extension/large-transfer");
  const { gunzipSync } = require("node:zlib");
  const text = "界".repeat(959832) + "x".repeat(2614397 - 959832);
  const expected = large.split(text), deadline = Date.now() + 350000;
  let single = 0, split = 0, final = 0;
  const requests = new Map();
  const send = loadBackgroundForSummaryTest(async (url, request) => {
    if (url.endsWith("/summarize")) {
      single++;
      assert.equal(request.headers["Content-Type"], "application/octet-stream");
      assert.ok(JSON.parse(gunzipSync(Buffer.from(request.body)).toString("utf8")).conversation === text);
      throw new TypeError("synthetic network failure before an answer");
    }
    assert.equal(url, "https://context-generator-five.vercel.app/api/large-summary");
    const { conversation, large: meta, parts } = JSON.parse(request.body);
    assert.equal(meta.totalChars, text.length);
    if (meta.phase === "final") {
      final++;
      assert.deepEqual(parts.map(part => part.receipt), expected.map((_, i) => "proof-" + i));
      return Response.json({ summary: "Complete combined handoff" });
    }
    const index = meta.index, attempt = (requests.get(index) || 0) + 1;
    requests.set(index, attempt);
    assert.equal(meta.offset, expected[index].offset);
    assert.ok(conversation === expected[index].conversation);
    if (index < 2 && attempt <= 2) throw new TypeError("synthetic part transport failure");
    return Response.json({ summary: "Part " + index, receipt: "proof-" + index });
  }, { largeTransfer: { ...large, summarize(options) {
    split++;
    assert.equal(options.deadlineAt, deadline, "ordinary recovery must not renew the transfer deadline");
    return large.summarize(options);
  } } });
  const result = await send(text, deadline, null, { transferId: "4bad0000-0000-4000-8000-000000000001" });
  assert.equal(result.summary, "Complete combined handoff");
  assert.deepEqual([single, split, final], [1, 1, 1]);
  assert.deepEqual([...requests.entries()].sort((a, b) => a[0] - b[0]), [[0,3],[1,3],[2,1],[3,1],[4,1],[5,1]]);
});

test("a broken large stream falls back only before nonblank text, even across resets", async () => {
  for (const [frame, shouldSplit] of [
    [{ type: "delta", text: "   " }, true],
    [{ type: "delta", text: "partial" }, false],
    [{ type: "result", data: { summary: "complete but unread EOF" } }, false]
  ]) {
    let parts = 0, reads = 0;
    const send = loadBackgroundForSummaryTest(async () => ({
      status: 200, ok: true, headers: new Headers({ "content-type": "application/x-ndjson" }),
      body: { getReader: () => ({
        async read() {
          if (reads++) throw new TypeError("network error");
          return { done: false, value: new TextEncoder().encode(JSON.stringify(frame) + "\n" +
            (frame.type === "delta" ? '{"type":"reset"}\n' : "")) };
        }, cancel: async () => {}, releaseLock() {}
      }) }
    }));
    send.stubLargeSummary(async () => { parts++; return { summary: "Recovered" }; });
    assert.equal((await send("x".repeat(2000001))).ok, shouldSplit);
    assert.equal(parts, Number(shouldSplit));
  }
});

test("the large silent timeout leaves room for parts but never extends an exhausted transfer", async () => {
  for (const remaining of [360000, 200000]) {
    let now = Date.now(), parts = 0;
    class Clock extends Date { static now() { return now; } }
    const send = loadBackgroundForSummaryTest(async () => {
      now += 180001;
      throw new TypeError("fetch failed");
    }, { clock: Clock });
    send.stubLargeSummary(async () => { parts++; return { summary: "Recovered" }; });
    const result = await send("x".repeat(2000001), now + remaining);
    assert.equal(parts, remaining === 360000 ? 1 : 0);
    if (!parts) assert.equal(result.diagnostics.error_code, "summary_timeout");
  }
});

test("expanded ordinary failures never split on untyped errors, after output, or take a body-read retry", async () => {
  const text = "x".repeat(2000001);
  for (const [kind, respond] of [
    ["ordinary upstream error", () => Response.json({ code: "summary_failed" }, { status: 502 })],
    ["large-summary pause", () => Response.json({ code: "summary_unavailable" }, { status: 503 })],
    ["bare transport limit", () => new Response("Payload Too Large", { status: 413 })],
    ["mislabelled capacity", () => Response.json({ code: "conversation_too_large" }, { status: 400 })],
    ["authorization", () => Response.json({ code: "client_not_allowed" }, { status: 403 })],
    ["quota", () => Response.json({ code: "rate_limited" }, { status: 429 })],
    ["provider output followed by reset and refusal", () => streamedSummaryEvents(
      { type: "delta", text: "Partial provider output" }, { type: "reset" },
      { type: "result", data: { ok: false, status: 413, code: "summary_failed", contextLengthExceeded: true } }
    )],
    ["malformed body", () => new Response("broken json")],
    ["quota despite retry flag", () => Response.json({ code: "rate_limited", retryAsParts: true }, { status: 429 })]
  ]) {
    let ordinary = 0, parts = 0;
    const send = loadBackgroundForSummaryTest(async () => { ordinary++; return respond(); });
    send.stubLargeSummary(async () => { parts++; return { summary: "Unexpected retry" }; });
    assert.equal((await send(text)).ok, false, kind);
    assert.deepEqual([ordinary, parts], [1, 0], kind);
  }
});

test("expanded capacity fallback preserves owner cancellation and the original deadline", async () => {
  for (const interruption of ["cancelled", "expired"]) {
    let start, finish, parts = 0, fetches = 0, now = Date.now();
    const ready = new Promise(resolve => { start = resolve; });
    class Clock extends Date { static now() { return now; } }
    const send = loadBackgroundForSummaryTest(async () => {
      fetches++;
      return new Promise(resolve => { finish = resolve; start(); });
    }, { clock: Clock, tabs: [{ id: 9 }] });
    send.stubLargeSummary(async () => { parts++; return { summary: "Unexpected split" }; });
    const pending = send("x".repeat(2000001), now + 10000, 9);
    await ready;
    if (interruption === "cancelled") assert.equal((await send.cancel(9)).ok, true);
    else now += 10000;
    finish(Response.json({ code: "conversation_too_large" }, { status: 413 }));
    assert.equal((await pending).code, interruption === "cancelled" ? "user_cancelled" : "transfer_timeout");
    assert.deepEqual([fetches, parts], [1, 0]);
  }
});

test("toolbar orb menu hides across supported tabs until restored or the browser session ends", async () => {
  const items = new Map();
  const saved = {};
  let clickMenu;
  const menuRuntime = {};
  const sourceTab = { id: 31, url: "https://chatgpt.com/c/test", status: "complete" };
  const orbSession = {
    runtime: menuRuntime,
    menus: {
      onClicked: { addListener: listener => { clickMenu = listener; } },
      create(item, callback) { items.set(item.id, item); callback(); },
      update(id, changes, callback) {
        if (items.has(id)) Object.assign(items.get(id), changes);
        else menuRuntime.lastError = { message: "missing menu" };
        callback();
        delete menuRuntime.lastError;
      }
    },
    storage: { get: async () => saved, set: async change => Object.assign(saved, change) },
    tabs: [sourceTab, { id: 32, url: "https://claude.ai/chat/test" }, { id: 33, url: "https://example.com/" }]
  };
  const sender = { id: "cap-context-test", frameId: 0, tab: sourceTab };
  const read = worker => worker.request({ type: "GET_SESSION_ORB_VISIBILITY" }, sender);
  const changes = worker => worker.operations.sent.filter(entry => entry.message.type === "SESSION_ORB_VISIBILITY_CHANGED");
  let worker = loadBackgroundForTransferTest({ sourceTab, orbSession });
  worker.lifecycle.installed();
  await new Promise(setImmediate);
  const [item] = items.values();
  assert.equal(item.title, "Hide orb for this session");
  assert.deepEqual([...item.contexts], ["action"]);
  assert.equal((await read(worker)).hidden, false);

  await clickMenu({ menuItemId: item.id });
  assert.equal(item.title, "Show orb");
  assert.equal((await read(worker)).hidden, true);
  assert.deepEqual(changes(worker).map(({ tabId, message }) => [tabId, message.hidden]), [[31, true], [32, true]]);
  await worker.clickToolbar(sourceTab);
  assert.equal(worker.operations.sent.at(-1).message.type, "OPEN_DESTINATION_PICKER");

  worker = loadBackgroundForTransferTest({ sourceTab, orbSession });
  assert.equal((await read(worker)).hidden, true, "worker suspension keeps the preference");
  await clickMenu({ menuItemId: item.id });
  assert.equal(item.title, "Hide orb for this session");
  assert.deepEqual(changes(worker).map(({ tabId, message }) => [tabId, message.hidden]), [[31, false], [32, false]]);
  await clickMenu({ menuItemId: item.id });

  orbSession.storage = { get: async () => ({}) };
  worker = loadBackgroundForTransferTest({ sourceTab, orbSession });
  worker.lifecycle.startup();
  await new Promise(setImmediate);
  assert.equal(item.title, "Hide orb for this session");
  assert.equal((await read(worker)).hidden, false, "a fresh browser session shows the orb");
});

test("toolbar opens the picker on supported tabs without starting a transfer or RUN badge", async () => {
  for (const url of ["https://chatgpt.com/c/source", "https://claude.ai/chat/source", "https://gemini.google.com/app/source", "https://grok.com/c/source", "https://chat.deepseek.com/a/chat/s/source"]) {
    const { clickToolbar, operations } = loadBackgroundForTransferTest();
    await clickToolbar({ id: 7, url });
    assert.equal(operations.sent.length, 1, url);
    assert.equal(operations.sent[0].tabId, 7);
    assert.deepEqual(JSON.parse(JSON.stringify(operations.sent[0].message)), { type: "OPEN_DESTINATION_PICKER" });
    assert.equal(operations.created.length + operations.fetched.length, 0);
    assert.deepEqual(operations.badges, [""], "opening the picker only clears an old badge");
    assert.deepEqual(JSON.parse(JSON.stringify(operations.titles)), [{ tabId: 7, title: manifest.action.default_title }]);
  }
});

test("toolbar repairs a missing receiver but rejects unsupported tabs and failed picker replies", async () => {
  const sourceTab = { id: 7, url: "https://chatgpt.com/c/source" };
  let sends = 0;
  const repaired = loadBackgroundForTransferTest({ sourceTab, sendMessageImpl: () => {
    if (++sends === 1) throw new Error("Could not establish connection. Receiving end does not exist.");
    return { ok: true };
  } });
  await repaired.clickToolbar(sourceTab);
  assert.deepEqual(repaired.operations.injected.map(item => [...item.files]), [
    ["json-capture-metrics-main.js", "chatgpt-fetch-main.js"],
    ["transfer-diagnostics.js", "json-capture-metrics.js", "chatgpt-json-capture.js"],
    ["transfer-diagnostics.js", "remote-controls.js", "platform-content.js"]
  ], "repair must restore JSON before opening the picker");
  assert.deepEqual(repaired.operations.sent.map(entry => entry.message.type), ["OPEN_DESTINATION_PICKER", "OPEN_DESTINATION_PICKER"]);
  assert.equal(repaired.operations.created.length, 0);
  for (const tab of [{ id: 7, url: "https://example.com/" }, { url: sourceTab.url }, sourceTab]) {
    const rejected = loadBackgroundForTransferTest({ sendMessageImpl: () => ({ ok: false, error: "Picker unavailable" }) });
    await rejected.clickToolbar(tab);
    assert.equal(rejected.operations.sent.length, tab === sourceTab ? 1 : 0);
    assert.equal(rejected.operations.badges.at(-1), "ERR");
    assert.equal(rejected.operations.created.length, 0);
    if (Number.isInteger(tab.id)) assert.equal(rejected.operations.titles.at(-1).title,
      tab === sourceTab ? "Cap Context couldn’t open here. Refresh this chat and try again."
        : "Open a Claude, ChatGPT, Gemini, Grok, or DeepSeek chat to use Cap Context.");
  }
});

test("preparation and fresh recovery open beside the source in its current window", async () => {
  const currentSource = { id: 9, windowId: 7, index: 3 };
  const senderSnapshot = { id: 9, windowId: 1, index: 0 };
  const harness = loadBackgroundForTransferTest({ sourceTab: currentSource,
    preparedTab: { id: 41, url: "https://chatgpt.com/c/occupied" } });
  const prepared = await harness.prepare("claude", senderSnapshot);
  assert.equal(prepared.ok, true);
  // Warmup may send only a readiness ping and must make no fetch request.
  await new Promise(setImmediate);
  assert.ok(harness.operations.sent.length > 0);
  assert.ok(harness.operations.sent.every(({ message }) => JSON.stringify(message) === '{"type":"CONTEXT_GENERATOR_PING"}'));
  assert.equal(harness.operations.fetched.length, 0);
  const recovered = await harness.sendTransfer("claude", 41, false, null, senderSnapshot);
  assert.equal(recovered.ok, true);
  assert.equal(harness.operations.created.length, 2);
  for (const { options } of harness.operations.created) {
    assert.equal(options.windowId, 7);
    assert.equal(options.index, 4);
    assert.equal(options.openerTabId, 9);
  }
  assert.equal(harness.operations.created[0].options.active, false);
});

clockTest("a closed source cannot open a destination in an unrelated current window", async () => {
  const harness = loadBackgroundForTransferTest();
  const response = await harness.prepare("claude", { id: 9 });
  assert.equal(response.ok, false);
  assert.equal(harness.operations.created.length, 0);
});

test("closing the source revokes an outstanding paste without recovery or activation", async () => {
  let acknowledge, pasteStarted;
  const started = new Promise(resolve => { pasteStarted = resolve; });
  const sourceTab = { id: 9, windowId: 1, index: 0 };
  const harness = loadBackgroundForTransferTest({ sourceTab, useRealTimers: true,
    preparedTab: { id: 41, url: "https://gemini.google.com/app" },
    sendMessageImpl: (_tabId, message) => {
      if (message.type !== "PASTE_CONTEXT") return { ok: true };
      pasteStarted();
      return new Promise(resolve => { acknowledge = resolve; });
    }
  });
  const pending = harness.sendTransfer("gemini", 41, false, null, sourceTab);
  await started;
  const activationsBeforeClose = harness.operations.updated.length;
  assert.equal(activationsBeforeClose, 1, "Gemini is shown before paste begins.");
  await harness.closeTab(9);
  const response = await pending;
  assert.equal(response.code, "user_cancelled");
  acknowledge({ ok: true });
  await new Promise(setImmediate);
  assert.equal(harness.operations.created.length, 0);
  assert.equal(harness.operations.updated.length, activationsBeforeClose, "Source closure must prevent any later activation.");
  assert.ok(harness.operations.sent.some(({ tabId, message }) => tabId === 41 && message.type === "CANCEL_TRANSFER"));
  assert.equal(harness.operations.sent.filter(({ message }) => message.type === "PASTE_CONTEXT").length, 1);
});

for (const notify of [true, false]) test(`a closed prepared destination reopens with the ready carry (removal event: ${notify})`, async () => {
  const sourceTab = { id: 9, windowId: 1, index: 0 };
  const harness = loadBackgroundForTransferTest({ sourceTab });
  const prepared = await harness.prepare("gemini", sourceTab);
  await harness.closeTab(prepared.tabId, notify);
  const response = await harness.sendTransfer("gemini", prepared.tabId, false, null, sourceTab);
  assert.equal(response.ok, true);
  assert.equal(harness.operations.created.length, 2, "Reuse the existing single fresh-tab recovery.");
  const paste = harness.operations.sent.filter(({ message }) => message.type === "PASTE_CONTEXT");
  assert.equal(paste.length, 1);
  assert.equal(paste[0].tabId, response.timing.tabId);
  assert.notEqual(paste[0].tabId, prepared.tabId);
  assert.equal(paste[0].message.transferId, "transfer-test");
  assert.equal(paste[0].message.text, "CONTEXT CARRY — READY TO PASTE\nUseful transfer context");
  assert.equal(harness.operations.fetched.length, 0, "Keep the ready carry without another summary request.");
  assert.ok(harness.operations.sent.every(({ message }) => message.type !== "CANCEL_TRANSFER"));
});

for (const scenario of ["changed", "second reload", "lost reply"]) test(`ChatGPT composer reload stops on ${scenario}`, async () => {
  const sourceTab = { id: 9, windowId: 1, index: 0 };
  const preparedTab = { id: 41, url: "https://chatgpt.com/" };
  let attempts = 0;
  const harness = loadBackgroundForTransferTest({ sourceTab, preparedTab,
    tabGetImpl: id => id === 41 && attempts && scenario === "changed" ? { ...preparedTab, url: "https://chatgpt.com/c/other" } : undefined,
    sendMessageImpl: (_tabId, message) => {
      if (message.type !== "PASTE_CONTEXT") return { ok: true };
      attempts++;
      if (scenario === "lost reply") throw new Error("The message port closed before a response was received");
      return { ok: false, code: "chatgpt_reload_before_editor" };
    }
  });
  const response = await harness.sendTransfer("chatgpt", 41, false, null, sourceTab);
  assert.equal(response.code, "paste_unconfirmed");
  assert.equal(attempts, scenario === "second reload" ? 2 : 1);
  assert.equal(harness.operations.created.length, 0);
});

for (const rejection of ["Could not establish connection. Receiving end does not exist.", "No tab with id: 41."])
test(`a confirmed closed prepared tab recovers once when the receiver never got a paste (${rejection})`, async () => {
  const sourceTab = { id: 9, windowId: 1, index: 0 };
  const harness = loadBackgroundForTransferTest({ sourceTab,
    preparedTab: { id: 41, url: "https://gemini.google.com/app" },
    sendMessageImpl: async (tabId, message) => {
      if (tabId === 41 && message.type === "PASTE_CONTEXT") {
        await harness.closeTab(tabId);
        throw new Error(rejection);
      }
      return { ok: true };
    }
  });
  const response = await harness.sendTransfer("gemini", 41, false, null, sourceTab);
  assert.equal(response.ok, true);
  assert.equal(harness.operations.created.length, 1);
  const pastes = harness.operations.sent.filter(({ message }) => message.type === "PASTE_CONTEXT");
  assert.equal(pastes.length, 2);
  assert.equal(pastes[0].message.text, pastes[1].message.text);
  assert.equal(pastes[0].message.transferId, pastes[1].message.transferId);
  assert.ok(harness.operations.sent.every(({ message }) => message.type !== "CANCEL_TRANSFER"));
});

for (const scenario of ["prepared", "replacement", "uncertain lookup"]) {
  test(`DeepSeek to ChatGPT does not replay possible writes after a lost destination reply (${scenario})`, async () => {
    const sourceTab = { id: 9, windowId: 1, index: 0, url: "https://chat.deepseek.com/a/chat/s/source" };
    const preparedTab = { id: 41, url: "https://chatgpt.com/", status: "complete" };
    const writeTabs = [];
    const failedTab = scenario === "replacement" ? 100 : preparedTab.id;
    const worker = loadBackgroundForTransferTest({ sourceTab, preparedTab,
      tabGetImpl: id => {
        if (id === failedTab && writeTabs.length && scenario === "uncertain lookup") throw new Error("Temporary lookup failure.");
      },
      sendMessageImpl: async (tabId, message) => {
        if (message.type !== "PASTE_CONTEXT") return { ok: true };
        // The native content listener received the carry and could write it; only its final reply is lost.
        writeTabs.push(tabId);
        if (tabId !== failedTab) return { ok: true };
        if (scenario !== "uncertain lookup") await worker.closeTab(tabId);
        throw new Error("The message port closed before a response was received.");
      }
    });
    if (scenario === "replacement") await worker.closeTab(preparedTab.id);
    const response = await worker.sendTransfer("chatgpt", preparedTab.id, false, null, sourceTab);
    assert.equal(response.ok, false);
    assert.equal(response.code, "paste_unconfirmed");
    assert.equal(response.diagnostics.error_code, scenario === "uncertain lookup" ? "message_reply_missing" : "destination_tab_closed");
    assert.equal(response.diagnostics.message_reply, "transport_failed");
    assert.deepEqual(writeTabs, [failedTab], "a possible draft must not be written to another tab");
    assert.equal(worker.operations.created.length, scenario === "replacement" ? 1 : 0);
    assert.deepEqual(worker.operations.removed, [], "the worker must not close the user's destination");
    assert.equal(worker.operations.fetched.length, 0);
  });
}

for (const stop of ["source closure", "Escape"]) test(`a tab creation already submitted before ${stop} cannot deliver`, async () => {
  let finishCreation, creationStarted;
  const started = new Promise(resolve => { creationStarted = resolve; });
  const sourceTab = { id: 9, windowId: 1, index: 0 };
  const harness = loadBackgroundForTransferTest({ sourceTab,
    createTabImpl: tab => { creationStarted(); return new Promise(resolve => { finishCreation = () => resolve(tab); }); }
  });
  const pending = harness.prepare("gemini", sourceTab);
  await started;
  if (stop === "Escape") await harness.cancel(9);
  else await harness.closeTab(9);
  finishCreation();
  assert.equal((await pending).code, "user_cancelled");
  assert.deepEqual(harness.operations.removed, stop === "Escape" ? [] : [100],
    "Escape cannot prove a late-created page is untouched; interruption cleanup is unchanged.");
  assert.ok(harness.operations.sent.every(({ message }) => message.type !== "PASTE_CONTEXT" && message.type !== "CONTEXT_GENERATOR_PING"));
});

test("closing the last source aborts its outstanding backend request", async () => {
  let requestStarted, signal;
  const started = new Promise(resolve => { requestStarted = resolve; });
  const sendSummary = loadBackgroundForSummaryTest(async (_url, options) => {
    signal = options.signal;
    requestStarted();
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  }, { tabs: [{ id: 9 }] });
  const pending = sendSummary("Stop this summary when I close its source.", null, 9);
  await started;
  await sendSummary.closeTab(9);
  assert.equal((await pending).code, "user_cancelled");
  assert.equal(signal.aborted, true);
});

test("streaming summary stays pending through previews and preserves the final result in one fetch", async () => {
  const encoder = new TextEncoder();
  let controller, fetches = 0, readStarted;
  const started = new Promise(resolve => { readStarted = resolve; });
  const sendSummary = loadBackgroundForSummaryTest(async (url, options) => {
    fetches++;
    assert.equal(url, "https://context-generator-five.vercel.app/api/summarize");
    assert.equal(options.credentials, "omit");
    assert.equal(options.redirect, "error");
    assert.ok(manifest.host_permissions.includes(new URL(url).origin + "/*"));
    assert.ok(manifest.host_permissions.every(host => !host.includes("context-generator-git-")));
    assert.equal(options.headers.Accept, "application/x-ndjson; cap-bound-models=1");
    return new Response(new ReadableStream({ start(stream) {
      controller = stream;
      stream.enqueue(encoder.encode(`${JSON.stringify({ type: "reset" })}\n${JSON.stringify({ type: "delta", text: "Unused preview" })}\n`));
      readStarted();
    } }), { headers: { "content-type": "application/x-ndjson" } });
  });
  let completed = false;
  const pending = sendSummary("stream this conversation").then(value => { completed = true; return value; });
  await started; await new Promise(setImmediate);
  assert.equal(completed, false);
  const final = encoder.encode(`${JSON.stringify({ type: "result", data: { summary: "Complete résumé 🧠", timing: { model: "test-model" } } })}\n`);
  for (let i = 0; i < final.length; i += 3) controller.enqueue(final.slice(i, i + 3));
  controller.close();
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(result.summary, "Complete résumé 🧠");
  assert.equal(fetches, 1);
});

test("stream headings stay private and shared live sources must wait for the final result", async t => {
  const encoder = new TextEncoder();
  const progressMessages = [];
  let controller, fetches = 0, completed = 0;
  t.after(() => { try { controller?.close(); } catch {} });
  const sendSummary = loadBackgroundForSummaryTest(async () => {
    fetches++;
    return new Response(new ReadableStream({ start(stream) { controller = stream; } }),
      { headers: { "content-type": "application/x-ndjson" } });
  }, { tabs: [{ id: 9 }, { id: 10 }, { id: 11 }], progressMessages });
  const first = sendSummary("shared streamed chat", null, 9);
  await new Promise(setImmediate);
  const second = sendSummary("shared streamed chat", null, 10).then(result => { completed++; return result; });
  await new Promise(setImmediate);
  const chunk = events => controller.enqueue(encoder.encode(events.map(event => JSON.stringify(event) + "\n").join("")));
  chunk([{ type: "delta", text: "📦 KEY CONTEXT\nPrivate preview" }, { type: "reset" }, { type: "delta", text: "\n🔁 NEXT STEP\n" }]);
  await new Promise(setImmediate);
  await sendSummary.closeTab(9);
  assert.equal((await first).code, "user_cancelled");
  chunk([{ type: "reset" }, { type: "delta", text: "📦 KEY CON" }]);
  chunk([{ type: "delta", text: "TEXT\nPrivate preview\n🔁 NEXT" }]);
  await new Promise(setImmediate);
  chunk([{ type: "delta", text: " STEP\nReply only:" }]);
  await new Promise(setImmediate);
  const late = sendSummary("shared streamed chat", null, 11).then(result => { completed++; return result; });
  await new Promise(setImmediate);
  assert.equal(progressMessages.length, 0, "Neither completed-looking headings nor a late joiner reveal the destination.");
  assert.equal(completed, 0, "The carry still has no final result.");
  chunk([{ type: "result", data: { summary: "Accepted complete carry" } }]);
  controller.close();
  assert.equal((await second).summary, "Accepted complete carry");
  assert.equal((await late).summary, "Accepted complete carry");
  assert.equal(completed, 2);
  assert.equal(fetches, 1);
});

for (const format of ["stream", "json"]) test(`summary response retry: a broken ${format} body restarts once and discards the old result`, async () => {
  const requests = [];
  let cancelled = 0, released = 0;
  const sendSummary = loadBackgroundForSummaryTest(async (_url, options) => {
    requests.push(options.body);
    if (requests.length > 1) {
      if (format === "stream") assert.deepEqual([cancelled, released], [1, 1], "Release the failed reader before retrying.");
      return new Response(JSON.stringify({ summary: "Fresh complete carry" }));
    }
    if (format === "json") return { ok: true, status: 200, json: async () => { throw new TypeError("network error"); } };
    return { ok: true, status: 200, headers: new Headers({ "content-type": "application/x-ndjson" }), body: { getReader() {
      let reads = 0;
      return {
        read: async () => {
          if (reads++) throw new TypeError("network error");
          return { done: false, value: new TextEncoder().encode('{"type":"result","data":{"summary":"Discard this interrupted result"}}\n') };
        },
        cancel: async () => { cancelled++; }, releaseLock: () => { released++; }
      };
    } } };
  });
  const result = await sendSummary("Retry the same complete model input.");
  assert.equal(result.ok, true);
  assert.equal(result.summary, "Fresh complete carry");
  assert.equal(result.timing.attempt, 2);
  const failures = result.diagnostics.summary_response_failures;
  assert.equal(failures.length, 1);
  assert.equal(failures[0].attempt, 1);
  assert.equal(failures[0].reason, "body_read_failed");
  assert.equal(failures[0].phase, format === "stream" ? "stream_read" : "response_body");
  if (format === "stream") {
    assert.equal(failures[0].chunks_received, 1);
    assert.equal(failures[0].final_result, true);
    assert.equal(failures[0].eof, false);
  }
  assert.deepEqual(requests, [requests[0], requests[0]]);
  const cached = await sendSummary("Retry the same complete model input.");
  assert.equal(cached.summary, result.summary);
  assert.equal(cached.diagnostics, undefined, "A later cache hit must not inherit another transfer's failures.");
  assert.equal(requests.length, 2, "Cache only the accepted retry.");
});

for (const kind of ["json", "utf8", "content", "http", "fetch"]) test(`summary response retry: ${kind} rejection is not retried`, async () => {
  let fetches = 0;
  const sendSummary = loadBackgroundForSummaryTest(async () => {
    fetches++;
    if (kind === "fetch") throw new TypeError("network error before response headers");
    if (kind === "json") return new Response("invalid JSON");
    if (kind === "content") return new Response('{"summary":42}');
    if (kind === "http") return new Response('{"error":"Service unavailable"}', { status: 503 });
    return new Response(new Uint8Array([255]), { headers: { "content-type": "application/x-ndjson" } });
  });
  const result = await sendSummary("Reject without retry: " + kind);
  assert.equal(result.ok, false);
  if (kind === "fetch") {
    const failure = result.diagnostics.summary_response_failures[0];
    assert.equal(failure.phase, "request");
    assert.equal(failure.reason, "fetch_failed");
    assert.equal(failure.error_type, "TypeError");
    assert.equal(failure.http_status, undefined, "A failed connection has no observed HTTP status.");
    assert.equal(failure.bytes_received, undefined);
    assert.ok(Number.isInteger(failure.elapsed_ms));
    assert.doesNotMatch(JSON.stringify(failure), /network error before response headers|https?:/);
  }
  else {
    const failure = result.diagnostics.summary_response_failures[0];
    assert.equal(failure.reason, { json: "json_parse_failed", utf8: "utf8_decode_failed", content: "summary_invalid", http: "http_rejected" }[kind]);
    if (kind === "utf8") assert.equal(failure.bytes_received, 1);
  }
  assert.equal(fetches, 1);
});

test("summary request diagnosis preserves a pre-header timeout without fabricating response facts", async () => {
  let now = Date.now(), fetches = 0;
  class Clock extends Date { static now() { return now; } }
  const sendSummary = loadBackgroundForSummaryTest(async () => {
    fetches++;
    now += 320001;
    throw new TypeError("PRIVATE_CONNECTION_ERROR");
  }, { clock: Clock });
  const result = await sendSummary("A request that never received response headers");
  assert.equal(result.ok, false);
  assert.equal(result.diagnostics.error_code, "summary_timeout");
  const failure = result.diagnostics.summary_response_failures[0];
  assert.equal(failure.phase, "request");
  assert.equal(failure.reason, "aborted");
  assert.equal(failure.aborted, true);
  assert.equal(failure.deadline_elapsed, true);
  assert.equal(failure.transfer_deadline_elapsed, false);
  assert.equal(failure.http_status, undefined);
  assert.equal(failure.headers_ms, undefined);
  assert.equal(failure.elapsed_ms, 320001);
  assert.equal(fetches, 1, "Detailed logging must not introduce a request retry.");
  assert.doesNotMatch(JSON.stringify(failure), /PRIVATE|A request that never/);
});

for (const format of ["json", "ndjson"]) test(`summary response diagnosis: valid ${format} service-error envelopes are distinguished from broken parsing`, async () => {
  let requests = 0;
  const data = { ok: false, code: "service_busy", status: 503, error: "PRIVATE_SERVICE_ERROR" };
  const sendSummary = loadBackgroundForSummaryTest(async () => {
    requests++;
    return new Response(JSON.stringify(format === "json" ? data : { type: "result", data }) + (format === "ndjson" ? "\n" : ""),
      { headers: { "content-type": format === "json" ? "application/json" : "application/x-ndjson" } });
  });
  const result = await sendSummary("PRIVATE_CHAT_SENTINEL");
  const record = result.diagnostics.summary_response_failures[0];
  assert.equal(record.reason, "service_rejected");
  assert.equal(record.http_status, 200);
  assert.equal(record.service_code, "service_busy");
  assert.equal(record.service_status, 503);
  assert.equal(record.eof, true);
  assert.equal(record.final_result, true);
  assert.equal(requests, 1);
  assert.doesNotMatch(JSON.stringify(result.diagnostics), /PRIVATE/);
});

for (const kind of ["invalid_event", "missing_result", "trailing_data"]) test(`summary response diagnosis: ${kind} records the actual failed stream check without private data`, async () => {
  const body = kind === "invalid_event" ? '{"type":"PRIVATE_RESPONSE_SENTINEL"}\n'
    : kind === "missing_result" ? '{"type":"delta","text":"PRIVATE_RESPONSE_SENTINEL"}\n'
    : '{"type":"result","data":{"summary":"PRIVATE_RESPONSE_SENTINEL"}}\nPRIVATE_TRAILING_SENTINEL';
  const sendSummary = loadBackgroundForSummaryTest(async () => new Response(body, { headers: {
    "content-type": "application/x-ndjson", "x-vercel-id": "PRIVATE_REQUEST_ID", "x-private": "PRIVATE_HEADER"
  } }));
  const result = await sendSummary("PRIVATE_CHAT_SENTINEL");
  const record = result.diagnostics.summary_response_failures[0];
  assert.equal(record.reason, kind === "invalid_event" ? "stream_event_invalid" : "stream_completion_invalid");
  assert.equal(record.http_status, 200);
  assert.equal(record.format, "ndjson");
  assert.ok(record.bytes_received > 0);
  assert.equal(record.eof, kind !== "invalid_event");
  assert.equal(record.final_result, kind === "trailing_data");
  assert.doesNotMatch(JSON.stringify(result.diagnostics), /PRIVATE|https:|vercel|stack|"headers"|"summary"/);
});

test("summary response retry: the second request cannot renew the total deadline", async () => {
  let now = Date.now(), fetches = 0;
  class Clock extends Date { static now() { return now; } }
  const sendSummary = loadBackgroundForSummaryTest(async () => ({ ok: true, status: 200, json: async () => {
    if (++fetches === 1) { now += 1000; throw new TypeError("network error"); }
    now += 319001;
    return { summary: "Too late for the original budget" };
  } }), { clock: Clock });
  const result = await sendSummary("Use one total time budget");
  assert.equal(result.diagnostics.error_code, "summary_timeout");
  assert.equal(result.diagnostics.summary_response_failures[1].aborted, true);
  assert.equal(result.diagnostics.summary_response_failures[1].deadline_elapsed, true);
  assert.equal(result.diagnostics.summary_response_failures[1].reason, "aborted");
  assert.equal(fetches, 2);
});

test("summary response retry: source cancellation prevents a retry even when the body rejects with TypeError", async () => {
  let rejectBody, fetches = 0;
  const sendSummary = loadBackgroundForSummaryTest(async () => {
    fetches++;
    return { ok: true, status: 200, json: () => new Promise((_, reject) => { rejectBody = reject; }) };
  }, { tabs: [{ id: 9 }] });
  const pending = sendSummary("Cancel before retry", null, 9);
  await new Promise(setImmediate);
  await sendSummary.cancel(9);
  rejectBody(new TypeError("network error"));
  assert.equal((await pending).code, "user_cancelled");
  await new Promise(setImmediate);
  assert.equal(fetches, 1);
});

test("summary response retry: shared callers use one retry without duplicate requests", async () => {
  let rejectBody, fetches = 0;
  const sendSummary = loadBackgroundForSummaryTest(async () => {
    if (++fetches === 1) return { ok: true, status: 200, json: () => new Promise((_, reject) => { rejectBody = reject; }) };
    return new Response('{"summary":"Shared fresh carry"}');
  }, { tabs: [{ id: 9 }, { id: 10 }] });
  const first = sendSummary("Shared interrupted response", null, 9);
  await new Promise(setImmediate);
  const second = sendSummary("Shared interrupted response", null, 10);
  await new Promise(setImmediate);
  rejectBody(new TypeError("network error"));
  assert.equal((await first).summary, "Shared fresh carry");
  assert.equal((await second).summary, "Shared fresh carry");
  assert.equal(fetches, 2);
});

test("truncated summary streams fail and source closure cancels an outstanding streamed body", async () => {
  const encoder = new TextEncoder();
  const truncated = loadBackgroundForSummaryTest(async () => new Response(`${JSON.stringify({ type: "delta", text: "Partial" })}\n`,
    { headers: { "content-type": "application/x-ndjson" } }));
  assert.equal((await truncated("incomplete stream")).ok, false);
  let started, cancelled = false;
  const ready = new Promise(resolve => { started = resolve; });
  const sendSummary = loadBackgroundForSummaryTest(async (_url, options) => new Response(new ReadableStream({ start(controller) {
    controller.enqueue(encoder.encode(`${JSON.stringify({ type: "delta", text: "Partial" })}\n`));
    options.signal.addEventListener("abort", () => { cancelled = true; controller.error(options.signal.reason); }, { once: true });
    started();
  } }), { headers: { "content-type": "application/x-ndjson" } }), { tabs: [{ id: 9 }] });
  const pending = sendSummary("cancel this streamed conversation", null, 9);
  await ready; await sendSummary.closeTab(9);
  assert.equal((await pending).code, "user_cancelled");
  assert.equal(cancelled, true);
});

test("closing one source does not cancel a shared summary needed by another source", async () => {
  let finish, fetches = 0, signal;
  const sendSummary = loadBackgroundForSummaryTest(async (_url, options) => {
    fetches++; signal = options.signal;
    return new Promise(resolve => { finish = () => resolve({ ok: true, status: 200, json: async () => ({ summary: "Shared context" }) }); });
  }, { tabs: [{ id: 9 }, { id: 10 }] });
  const owner = sendSummary("same conversation", null, 9);
  await new Promise(setImmediate);
  const waiter = sendSummary("same conversation", null, 10);
  await new Promise(setImmediate);
  await sendSummary.closeTab(9);
  assert.equal((await owner).code, "user_cancelled");
  assert.equal(signal.aborted, false);
  finish();
  assert.equal((await waiter).summary, "Shared context");
  assert.equal(fetches, 1);
});

test("Escape cancels an active summary body and rejects late work for that attempt", async () => {
  let started, signal, fetches = 0;
  const ready = new Promise(resolve => { started = resolve; });
  const sendSummary = loadBackgroundForSummaryTest(async (_url, options) => {
    fetches++;
    signal = options.signal;
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode('{"type":"delta","text":"Halfway"}\n'));
      signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
      started();
    } }), { headers: { "content-type": "application/x-ndjson" } });
  }, { tabs: [{ id: 9 }, { id: 10 }] });
  const pending = sendSummary("cancel pending summary", null, 9);
  await ready;
  assert.equal((await sendSummary.cancel(9, { tab: { id: 10 } })).ok, false, "An unrelated tab cannot cancel this attempt.");
  assert.equal((await sendSummary.cancel(9, { frameId: 1 })).ok, false);
  assert.equal(signal.aborted, false);
  assert.equal((await sendSummary.cancel(9)).ok, true);
  assert.equal((await pending).code, "user_cancelled");
  assert.equal(signal.aborted, true);
  assert.equal((await sendSummary("cancel pending summary", null, 9)).code, "user_cancelled");
  assert.equal(fetches, 1, "A late request cannot restart generation.");
});

test("focused verified delivery does not depend on another source-tab API read", async () => {
  let acknowledged = false, sourceReadsAtAck;
  const sourceTab = { id: 9, windowId: 1, index: 0 };
  const harness = loadBackgroundForTransferTest({ sourceTab,
    preparedTab: { id: 41, url: "https://grok.com/", status: "complete" },
    tabGetImpl: tabId => {
      if (tabId === 9 && acknowledged) throw new Error("A redundant source API read would block completion");
    },
    sendMessageImpl: (_tabId, message) => {
      if (message.type === "PASTE_CONTEXT") {
        sourceReadsAtAck = harness.operations.gotten.filter(id => id === 9).length;
        acknowledged = true;
      }
      return { ok: true };
    }
  });
  assert.equal((await harness.sendTransfer("grok", 41, false, null, sourceTab)).ok, true);
  assert.equal(harness.operations.gotten.filter(id => id === 9).length, sourceReadsAtAck);
});

test("manual copy leaves a native tab creation already in flight open and never writes to it", async () => {
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  const source = { id: 9, windowId: 1, index: 0, url: "https://chatgpt.com/c/source" };
  const harness = loadBackgroundForTransferTest({ sourceTab: source, createTabImpl: async tab => {
    started.resolve(); await resume.promise; return tab;
  } });
  const prepare = harness.prepare("chatgpt", source);
  await started.promise;
  assert.equal((await harness.cancel(source.id, {}, { preserveDestination: true })).ok, true);
  resume.resolve();
  assert.equal((await prepare).code, "user_cancelled");
  assert.deepEqual(harness.operations.removed, []);
  assert.deepEqual(harness.operations.updated, []);
  assert.ok(harness.operations.sent.every(({ message }) => message.type !== "PASTE_CONTEXT"));
});

test("manual takeover waits for destination cancellation, keeps its tab and blocks late delivery", async () => {
  let acknowledge;
  const sourceTab = { id: 9, windowId: 1, index: 0 };
  const harness = loadBackgroundForTransferTest({ sourceTab, useRealTimers: true, sendMessageImpl: (_tabId, message) =>
    message.type === "CANCEL_TRANSFER" ? new Promise(resolve => { acknowledge = resolve; }) : { ok: true }
  });
  const prepared = await harness.prepare("chatgpt", sourceTab);
  assert.equal((await harness.cancel(prepared.tabId, {}, { preserveDestination: true })).ok, false, "Only the source can request manual takeover.");
  let settled = false;
  const stopping = harness.cancel(9, {}, { preserveDestination: true }).then(value => { settled = true; return value; });
  await new Promise(setImmediate);
  assert.equal(settled, false, "Stopping is not confirmed before the destination revokes its guards.");
  assert.deepEqual(harness.operations.removed, []);
  assert.equal((await harness.sendTransfer("chatgpt", prepared.tabId, false, null, sourceTab)).code, "user_cancelled");
  acknowledge({ ok: true });
  assert.equal((await stopping).ok, true);
  assert.ok(harness.operations.sent.every(({ tabId, message }) => message.type !== "CANCEL_TRANSFER" || tabId !== 9));
  const next = await harness.prepare("chatgpt", sourceTab, null, "after-manual-copy");
  assert.equal((await harness.sendTransfer("chatgpt", next.tabId, false, null, sourceTab, "after-manual-copy")).ok, true);
});

test("manual takeover after worker state loss latches cancellation without claiming destination acknowledgement", async () => {
  const sourceTab = { id: 9, windowId: 1, index: 0 };
  const harness = loadBackgroundForTransferTest({ sourceTab });
  assert.equal((await harness.cancel(9, {}, { preserveDestination: true })).ok, false);
  assert.equal((await harness.prepare("gemini", sourceTab)).code, "user_cancelled");
  assert.deepEqual(harness.operations.removed, []);
});

for (const result of ["missing", "unknown", "rejected"]) test(`manual takeover handles ${result} cancellation acknowledgement without closing tabs`, async () => {
  const sourceTab = { id: 9, windowId: 1, index: 0 };
  const harness = loadBackgroundForTransferTest({ sourceTab, useRealTimers: true, sendMessageImpl: (_tabId, message) => {
    if (message.type !== "CANCEL_TRANSFER") return { ok: true };
    if (result === "rejected") return { ok: false };
    throw new Error(result === "missing" ? "Could not establish connection. Receiving end does not exist." : "Message port closed");
  } });
  await harness.prepare("chatgpt", sourceTab);
  assert.equal((await harness.cancel(9, {}, { preserveDestination: true })).ok, result === "missing");
  assert.deepEqual(harness.operations.removed, []);
});

test("manual takeover handles timeout cancellation acknowledgement without closing tabs", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const sourceTab = { id: 9, windowId: 1, index: 0 };
  const sent = Promise.withResolvers();
  const harness = loadBackgroundForTransferTest({ sourceTab, useRealTimers: true, sendMessageImpl: (_tabId, message) => {
    if (message.type !== "CANCEL_TRANSFER") return { ok: true };
    sent.resolve();
    return new Promise(() => {});
  } });
  await harness.prepare("chatgpt", sourceTab);
  let settled = false;
  const stopping = harness.cancel(9, {}, { preserveDestination: true }).then(value => { settled = true; return value; });
  await sent.promise;
  t.mock.timers.tick(2999);
  await new Promise(setImmediate);
  assert.equal(settled, false, "A missing reply must not end takeover before the full acknowledgement window.");
  t.mock.timers.tick(1);
  assert.equal((await stopping).ok, false);
  assert.deepEqual(harness.operations.removed, []);
});

const allowLocalClose = message => ({ ok: true, transferId: message.transferId, requestId: message.requestId });
const closeRequests = h => h.operations.sent.filter(({ message }) => message.type === "CLOSE_CANCELLED_DESTINATION");

test("Escape asks only an eligible settled Claude landing to close itself", async () => {
  const landing = "https://claude.ai/new", other = "https://claude.ai/chat/other";
  for (const [name, url, pendingUrl, close] of [
    ["redirect", landing, null, true],
    ["fragment", landing + "/#editor", null, true],
    ["loading", "about:blank", landing, false],
    ["saved chat", other, null, false],
    ["switch in progress", landing, other, false],
    ["switched and returned", landing, null, false],
    ["reloaded to same URL", landing, null, false],
    ["discarded", landing, null, false]
  ]) {
    const sourceTab = { id: 9, windowId: 1, index: 0 };
    const h = loadBackgroundForTransferTest({ sourceTab, sendMessageImpl: (_tabId, message, target) => {
      if (message.type.endsWith("CANCELLED_DESTINATION_CLOSE") || message.type === "CLOSE_CANCELLED_DESTINATION")
        assert.deepEqual({ ...target }, { frameId: 0 });
      return allowLocalClose(message);
    } });
    const { tabId } = await h.prepare("claude", sourceTab);
    if (name === "switched and returned") h.changeTabUrl(tabId, other);
    if (name === "reloaded to same URL") h.reloadTab(tabId);
    Object.assign(h.operations.created[0].tab, { url, pendingUrl, discarded: name === "discarded" });
    if (url === landing) h.changeTabUrl(tabId, url);
    assert.equal((await h.cancel(sourceTab.id)).ok, true, name);
    assert.deepEqual(closeRequests(h).map(event => event.tabId), close ? [tabId] : [], name);
    assert.deepEqual(h.operations.removed, [], "Never forcibly remove a tab for Escape.");
    assert.equal((await h.sendTransfer("claude", tabId, false, null, sourceTab)).code, "user_cancelled", name);
  }
});

test("Escape never authorizes a close without a fresh matching page reply", async () => {
  for (const failure of ["missing", "refused", "timeout", "other transfer", "other request", "changed", "navigation pending", "reloaded"]) {
    const sourceTab = { id: 9, windowId: 1, index: 0 };
    let tabId;
    const h = loadBackgroundForTransferTest({ sourceTab, sendMessageImpl: (_tabId, message) => {
      if (message.type !== "CHECK_CANCELLED_DESTINATION_CLOSE") return allowLocalClose(message);
      if (failure === "missing") throw Error("Receiving end does not exist.");
      if (failure === "refused") return { ok: false };
      if (failure === "timeout") return new Promise(() => {});
      if (failure === "other transfer") return { ...allowLocalClose(message), transferId: "other" };
      if (failure === "other request") return { ...allowLocalClose(message), requestId: "other" };
      if (failure === "changed") h.changeTabUrl(tabId, "https://claude.ai/chat/other");
      if (failure === "reloaded") h.reloadTab(tabId);
      if (failure === "navigation pending") h.operations.created[0].tab.pendingUrl = "https://claude.ai/new";
      return allowLocalClose(message);
    } });
    ({ tabId } = await h.prepare("claude", sourceTab));
    assert.equal((await h.cancel(sourceTab.id)).ok, true, failure);
    assert.equal(closeRequests(h).length, 0, failure);
    assert.deepEqual(h.operations.removed, [], failure);
    assert.equal((await h.sendTransfer("claude", tabId, false, null, sourceTab)).code, "user_cancelled", failure);
  }
});

for (const from of ["source", "destination"]) test(`Escape from the ${from} stops delivery and only asks its own blank page to close`, async () => {
  const sourceTab = { id: 9, windowId: 1, index: 0 };
  const harness = loadBackgroundForTransferTest({ sourceTab, sendMessageImpl: (_tab, message) => allowLocalClose(message) });
  const prepared = await harness.prepare("gemini", sourceTab);
  const sender = from === "source" ? sourceTab.id : prepared.tabId;
  assert.equal((await harness.cancel(sender)).ok, true);
  assert.equal((await harness.cancel(sender)).ok, true);
  assert.deepEqual(closeRequests(harness).map(event => event.tabId), [prepared.tabId]);
  assert.deepEqual(harness.operations.removed, []);
  assert.equal(harness.operations.cancellationOrder[0], "notify", "Stop the paste while checking the tab.");
  assert.equal((await harness.sendTransfer("gemini", prepared.tabId, false, null, sourceTab)).code, "user_cancelled");
  assert.equal(harness.operations.created.length, 1);
  assert.equal(harness.operations.updated.length, 0);
  assert.equal(harness.operations.sent.filter(({ message }) => message.type === "PASTE_CONTEXT").length, 0);
  assert.ok(harness.operations.sent.some(({ tabId, message }) => tabId === 9 && message.type === "CANCEL_TRANSFER"));
});

test("Escape asks only a confirmed blank fresh recovery tab to close, not the existing destination", async () => {
  let pasteStarted, acknowledge;
  const started = new Promise(resolve => { pasteStarted = resolve; });
  const sourceTab = { id: 9, windowId: 1, index: 0 };
  const harness = loadBackgroundForTransferTest({ sourceTab, useRealTimers: true,
    preparedTab: { id: 41, url: "https://gemini.google.com/app" },
    sendMessageImpl: (_tabId, message) => {
      if (message.type !== "PASTE_CONTEXT") return allowLocalClose(message);
      if (_tabId === 41) return { ok: false, code: "paste_failed", error: "Composer unavailable" };
      pasteStarted(); return new Promise(resolve => { acknowledge = resolve; });
    }
  });
  const pending = harness.sendTransfer("gemini", 41, false, null, sourceTab);
  await started;
  assert.equal((await harness.cancel(9)).ok, true);
  assert.equal((await pending).code, "user_cancelled");
  acknowledge({ ok: true });
  assert.equal(harness.operations.created.length, 1);
  assert.deepEqual(closeRequests(harness).map(event => event.tabId), [harness.operations.created[0].tab.id]);
  assert.deepEqual(harness.operations.removed, []);
});

test("Escape before preparation latches cancellation before any destination work", async () => {
  const sourceTab = { id: 9, windowId: 1, index: 0 };
  const harness = loadBackgroundForTransferTest({ sourceTab });
  assert.equal((await harness.cancel(9)).ok, true);
  assert.equal((await harness.prepare("gemini", sourceTab)).code, "user_cancelled");
  assert.equal(harness.operations.created.length, 0);
});

test("a new transfer opens and delivers after Escape on every destination", async () => {
  for (const destination of ["claude", "chatgpt", "gemini", "grok", "deepseek"]) {
    const sourceTab = { id: 9, windowId: 1, index: 0 };
    const harness = loadBackgroundForTransferTest({ sourceTab });
    const first = await harness.prepare(destination, sourceTab);
    assert.equal(first.ok, true, destination);
    if (destination === "gemini") assert.equal(harness.operations.created[0].options.url, "https://gemini.google.com/app");
    await harness.cancel(sourceTab.id);
    const next = await harness.prepare(destination, sourceTab, null, "next-attempt");
    assert.equal(next.ok, true, `${destination}: cancellation cannot poison a later attempt`);
    const delivered = await harness.sendTransfer(destination, next.tabId, false, null, sourceTab, "next-attempt");
    assert.equal(delivered.ok, true, destination);
    assert.deepEqual(harness.operations.removed, [], "An older page without a matching reply stays open.");
    assert.equal(harness.operations.created.length, 2, destination);
    assert.ok(harness.operations.sent.some(({ tabId, message }) => tabId === next.tabId && message.type === "PASTE_CONTEXT"), destination);
  }
});

test("preloading and legacy progress messages never focus the destination before actual paste", async () => {
  for (const destination of ["claude", "chatgpt", "grok", "gemini", "deepseek"]) {
    const sourceTab = { id: 9, windowId: 1, index: 0 };
    let activated = 0;
    const harness = loadBackgroundForTransferTest({ sourceTab,
      windowUpdateImpl: async () => { activated++; return {}; },
      sendMessageImpl: async (_id, message) => {
        if (message.type === "PASTE_CONTEXT") {
          const requiresFocus = destination !== "deepseek";
          assert.equal(activated, requiresFocus ? 1 : 0, destination);
        }
        return { ok: true };
      } });
    const prepared = await harness.prepare(destination, sourceTab);
    assert.equal(prepared.ok, true, destination);
    assert.equal(harness.operations.created[0].options.active, false, destination);
    assert.equal((await harness.revealDestination(destination, prepared.tabId, sourceTab)).revealed, false, destination);
    await harness.endProgress(prepared.tabId, sourceTab);
    assert.equal(activated, 0, destination);
    assert.equal(harness.operations.updated.length, 0, destination);
    assert.deepEqual(harness.operations.sent.filter(({ message }) => message.type !== "CONTEXT_GENERATOR_PING"), [], destination);
    const response = await harness.sendTransfer(destination, prepared.tabId, false, null, sourceTab);
    assert.equal(response.ok, true, destination);
    assert.equal(harness.operations.updated.length, 1, destination);
    assert.equal(activated, 1, destination);
    assert.equal(harness.operations.created.length, 1, destination);
    assert.equal(harness.operations.sent.filter(({ message }) => message.type === "PASTE_CONTEXT").length, 1, destination);
  }
});

test("focused delivery switches once and never reactivates after verification", async () => {
  for (const [destination, url] of [["claude", "https://claude.ai/new"], ["chatgpt", "https://chatgpt.com/"], ["grok", "https://grok.com/"]]) {
    const harness = loadBackgroundForTransferTest({ preparedTab: { id: 41, url, windowId: 1 } });
    assert.equal((await harness.sendTransfer(destination, 41)).ok, true);
    assert.equal(harness.operations.updated.length, 1);
  }
});

clockTest("local paste overlaps a slow source lookup with the full draft restoration interval", async () => {
  const sourceTab = { id: 7, url: "https://chatgpt.com/c/source", windowId: 1 };
  let focusedAt, lookupAt, pastedAt;
  const worker = loadBackgroundForTransferTest({
    sourceTab, preparedTab: { id: 41, url: "https://claude.ai/" }, useRealTimers: true,
    windowUpdateImpl: async () => { focusedAt = Date.now(); },
    tabGetImpl(id) {
      if (id === 7 && focusedAt && !lookupAt) {
        lookupAt = Date.now();
        return new Promise(resolve => setTimeout(() => resolve(sourceTab), 200));
      }
    },
    sendMessageImpl: async (_, message) => {
      if (message.type === "PASTE_CONTEXT") pastedAt = Date.now();
      return { ok: true };
    }
  });
  const result = await worker.sendTransfer("claude", 41, false, null, sourceTab, "quick-local", true);
  assert.equal(result.ok, true);
  assert.equal(lookupAt, focusedAt);
  assert.equal(pastedAt - focusedAt, 350);
});

test("local carries activate every destination before delivery, without waiting for an optional badge", async () => {
  for (const [destination, url] of [["chatgpt", "https://chatgpt.com/"], ["claude", "https://claude.ai/"],
    ["gemini", "https://gemini.google.com/app"], ["grok", "https://grok.com/"], ["deepseek", "https://chat.deepseek.com/"]]) {
    const sourceTab = { id: 7, url: "https://chatgpt.com/c/source", windowId: 1, index: 0 };
    const h = loadBackgroundForTransferTest({ sourceTab, preparedTab: { id: 41, url }, badgeImpl: () => new Promise(() => {}),
      sendMessageImpl: async (_id, message) => {
        if (message.type === "PASTE_CONTEXT") assert.equal(h.operations.updated.filter(x => x.options.active).length, 1);
        return { ok: true };
      } });
    const result = await h.sendTransfer(destination, 41, false, null, sourceTab, "local-transfer", true);
    assert.equal(result.ok, true);
    assert.equal(h.operations.updated.filter(x => x.options.active).length, 1);
    const closed = loadBackgroundForTransferTest({ sourceTab, preparedTab: { id: 41, url } });
    closed.closeTab(7, false);
    assert.equal((await closed.sendTransfer(destination, 41, false, null, sourceTab, "closed-local", true)).code, "user_cancelled");
    assert.equal(closed.operations.updated.length, 0);
    assert.equal(closed.operations.sent.filter(x => x.message.type === "PASTE_CONTEXT").length, 0);
  }
});

clockTest("activation failure is reported and focused delivery never pastes hidden", async () => {
  const harness = loadBackgroundForTransferTest({
    preparedTab: { id: 41, url: "https://claude.ai/new", windowId: 1 }, updateError: true
  });
  const response = await harness.sendTransfer("claude", 41);
  assert.equal(response.ok, false);
  assert.equal(response.code, "destination_open_failed");
  assert.equal(harness.operations.sent.length, 0);
  const activation = await harness.activateDestination("claude", 41);
  assert.equal(activation.ok, false);
  assert.equal(activation.code, "destination_open_failed");
});

clockTest("a timed-out paste and its late acknowledgement cannot create a duplicate destination", async (t) => {
  let acknowledge, pasteStarted;
  const started = new Promise(resolve => { pasteStarted = resolve; });
  const harness = loadBackgroundForTransferTest({
    preparedTab: { id: 41, url: "https://chat.deepseek.com/" },
    sendMessageImpl: (_tabId, message) => {
      if (message.type !== "PASTE_CONTEXT") return { ok: true };
      pasteStarted();
      return new Promise(resolve => { acknowledge = resolve; });
    },
    useRealTimers: true
  });
  const pending = harness.sendTransfer("deepseek", 41, true);
  await started;
  t.mock.timers.tick(30001);
  assert.equal((await pending).code, "paste_unconfirmed");
  acknowledge({ ok: true });
  await new Promise(setImmediate);
  assert.equal(harness.operations.created.length, 0);
  assert.equal(harness.operations.updated.length, 0);
  assert.equal(harness.operations.sent.length, 1, "a late success cannot trigger another paste");
});

clockTest("unconfirmed paste replies never re-send or fall back to another tab", async () => {
  const sourceTab = { id: 9, windowId: 1, index: 0 };
  for (const [reply, errorCode, messageReply] of [
    [undefined, "message_reply_missing", "missing"],
    [null, "message_reply_invalid", "invalid"],
    [{}, "message_reply_invalid", "invalid"],
    [new Error("The message port closed before a response was received"), "message_reply_missing", "transport_failed"],
    [new Error("A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received"), "message_reply_missing", "transport_failed"],
    [new Error("Extension context invalidated"), "message_transport_failed", "transport_failed"],
    [new Error("The message port closed before a response was received. PRIVATE"), "message_transport_failed", "transport_failed"]
  ]) {
    const harness = loadBackgroundForTransferTest({
      sourceTab,
      preparedTab: { id: 41, url: "https://chat.deepseek.com/" },
      sendMessageImpl: () => { if (reply instanceof Error) throw reply; return reply; }
    });
    const response = await harness.sendTransfer("deepseek", 41, true, null, sourceTab);
    assert.equal(response.code, "paste_unconfirmed");
    assert.equal(response.diagnostics.error_code, errorCode);
    assert.equal(response.diagnostics.message_reply, messageReply);
    assert.doesNotMatch(JSON.stringify(response.diagnostics), /PRIVATE|message port closed|message channel closed|Extension context invalidated/);
    assert.equal(harness.operations.created.length, 0);
    assert.equal(harness.operations.injected.length, 0);
    assert.equal(harness.operations.sent.length, 1);
  }
});

test("Claude recovery preserves the rejected prepared page and observes the activated page without extra reads", async () => {
  const harness = loadBackgroundForTransferTest({
    preparedTab: { id: 41, url: "https://claude.ai/chat/PRIVATE?secret=PRIVATE" },
    tabUpdateImpl: async tabId => ({ id: tabId, windowId: 1, url: "https://claude.ai/login?returnTo=PRIVATE" }),
    sendMessageImpl: async (_tabId, message) => message.type === "PASTE_CONTEXT"
      ? { ok: false, diagnostics: { version: 1, error_code: "destination_not_new_chat" } } : { ok: true }
  });
  const response = await harness.sendTransfer("claude", 41);
  assert.equal(response.ok, false);
  assert.equal(response.diagnostics.prepared_diagnostics.claude_page, "claude.ai/chat/:id");
  assert.equal(response.diagnostics.prepared_diagnostics.destination_route_allowed, false);
  assert.equal(response.diagnostics.prepared_diagnostics.destination_platform_match, true);
  assert.equal(response.diagnostics.claude_page, "claude.ai/login");
  assert.equal(response.diagnostics.destination_route_allowed, undefined);
  assert.equal(harness.operations.created.length, 1);
  assert.deepEqual(harness.operations.gotten, [41]);
  assert.doesNotMatch(JSON.stringify(response.diagnostics), /PRIVATE/);
});

test("known sign-in redirects offer the ready transfer without dispatching paste or opening another tab", async () => {
  for (const [destination, url] of [["deepseek", "https://chat.deepseek.com/a/sign_in?token=PRIVATE"],
    ["claude", "https://claude.ai/login"], ["chatgpt", "https://auth.openai.com/log-in"],
    ["gemini", "https://accounts.google.com/v3/signin/identifier"], ["grok", "https://accounts.x.ai/sign-in"]]) {
    const harness = loadBackgroundForTransferTest({
      preparedTab: { id: 41, url }, tabUpdateImpl: async id => ({ id, windowId: 1, url }),
      sendMessageImpl: async () => ({ ok: true })
    });
    const response = await harness.sendTransfer(destination, 41);
    assert.equal(response.ok, false);
    assert.equal(response.diagnostics.destination_auth_prompt, true);
    assert.equal(response.diagnostics.error_code, "destination_not_new_chat");
    assert.equal(harness.operations.created.length, 0);
    assert.equal(harness.operations.sent.filter(item => item.message.type === "PASTE_CONTEXT").length, 0);
    assert.equal(harness.operations.sent.filter(item => item.message.type === "SHOW_SIGN_IN_RECOVERY").length,
      ["claude", "deepseek"].includes(destination) ? 1 : 0, "Only existing AI hosts can show injected recovery UI.");
    assert.ok(harness.operations.updated.some(item => item.tabId === 41 && item.options.active === true));
    assert.equal(harness.operations.errors.length, 0);
    assert.ok(!harness.operations.badges.includes("ERR"));
    assert.doesNotMatch(JSON.stringify(response.diagnostics), /PRIVATE|sign_in/);
  }
});

test("a destination that redirects on activation stops before paste, and a reported login never triggers fresh recovery", async () => {
  for (const onActivation of [true, false]) {
    const harness = loadBackgroundForTransferTest({ preparedTab: { id: 41, url: "https://claude.ai/new" },
      tabUpdateImpl: async id => ({ id, windowId: 1, url: onActivation ? "https://claude.ai/login" : "https://claude.ai/new" }),
      sendMessageImpl: async (_tabId, message) => message.type === "PASTE_CONTEXT"
        ? { ok: false, diagnostics: { version: 1, error_code: "destination_not_new_chat", destination_auth_prompt: true } }
        : { ok: true } });
    const response = await harness.sendTransfer("claude", 41);
    assert.equal(response.ok, false);
    assert.equal(response.diagnostics.destination_auth_prompt, true);
    assert.equal(harness.operations.created.length, 0);
    assert.equal(harness.operations.sent.filter(item => item.message.type === "PASTE_CONTEXT").length, onActivation ? 0 : 1);
    assert.equal(harness.operations.sent.filter(item => item.message.type === "SHOW_SIGN_IN_RECOVERY").length, 1, "The same login must not replace its recovery notice twice.");
    assert.ok(!harness.operations.badges.includes("ERR"));
  }
});

test("Gemini recovery keeps a rejected tab's route observations out of the fresh destination", async () => {
  const harness = loadBackgroundForTransferTest({
    preparedTab: { id: 41, url: "https://example.invalid/PRIVATE" },
    sendMessageImpl: async (_tabId, message) => message.type === "PASTE_CONTEXT"
      ? { ok: false, diagnostics: { version: 1, error_code: "editor_missing" } } : { ok: true }
  });
  const response = await harness.sendTransfer("gemini", 41);
  assert.equal(response.ok, false);
  assert.equal(response.diagnostics.prepared_diagnostics.destination_platform_match, false);
  assert.equal(response.diagnostics.prepared_diagnostics.destination_route_allowed, false);
  assert.equal(response.diagnostics.destination_platform_match, undefined, "The fresh route was not observed.");
  assert.equal(response.diagnostics.destination_route_allowed, undefined);
  assert.equal(harness.operations.created.length, 1);
  assert.doesNotMatch(JSON.stringify(response.diagnostics), /PRIVATE/);
});

clockTest("the first destination draft rejection returns immediately without opening or pasting into another tab", async () => {
  for (const [destination, url] of [["claude", "https://claude.ai/new"], ["gemini", "https://gemini.google.com/app"]]) {
    for (const report of [
      { code: "editor_has_draft" },
      { diagnostics: { version: 1, error_code: "editor_has_draft", error_origin: "destination", draft_present: true } }
    ]) {
      const harness = loadBackgroundForTransferTest({ preparedTab: { id: 41, url },
        sendMessageImpl: (_tabId, message) => {
          if (message.type !== "PASTE_CONTEXT") return { ok: true };
          assert.equal(harness.operations.updated.length, 1, "Check the draft after native focus can restore it.");
          return { ok: false, ...report };
        } });
      const response = await harness.sendTransfer(destination, 41);
      assert.equal(response.ok, false);
      assert.equal(response.code, "paste_failed");
      assert.equal(response.diagnostics.error_code, "editor_has_draft");
      assert.equal(response.diagnostics.fresh_recovery, undefined);
      assert.equal(harness.operations.created.length, 0);
      const pastes = harness.operations.sent.filter(({ message }) => message.type === "PASTE_CONTEXT");
      assert.equal(pastes.length, 1);
      assert.equal(pastes[0].tabId, 41);
      assert.equal(harness.operations.errors.length, 0, "an expected draft must not be logged as a crash");
      assert.ok(!harness.operations.badges.includes("ERR"));
    }
  }
});

clockTest("only confirmed submitted history skips the replacement paste on all five platforms", async () => {
  for (const [destination, url] of [
    ["chatgpt", "https://chatgpt.com/"], ["claude", "https://claude.ai/new"],
    ["gemini", "https://gemini.google.com/app"], ["grok", "https://grok.com/"],
    ["deepseek", "https://chat.deepseek.com/a/chat"]
  ]) {
    for (const confirmed of [true, false]) {
      const harness = loadBackgroundForTransferTest({ preparedTab: { id: 41, url },
        sendMessageImpl: (tabId, message) => message.type !== "PASTE_CONTEXT" || tabId !== 41
          ? { ok: true }
          : { ok: false, code: confirmed ? "destination_has_history" : null,
            diagnostics: { version: 1, error_code: "destination_not_new_chat" } } });
      const result = await harness.sendTransfer(destination, 41);
      assert.equal(result.ok, !confirmed, destination);
      assert.deepEqual(harness.operations.sent.filter(x => x.message.type === "PASTE_CONTEXT").map(x => x.tabId),
        confirmed ? [41] : [41, 100], destination);
      assert.equal(harness.operations.created.length, confirmed ? 0 : 1, destination);
      assert.equal(harness.operations.sent.filter(x => x.message.type === "SHOW_PASTE_RECOVERY").length, 0,
        "A confirmed history rejection already owns the destination copy dialog.");
      if (confirmed) {
        assert.equal(result.code, "destination_has_history");
        assert.equal(result.diagnostics.error_code, "destination_not_new_chat");
        assert.equal(harness.operations.errors.length, 0);
        assert.ok(!harness.operations.badges.includes("ERR"));
      }
    }
  }
});

clockTest("an unconfirmed source authorization is not replayed in another destination", async () => {
  for (const diagnosticCode of ["message_reply_invalid", "message_timeout"]) {
    const sourceTab = { id: 9, url: "https://chatgpt.com/c/source", windowId: 1 };
    const harness = loadBackgroundForTransferTest({ sourceTab, preparedTab: { id: 41, url: "https://grok.com/" },
      sendMessageImpl: (_tabId, message) => message.type === "PASTE_CONTEXT" ? {
        ok: false, code: "paste_unconfirmed", diagnostics: { version: 1, error_code: diagnosticCode,
          error_origin: "destination", editor_insert_attempted: false }
      } : { ok: true } });
    const result = await harness.sendTransfer("grok", 41, false, null, sourceTab);
    assert.equal(result.ok, false);
    assert.equal(result.code, "paste_unconfirmed");
    assert.equal(result.diagnostics.error_code, diagnosticCode);
    assert.equal(result.diagnostics.editor_insert_attempted, false);
    assert.equal(harness.operations.created.length, 0);
    assert.deepEqual(harness.operations.sent.filter(x => x.message.type === "PASTE_CONTEXT").map(x => x.tabId), [41]);
    assert.ok(!harness.operations.sent.some(x => x.message.type === "SHOW_PASTE_RECOVERY"));
  }
});

clockTest("fresh recovery retains the first editor failure alongside the final destination observations", async () => {
  for (const outcome of ["success", "not_retained", "missing_editor"]) {
    const finalOk = outcome === "success";
    const first = { version: 1, error_code: "paste_not_retained", error_origin: "destination", draft_present: false,
      editor_kind: "textarea", editor_text_chars: 42, composer_wait_ms: 10, paste_attempts: 1,
      editor_match_count: 4, editor_hidden_count: 2, editor_ready_count: 1, editor_insert_attempted: true,
      paste_events: [{ event: "failure", at_ms: 10, code: "paste_not_retained" }] };
    const last = outcome === "missing_editor"
      ? { version: 1, error_code: "editor_missing", failure_site: "editor_wait", last_operation: "editor_wait", error_origin: "destination", editor_seen: false, paste_attempts: 3, editor_match_count: 0, editor_ready_count: 0 }
      : { version: 1, paste_populated: finalOk, editor_seen: true, paste_attempts: 3, draft_present: false,
        ...(finalOk ? {} : { error_code: "paste_not_retained", failure_site: "paste_stability", last_operation: "paste_stability", error_origin: "destination" }) };
    const harness = loadBackgroundForTransferTest({ preparedTab: { id: 41, url: "https://claude.ai/new" },
      sendMessageImpl: (tabId, message) => message.type !== "PASTE_CONTEXT" ? { ok: true } : tabId === 41
        ? { ok: false, error: "PRIVATE first error", diagnostics: first }
        : { ok: finalOk, error: "PRIVATE final error", diagnostics: last } });
    const response = await harness.sendTransfer("claude", 41);
    assert.equal(response.ok, finalOk);
    const recovery = harness.operations.sent.filter(({ message }) => message.type === "SHOW_PASTE_RECOVERY");
    assert.equal(recovery.length, finalOk ? 0 : 1, "only exhausted recovery offers the destination copy box");
    if (!finalOk) {
      assert.notEqual(recovery[0].tabId, 41, "do not interrupt the first tab while retrying");
      assert.equal(recovery[0].message.text, harness.operations.sent.find(({ message }) => message.type === "PASTE_CONTEXT").message.text);
    }
    assert.deepEqual(JSON.parse(JSON.stringify(response.diagnostics.prepared_diagnostics)), first);
    assert.equal(response.diagnostics.recovery_error_code, "paste_not_retained");
    assert.equal(response.diagnostics.fresh_recovery, true);
    for (const key of ["paste_populated", "draft_present", "editor_seen", "editor_kind", "editor_text_chars", "composer_wait_ms", "paste_events",
      "editor_match_count", "editor_hidden_count", "editor_ready_count", "editor_insert_attempted"]) {
      assert.deepEqual(response.diagnostics[key], last[key], `${outcome}: ${key} must describe only the fresh destination`);
    }
    assert.equal(response.diagnostics.error_code, last.error_code);
    assert.equal(response.diagnostics.last_operation, finalOk ? "paste_complete" : last.failure_site);
    const replies = response.diagnostics.delivery_events.filter(entry => entry.event === "paste_complete");
    assert.equal(replies.length, finalOk ? 1 : 0, "Failed acknowledgements must never look like completed pastes.");
    assert.doesNotMatch(JSON.stringify(response.diagnostics), /PRIVATE/);
    assert.equal(harness.operations.created.length, 1);
  }
});

// Error paths leave a five-second badge timer; scoped clocks also clean it up after these cases.
clockTest("expired transfer messages cannot fetch summaries, open tabs, paste or activate destinations", async () => {
  let fetches = 0;
  const sendSummary = loadBackgroundForSummaryTest(async () => { fetches++; });
  const expiredAt = Date.now() - 1;
  const summary = await sendSummary("captured conversation", expiredAt);
  assert.equal(summary.ok, false);
  assert.equal(summary.code, "transfer_timeout");
  assert.equal(fetches, 0);

  const harness = loadBackgroundForTransferTest();
  const transfer = await harness.sendTransfer("claude", null, false, expiredAt);
  const activation = await harness.activateDestination("claude", 41, expiredAt);
  for (const response of [transfer, activation]) {
    assert.equal(response.ok, false);
    assert.equal(response.code, "transfer_timeout");
  }
  const { errors, badges, ...transferOperations } = harness.operations;
  assert.deepEqual(transferOperations, { cancellationOrder: [], created: [], gotten: [], sent: [], updated: [], injected: [], fetched: [], removed: [], titles: [] });
  assert.equal(errors[0][1].code, "transfer_timeout", "real failures must still be logged");
  assert.ok(badges.includes("ERR"));
});

clockTest("a transfer deadline aborts an outstanding summary request", { timeout: 2000 }, async () => {
  let signal, abortedAt;
  const sendSummary = loadBackgroundForSummaryTest(async (_url, options) => {
    signal = options.signal;
    return new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => {
        abortedAt = Date.now();
        reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      }, { once: true });
    });
  });
  const deadlineAt = Date.now() + 100;
  const response = await sendSummary("captured conversation", deadlineAt);
  assert.equal(signal.aborted, true);
  assert.equal(abortedAt, deadlineAt, "the request must abort exactly at the transfer deadline");
  assert.equal(response.ok, false);
  assert.equal(response.code, "transfer_timeout");
});

clockTest("a shared summary waiter expires at its own deadline without cancelling the original request", async () => {
  let finish, signal, fetches = 0;
  const sendSummary = loadBackgroundForSummaryTest(async (_url, options) => {
    fetches++; signal = options.signal;
    return new Promise(resolve => {
      let timer;
      finish = () => { clearTimeout(timer); resolve({ ok: true, status: 200,
        json: async () => ({ summary: "Shared complete Context Carry" }) }); };
      timer = setTimeout(finish, 250);
    });
  });
  const owner = sendSummary("same exact conversation", Date.now() + 1000);
  await new Promise(setImmediate);
  const unboundedWaiter = sendSummary("same exact conversation");
  const deadlineAt = Date.now() + 100;
  const response = await sendSummary("same exact conversation", deadlineAt);
  assert.equal(Date.now(), deadlineAt, "Joining an older request must retain the joining transfer's time limit.");
  assert.equal(response.ok, false);
  assert.equal(response.code, "transfer_timeout");
  assert.equal(signal.aborted, false, "A waiting transfer cannot cancel another transfer's request.");
  const laterWaiter = sendSummary("same exact conversation", Date.now() + 500);
  finish();
  for (const result of await Promise.all([owner, unboundedWaiter, laterWaiter])) {
    assert.equal(result.ok, true);
    assert.equal(result.summary, "Shared complete Context Carry");
  }
  assert.equal(fetches, 1, "Expiry must not evict the still-running shared request.");
  const cached = await sendSummary("same exact conversation", Date.now() + 500);
  assert.equal(cached.timing.source, "cache");
  assert.equal(fetches, 1);
});

clockTest("shared summary failures retain the backend error and allow a fresh request", async () => {
  let finish, fetches = 0;
  const sendSummary = loadBackgroundForSummaryTest(async () => {
    if (++fetches > 1) return { ok: true, status: 200, json: async () => ({ summary: "Fresh Context Carry" }) };
    return new Promise(resolve => { finish = () => resolve({ ok: false, status: 503,
      json: async () => ({ code: "service_busy" }) }); });
  });
  const owner = sendSummary("same exact conversation", Date.now() + 1000);
  await new Promise(setImmediate);
  const waiter = sendSummary("same exact conversation", Date.now() + 500);
  finish();
  for (const response of await Promise.all([owner, waiter])) {
    assert.equal(response.ok, false);
    assert.equal(response.code, "service_busy");
  }
  assert.equal((await sendSummary("same exact conversation", Date.now() + 500)).summary, "Fresh Context Carry");
  assert.equal(fetches, 2);
});

test("summary errors after HTTP 200 retain service origin and closed provider evidence", async () => {
  const sendSummary = loadBackgroundForSummaryTest(async () => ({ ok: true, status: 200, json: async () => ({
    ok: false, code: "summary_failed", status: 502, error: "PRIVATE provider body",
    diagnostics: { version: 1, summary_failed_provider: "gemini", summary_provider_status: 429, summary_failure_detail: "provider_http_error" }
  }) }));
  const response = await sendSummary("Complete captured conversation");
  assert.equal(response.ok, false);
  assert.equal(response.diagnostics.error_origin, "summary_service");
  assert.equal(response.diagnostics.summary_http_status, 200);
  assert.equal(response.diagnostics.summary_provider_status, 429);
  assert.equal(response.diagnostics.summary_failure_detail, "provider_http_error");
  assert.doesNotMatch(JSON.stringify(response.diagnostics), /PRIVATE|body/);
});

for (const ok of [true, false]) clockTest(`an expired shared waiter rejects a queued ${ok ? "success" : "failure"} before a delayed timer fires`, async () => {
  let now = Date.now(), finish;
  class QueuedResultClock extends Date { static now() { return now; } }
  const sendSummary = loadBackgroundForSummaryTest(async () => new Promise(resolve => {
    finish = () => resolve({ ok, status: ok ? 200 : 503,
      json: async () => ok ? { summary: "Complete Context Carry" } : { code: "service_busy" } });
  }), { clock: QueuedResultClock });
  const owner = sendSummary("same exact conversation", now + 1000);
  await new Promise(setImmediate);
  const waiter = sendSummary("same exact conversation", now + 100);
  // Advance elapsed time without dispatching timer tasks. Response microtasks
  // can run first on a busy event loop; the acceptance guard must still apply.
  now += 150;
  finish();
  const response = await waiter;
  assert.equal(response.ok, false);
  assert.equal(response.code, "transfer_timeout");
  assert.equal((await owner).ok, ok);
});

test("prepared destination is reused only while it remains on the selected platform", async () => {
  const harness = loadBackgroundForTransferTest({
    preparedTab: { id: 41, url: "https://example.com/user-navigated-away", windowId: 1 },
    sendMessageImpl: async () => ({ ok: true })
  });

  const response = await harness.sendTransfer("chatgpt", 41);

  assert.equal(response.ok, true);
  assert.deepEqual(harness.operations.gotten, [41, 100], "Recheck the fresh tab for a login redirect before dispatch.");
  assert.equal(harness.operations.created.length, 1);
  assert.equal(harness.operations.sent.some(({ tabId }) => tabId === 41), false);
  assert.deepEqual(harness.operations.sent.map(({ tabId }) => tabId), [100]);
});

test("same-platform saved chats, including pending navigation, never receive a prepared carry", async () => {
  for (const [destination, url] of [
    ["claude", "https://claude.ai/chat/other"], ["chatgpt", "https://chatgpt.com/c/other"],
    ["gemini", "https://gemini.google.com/app/other"], ["grok", "https://grok.com/c/other"],
    ["deepseek", "https://chat.deepseek.com/a/chat/s/other"]
  ]) {
    for (const pending of [false, true]) {
      const harness = loadBackgroundForTransferTest({ preparedTab: {
        id: 41, url: pending ? new URL(url).origin + "/" : url,
        ...(pending ? { pendingUrl: url } : {}), windowId: 1
      } });
      const response = await harness.sendTransfer(destination, 41, true);
      assert.equal(response.ok, !pending);
      if (pending) assert.equal(response.code, "destination_chat_changed");
      assert.equal(harness.operations.created.length, pending ? 0 : 1);
      assert.deepEqual(harness.operations.sent.map(({ tabId }) => tabId), pending ? [] : [100]);
      assert.equal((await harness.activateDestination(destination, 41)).ok, false);
    }
  }
});

test("a destination navigating after reuse gets no carry, no replacement tab, and source-only copy", async () => {
  const landing = "https://chatgpt.com/";
  const saved = landing + "c/synthetic-other";
  const carry = "CONTEXT CARRY — READY TO PASTE\nUseful transfer context";
  for (const mode of ["pending", "committed", "before write", "missing receiver", "stable", "landing redirect"]) {
    const redirect = mode === "landing redirect";
    const tab = { id: 41, url: redirect ? "https://claude.ai/" : landing, windowId: 1 };
    const source = { id: 7, url: "https://gemini.google.com/app/source", windowId: 1 };
    const writes = [];
    let sawPending = false;
    const h = loadBackgroundForTransferTest({ preparedTab: tab, sourceTab: source,
      tabUpdateImpl: () => {
        if (mode === "pending") Object.assign(tab, { pendingUrl: saved, status: "loading" });
        if (mode === "committed") tab.url = saved;
        if (redirect) Object.assign(tab, { pendingUrl: "https://claude.ai/new", status: "loading" });
        return { ...tab };
      },
      tabGetImpl: id => {
        if (id !== tab.id || !redirect || !tab.pendingUrl) return;
        if (sawPending) { tab.url = tab.pendingUrl; delete tab.pendingUrl; tab.status = "complete"; }
        sawPending = true;
        return { ...tab };
      },
      sendMessageImpl: (id, m) => {
        if (m.type === "PASTE_CONTEXT") {
          if (mode === "before write") {
            tab.pendingUrl = saved;
            return h.request({ type: "CHECK_TRANSFER_ACTIVE", transferId: m.transferId, sourceTabId: m.sourceTabId },
              { tab: { ...tab }, frameId: 0 });
          }
          if (mode === "missing receiver") {
            tab.pendingUrl = saved;
            throw Error("Could not establish connection. Receiving end does not exist.");
          }
          writes.push([id, tab.url, m.text]);
        }
        return { ok: true };
      }
    });
    const result = await h.sendTransfer(redirect ? "claude" : "chatgpt", tab.id, true, Date.now() + 10000, source);
    if (mode === "stable" || redirect) {
      assert.equal(result.ok, true, mode);
      assert.deepEqual(writes, [[41, redirect ? "https://claude.ai/new" : landing, carry]], mode);
    } else {
      assert.equal(result.ok, false, mode);
      assert.equal(result.code, "destination_chat_changed", mode);
      assert.deepEqual(writes, [], mode);
      assert.equal(h.operations.sent.some(({message}) => message.type === "SHOW_PASTE_RECOVERY"), false, mode);
    }
    if (mode === "missing receiver" || mode === "before write")
      assert.equal(h.operations.sent.filter(({message}) => message.type === "PASTE_CONTEXT").length, 1, "no second dispatch");
    assert.equal(h.operations.created.length, 0, mode);
    assert.deepEqual(h.operations.removed, [], mode);
  }
});

clockTest("wake a discarded or frozen owned DeepSeek destination before writing, never replay on a failed wake", async () => {
  for (const state of ["discarded", "frozen", "stays discarded", "changes chat", "normal"]) {
    const sourceTab = { id: 9, windowId: 1, url: "https://chatgpt.com/c/source" };
    let tab, woken = false;
    const writes = [];
    const worker = loadBackgroundForTransferTest({ sourceTab,
      createTabImpl: created => {
        tab = created;
        if (state !== "normal") tab[state === "frozen" ? "frozen" : "discarded"] = true;
        return tab;
      },
      tabUpdateImpl: id => {
        if (id === tab.id) {
          woken = true;
          if (state !== "stays discarded") { tab.discarded = false; tab.frozen = false; }
          if (state === "changes chat") tab.url = "https://chat.deepseek.com/a/chat/s/existing";
        }
        return tab;
      },
      sendMessageImpl: (_id, message) => {
        if (message.type !== "PASTE_CONTEXT") return { ok: true };
        if (tab.discarded || tab.frozen) throw new Error("The message port closed before a response was received");
        assert.ok(state === "normal" || woken);
        writes.push(message.text);
        return { ok: true };
      } });
    const prepared = await worker.prepare("deepseek", sourceTab, Date.now() + 30000, "transfer-test");
    assert.equal(prepared.ok, true);
    const result = await worker.sendTransfer("deepseek", tab.id, true, Date.now() + 30000, sourceTab);
    const safe = !["stays discarded", "changes chat"].includes(state);
    assert.equal(result.ok, safe, state);
    assert.equal(writes.length, safe ? 1 : 0, state);
    assert.equal(worker.operations.sent.filter(({message}) => message.type === "PASTE_CONTEXT").length, safe ? 1 : 0, state);
    assert.equal(worker.operations.created.length, 1, state);
    assert.equal(worker.operations.updated.length, state === "normal" ? 0 : 1, state);
    if (safe) {
      assert.equal((await worker.activateDestination("deepseek", tab.id, null, sourceTab)).ok, true, state);
      assert.equal(worker.operations.updated.length, 1, `${state}: only one browser focus for the full handoff`);
    }
  }
});

test("prepared-tab recovery opens at most one fresh destination", async () => {
  const harness = loadBackgroundForTransferTest({
    preparedTab: { id: 41, url: "https://chatgpt.com/", windowId: 1 },
    sendMessageImpl: async (tabId) => {
      if (tabId === 41) return { ok: false, error: "Prepared editor unavailable" };
      return { ok: false, error: "Fresh editor unavailable" };
    }
  });

  const response = await harness.sendTransfer("chatgpt", 41);

  assert.equal(response.ok, false);
  assert.equal(harness.operations.created.length, 1);
  assert.deepEqual(harness.operations.sent.filter(({ message }) => message.type === "PASTE_CONTEXT").map(({ tabId }) => tabId), [41, 100]);
  assert.deepEqual(harness.operations.sent.filter(({ message }) => message.type === "SHOW_PASTE_RECOVERY").map(({ tabId }) => tabId), [100]);
});

test("Claude, ChatGPT and Gemini focus and settle prepared and fresh composers before paste", async () => {
  for (const [destination, url] of [["claude", "https://claude.ai/new"], ["chatgpt", "https://chatgpt.com/"], ["gemini", "https://gemini.google.com/app"]]) {
    const harness = loadBackgroundForTransferTest({
      preparedTab: { id: 41, url, windowId: 1 },
      sendMessageImpl: async tabId => {
        assert.ok(harness.operations.updated.some(update => update.tabId === tabId), "focus precedes delivery");
        return { ok: tabId !== 41, error: tabId === 41 ? "Startup editor remounted" : undefined };
      }
    });
    const response = await harness.sendTransfer(destination, 41);
    assert.equal(response.ok, true);
    assert.equal(harness.operations.created.length, 1);
    assert.equal(harness.operations.created[0].options.active, false);
    for (const tabId of [41, 100]) {
      const focusIndex = response.marks.findIndex(mark => mark.label === "tab activate before paste start" && mark.detail.tabId === tabId);
      const settleIndex = response.marks.findIndex((mark, index) => index > focusIndex && mark.label === "tab activation settle done");
      const pasteIndex = response.marks.findIndex(mark => mark.label === "paste message start" && mark.detail.tabId === tabId);
      assert.ok(focusIndex >= 0 && settleIndex > focusIndex && pasteIndex > settleIndex, `${destination}: tab ${tabId}`);
    }
  }
});

clockTest("Gemini activates before recovering a receiver that waits for visibility", { tickMs: 100, maxElapsedMs: 90000 }, async () => {
  const sourceTab = { id: 9, windowId: 4, index: 1, url: "https://chatgpt.com/c/source" };
  const harness = loadBackgroundForTransferTest({ sourceTab,
    preparedTab: { id: 41, url: "https://gemini.google.com/app", windowId: 4 },
    sendMessageImpl: async (tabId, message) => {
      if (message.type === "PASTE_CONTEXT" && !harness.operations.updated.some(update => update.tabId === tabId)) {
        throw new Error("Could not establish connection. Receiving end does not exist.");
      }
      return { ok: true };
    } });
  const response = await harness.sendTransfer("gemini", 41, false, null, sourceTab);
  assert.equal(response.ok, true, "A receiver waiting for a visible tab must not time out.");
  assert.equal(harness.operations.created.length, 0, "Keep the prepared Gemini tab instead of opening another.");
  assert.equal(harness.operations.sent.filter(entry => entry.message.type === "PASTE_CONTEXT").length, 1);
  assert.equal(harness.operations.updated.filter(update => update.tabId === 41).length, 1);
});

test("DeepSeek Send after verified paste cannot fail its deferred activation", async () => {
  const sourceTab = { id: 9, url: "https://grok.com/c/source", windowId: 1 };
  const preparedTab = { id: 41, url: "https://chat.deepseek.com/", windowId: 1 };
  const harness = loadBackgroundForTransferTest({ sourceTab, preparedTab });
  assert.equal((await harness.sendTransfer("deepseek", 41, true, null, sourceTab)).ok, true);
  // Native DeepSeek's Send changes / to this route and clears its textarea.
  preparedTab.url = "https://chat.deepseek.com/a/chat/s/sent-context";
  preparedTab.active = true;
  const activation = await harness.activateDestination("deepseek", 41, null, sourceTab);
  assert.equal(activation.ok, true, "a new-chat check cannot undo acknowledged delivery");
  assert.equal(harness.operations.updated.length, 0, "do not refocus a destination the user already handled");
  assert.equal(harness.operations.created.length, 0);
  assert.equal(harness.operations.sent.filter(x => x.message.type === "PASTE_CONTEXT").length, 1);
});

test("a verified DeepSeek paste only presents the destination while the original source chat owns it", async () => {
  const original = "https://chatgpt.com/c/source-a";
  for (const mode of ["steady", "fragment", "event", "snapshot", "pending URL", "away and back",
    "late lookup", "native update in flight", "direct after acknowledgement", "closed destination"]) {
    const sourceTab = { id: 9, url: original, windowId: 1 };
    const preparedTab = { id: 41, url: "https://chat.deepseek.com/", windowId: 1 };
    let activating = false, activationReads = 0, windowFocuses = 0;
    const depart = () => { sourceTab.url = "https://chatgpt.com/c/source-b"; worker.changeTabUrl(9, sourceTab.url); };
    const worker = loadBackgroundForTransferTest({ sourceTab, preparedTab,
      tabGetImpl: id => {
        if (activating && id === 9) {
          activationReads++;
          if (mode === "late lookup" && activationReads === 2) depart();
        }
      },
      tabUpdateImpl: () => {
        if (mode === "native update in flight") depart();
        return preparedTab;
      },
      windowUpdateImpl: () => { windowFocuses++; },
      sendMessageImpl: (_id, message) => {
        if (message.type === "PASTE_CONTEXT" && mode === "direct after acknowledgement") depart();
        return { ok: true };
      } });
    const direct = mode === "direct after acknowledgement";
    const paste = await worker.sendTransfer("deepseek", 41, !direct, null, sourceTab);
    assert.equal(paste.ok, true, mode);
    if (!direct) {
      if (mode === "event" || mode === "away and back") depart();
      if (mode === "snapshot") sourceTab.url = "https://chatgpt.com/c/source-b";
      if (mode === "pending URL") sourceTab.pendingUrl = "https://chatgpt.com/c/source-b";
      if (mode === "away and back") { sourceTab.url = original; worker.changeTabUrl(9, original); }
      if (mode === "fragment") { sourceTab.url += "#turn"; worker.changeTabUrl(9, sourceTab.url); }
      if (mode === "closed destination") await worker.closeTab(41);
      activating = true;
      assert.equal((await worker.activateDestination("deepseek", 41, null, sourceTab)).ok, true, mode);
    }
    assert.equal(worker.operations.updated.length, ["steady", "fragment", "native update in flight"].includes(mode) ? 1 : 0, mode);
    assert.equal(windowFocuses, ["steady", "fragment"].includes(mode) ? 1 : 0, mode);
    if (mode === "steady" || mode === "fragment") assert.equal(activationReads, 3, "reuse the existing source lookups");
    assert.equal(worker.operations.sent.filter(x => x.message.type === "PASTE_CONTEXT").length, 1, mode);
    assert.equal(worker.operations.created.length, 0, mode);
    assert.deepEqual(worker.operations.removed, [], mode);
  }
});

test("deferred activation keeps ownership and expiry guards after verified delivery", async () => {
  for (const scenario of ["unverified", "other-tab", "other-platform", "cancelled", "expired"]) {
    const sourceTab = { id: 9, url: "https://grok.com/c/source", windowId: 1 };
    const preparedTab = { id: 41, url: "https://chat.deepseek.com/", windowId: 1 };
    const harness = loadBackgroundForTransferTest({ sourceTab, preparedTab,
      tabGetImpl: id => id === 42 ? { id, url: "https://chat.deepseek.com/a/chat/s/unrelated" } : undefined });
    if (scenario !== "unverified") assert.equal((await harness.sendTransfer("deepseek", 41, true, null, sourceTab)).ok, true);
    preparedTab.url = "https://chat.deepseek.com/a/chat/s/sent-context";
    if (scenario === "cancelled") harness.closeTab(9);
    const response = await harness.activateDestination(scenario === "other-platform" ? "claude" : "deepseek",
      scenario === "other-tab" ? 42 : 41, scenario === "expired" ? Date.now() - 1 : null, sourceTab);
    assert.equal(response.ok, false, scenario);
    assert.equal(harness.operations.updated.length, 0, scenario);
    assert.equal(harness.operations.created.length, 0, scenario);
  }
});

test("successful paste defers destination activation until the completion UI finishes", async () => {
  const harness = loadBackgroundForTransferTest({
    preparedTab: { id: 41, url: "https://chat.deepseek.com/", windowId: 1 },
    sendMessageImpl: async () => ({ ok: true, timing: { pasteMs: 5 } })
  });

  const response = await harness.sendTransfer("deepseek", 41, true);

  assert.equal(response.ok, true);
  assert.equal(response.timing.tabId, 41);
  assert.equal(response.marks.at(-1).label, "final tab activation deferred");
  assert.equal(harness.operations.updated.length, 0);
  assert.equal("showHandoffCompletion" in harness.operations.sent[0].message, false);

  const activation = await harness.activateDestination("deepseek", 41);
  assert.equal(activation.ok, true);
  assert.deepEqual(
    JSON.parse(JSON.stringify(harness.operations.updated)),
    [{ tabId: 41, options: { active: true } }]
  );
});

test("focus-required destinations preserve activation and settle before paste", async () => {
  const harness = loadBackgroundForTransferTest({
    preparedTab: { id: 41, url: "https://chatgpt.com/", windowId: 1 },
    sendMessageImpl: async () => ({ ok: true, timing: { pasteMs: 5 } })
  });

  const response = await harness.sendTransfer("chatgpt", 41, true);

  assert.equal(response.ok, true);
  assert.equal(harness.operations.updated.length, 1);
  assert.equal("showHandoffCompletion" in harness.operations.sent[0].message, false);
  assert.equal(response.marks.some(({ label }) => label === "tab activate before paste start"), true);
  assert.equal(response.marks.some(({ label }) => label === "tab activation settle done"), true);
  assert.equal(response.marks.at(-1).label, "final tab activation deferred");

  const activation = await harness.activateDestination("chatgpt", 41);
  assert.equal(activation.ok, true);
  assert.equal(harness.operations.updated.length, 2);
});

test("ordinary OpenAI pages are never classified as ChatGPT", () => {
  const harness = loadBackgroundForTransferTest();

  assert.equal(harness.getPlatformFromUrl("https://chatgpt.com/c/123"), "chatgpt");
  assert.equal(harness.getPlatformFromUrl("https://chat.openai.com/c/123"), "chatgpt");
  assert.equal(harness.getPlatformFromUrl("https://platform.openai.com/docs"), null);
  assert.equal(harness.getPlatformFromUrl("https://openai.com/research"), null);
});

test("backend errors expose bounded known messages and suppress private or malformed bodies", async () => {
  const { backendError } = loadBackgroundForSummaryTest(() => assert.fail("Error formatting must not fetch"));
  for (const [payload, expected] of [
    [{ code: "conversation_too_large", error: "x".repeat(240) }, "x".repeat(240)],
    [{ code: "conversation_too_large", error: "x".repeat(241) }, "This conversation is too large for Cap Context to transfer."],
    [{ code: "rate_limited", error: "PRIVATE_SENTINEL" }, "Too many transfers were started from this network. Wait a moment, then try again."],
    [{ code: "unknown", error: "PRIVATE_SENTINEL" }, "Cap Context could not create the summary. Please try again."],
    [null, "Cap Context could not create the summary. Please try again."]
  ]) {
    const error = await backendError({ status: 429, json: async () => payload, text() { assert.fail("Unread private bodies must stay unread"); } });
    assert.equal(error.message, expected);
    assert.equal(error.status, 429);
    assert.equal(error.summaryServiceFailure, true);
    assert.doesNotMatch(error.message, /PRIVATE_SENTINEL/);
  }
  const malformed = await backendError({ status: 502, json() { throw new Error("PRIVATE_PARSE_SENTINEL"); }, text() { assert.fail("Never read raw provider errors"); } });
  assert.equal(malformed.message, "Cap Context could not create the summary. Please try again.");
  assert.equal(malformed.code, "summary_failed");
  assert.equal(malformed.status, 502);
});

test("structured histories reach the backend once and cache by native boundaries", async () => {
  const requests = [];
  const sendSummary = loadBackgroundForSummaryTest(async (_url, options) => {
    requests.push(JSON.parse(options.body));
    return { ok: true, status: 200, json: async () => ({ summary: `Carry ${requests.length}` }) };
  });
  const conversation = "ChatGPT conversation:\n\nUser: Example\n\nAssistant: quoted";
  const quoted = { platform: "ChatGPT", messages: [{ role: "user", text: "Example\n\nAssistant: quoted" }] };
  const separate = { platform: "ChatGPT", messages: [{ role: "user", text: "Example" }, { role: "assistant", text: "quoted" }] };
  assert.equal((await sendSummary(conversation, null, null, quoted)).summary, "Carry 1");
  assert.equal((await sendSummary(conversation, null, null, quoted)).timing.source, "cache");
  assert.equal((await sendSummary(conversation, null, null, separate)).summary, "Carry 2");
  assert.equal((await sendSummary(conversation)).summary, "Carry 3");
  assert.equal((await sendSummary(JSON.stringify(quoted))).summary, "Carry 4", "Literal JSON in a legacy transcript cannot collide with a structured cache key.");
  assert.deepEqual(requests.slice(0, 2), [quoted, separate]);
  assert.deepEqual(requests[2], { conversation });
});

test("summary cache preserves original result metadata and labels cache hits", async () => {
  let fetchCalls = 0;
  const backendTiming = {
    servedBy: "openrouter",
    provider: "openrouter",
    primaryModel: "inclusionai/ling-3.1-flash",
    model: "inclusionai/ling-3.1-flash",
    modelsTried: ["inclusionai/ling-3.1-flash"],
    mistralModelsTried: [],
    openrouterModelsTried: ["inclusionai/ling-3.1-flash"],
    openrouterMs: 812,
    providerMs: 812,
    fallback: {
      attempted: false,
      used: false,
      servedBy: null,
      model: null,
      reason: null
    },
    usage: { promptTokens: 1200, completionTokens: 240, totalTokens: 1440, cachedTokens: 0 }
  };
  const sendSummary = loadBackgroundForSummaryTest(async () => {
    fetchCalls += 1;
    return {
      ok: true,
      status: 200,
      json: async () => ({ summary: "Cached Context Carry", timing: backendTiming })
    };
  });

  const fresh = await sendSummary("same exact conversation");
  const cached = await sendSummary("same exact conversation");

  assert.equal(fetchCalls, 1);
  assert.equal(fresh.ok, true);
  assert.equal(fresh.timing.source, "backend");
  assert.equal(cached.ok, true);
  assert.equal(cached.summary, "Cached Context Carry");
  assert.equal(cached.timing.source, "cache");
  assert.equal(cached.timing.cacheHit, true);
  assert.equal(cached.timing.summaryMs, 0);
  assert.equal(cached.timing.fetchMs, 0);
  assert.equal(cached.timing.originalSource, "backend");
  assert.equal(cached.timing.originalSummaryMs, fresh.timing.summaryMs);
  assert.deepEqual(JSON.parse(JSON.stringify(cached.timing.backend)), backendTiming);
});

for (const firstReply of ["missing receiver", "no response"]) {
  test(`destination messaging retries after injection: ${firstReply}`, async () => {
    let calls = 0;
    const harness = loadBackgroundForTransferTest({ sendMessageImpl: async () => {
      if (++calls === 1) {
        if (firstReply === "missing receiver") throw new Error("Receiving end does not exist");
        return undefined;
      }
      return { ok: true };
    } });
    const trace = { startedAt: Date.now(), lastAt: null, marks: [] };
    const result = await harness.sendMessageWhenReady(41, { type: firstReply === "no response" ? "CONTEXT_GENERATOR_PING" : "PASTE_CONTEXT" }, 1000, "Claude", trace);
    assert.equal(result.ok, true);
    assert.equal(calls, 2);
    assert.deepEqual(JSON.parse(JSON.stringify(harness.operations.injected)), [{ target: { tabId: 41 }, files: ["transfer-diagnostics.js", "remote-controls.js", "platform-content.js"] }]);
    assert.deepEqual(Array.from(trace.marks, mark => mark.label), ["content script inject attempt", "tab ready/message response after inject"]);
    assert.equal(trace.marks.at(-1).detail.attempts, 1);
  });
}

test("a receiver still mounting after successful injection does not repeatedly reinject", async () => {
  let calls = 0;
  const harness = loadBackgroundForTransferTest({ sendMessageImpl: async () => {
    if (++calls < 4) throw new Error("Receiving end does not exist");
    return { ok: true };
  } });
  const response = await harness.sendMessageWhenReady(41, { type: "PASTE_CONTEXT" }, 1000, "Claude");
  assert.equal(response.ok, true);
  assert.equal(harness.operations.injected.length, 1);
});

test("only the first delivery injection failure survives fresh-tab recovery and retry-trace trimming", async () => {
  const sourceTab = { id: 9, windowId: 1, index: 0, url: "https://chat.deepseek.com/" };
  const browserMessage = 'Cannot access contents of url "https://claude.ai/chat/PRIVATE-ID?token=PRIVATE-SECRET". Extension manifest must request permission to access this host.';
  let injections = 0, freshMessages = 0;
  const worker = loadBackgroundForTransferTest({
    sourceTab, preparedTab: { id: 41, url: "https://claude.ai/new", status: "loading" },
    executeScriptImpl: async ({ target }) => {
      injections++;
      if (target.tabId === 41) throw new Error(browserMessage);
      throw new Error("No frame with id 0");
    },
    sendMessageImpl: async (id, message) => {
      if (message.type !== "PASTE_CONTEXT") return { ok: true };
      if (id === 41 ? injections === 1 : ++freshMessages === 79) await worker.closeTab(id);
      throw new Error("Receiving end does not exist");
    }
  });
  const result = await worker.sendTransfer("claude", 41, false, null, sourceTab);
  assert.equal(result.ok, false);
  assert.equal(result.code, "destination_open_failed");
  assert.equal(result.diagnostics.error_code, "destination_tab_closed");
  assert.equal(result.diagnostics.last_operation, "message_send");
  assert.equal(result.diagnostics.events_truncated, true);
  assert.equal(result.diagnostics.script_injections, 40);
  assert.equal(worker.operations.created.length, 1, "only the existing fallback tab is opened");
  assert.deepEqual(Array.from(result.diagnostics.delivery_events
    .filter(entry => entry.event === "script_inject" && entry.code), entry => entry.code), ["client_not_allowed"]);
  assert.doesNotMatch(JSON.stringify(result.diagnostics), /PRIVATE-ID|PRIVATE-SECRET|Cannot access contents|No frame with id/);
});

test("an unclassified delivery injection error is recorded without its raw message even when paste recovers", async () => {
  let calls = 0;
  const worker = loadBackgroundForTransferTest({
    executeScriptImpl: async () => { throw new Error("PRIVATE unexpected browser message"); },
    sendMessageImpl: async (_id, message) => {
      if (message.type !== "PASTE_CONTEXT" || ++calls === 2) return { ok: true };
      throw new Error("Receiving end does not exist");
    }
  });
  const result = await worker.sendTransfer("claude");
  assert.equal(result.ok, true);
  assert.equal(result.diagnostics.error_code, undefined);
  assert.equal(result.diagnostics.delivery_events.find(entry => entry.event === "script_inject" && entry.code).code, "unknown_error");
  assert.doesNotMatch(JSON.stringify(result.diagnostics), /PRIVATE/);
});

test("destination messaging stops immediately on a non-retryable failure", async () => {
  const harness = loadBackgroundForTransferTest({ sendMessageImpl: async () => { throw new Error("Tab access denied"); } });
  await assert.rejects(harness.sendMessageWhenReady(41, { type: "PASTE_CONTEXT" }, 1000, "Claude"), error => error.code === "paste_unconfirmed");
  assert.equal(harness.operations.sent.length, 1);
  assert.equal(harness.operations.injected.length, 0);
});

test("JSON scripts reinstall in MAIN then isolated on the matching platform tabs", async () => {
  const injections = [];
  loadBackgroundForSummaryTest(async () => {}, { injections, tabs: [
    { id: 1, url: "https://claude.ai/chat/a" },
    { id: 2, url: "https://chatgpt.com/c/b" },
    { id: 3, url: "https://gemini.google.com/app/c" },
    { id: 4, url: "https://grok.com/c/d" },
    { id: 5, url: "https://chat.deepseek.com/a/chat/s/e" }
  ] });
  await new Promise(resolve => setTimeout(resolve, 0));
  const claude = injections.filter(item => item.target.tabId === 1);
  assert.deepEqual(claude.map(item => [...item.files]), [["json-capture-metrics-main.js", "claude-fetch-main.js"], ["transfer-diagnostics.js", "json-capture-metrics.js", "claude-json-capture.js"], ["transfer-diagnostics.js", "remote-controls.js", "platform-content.js"]]);
  assert.equal(claude[0].world, "MAIN");
  const chatgpt = injections.filter(item => item.target.tabId === 2);
  assert.deepEqual(chatgpt.map(item => [...item.files]), [["json-capture-metrics-main.js", "chatgpt-fetch-main.js"], ["transfer-diagnostics.js", "json-capture-metrics.js", "chatgpt-json-capture.js"], ["transfer-diagnostics.js", "remote-controls.js", "platform-content.js"]]);
  assert.equal(chatgpt[0].world, "MAIN");
  for (const id of [3, 4, 5]) {
    const platform = injections.filter(item => item.target.tabId === id);
    assert.deepEqual(platform.map(item => [...item.files]), [["json-capture-metrics-main.js", "network-json-data.js", "network-fetch-main.js"], ["transfer-diagnostics.js", "json-capture-metrics.js", "network-json-capture.js"], ["transfer-diagnostics.js", "remote-controls.js", "platform-content.js"]]);
    assert.equal(platform[0].world, "MAIN");
  }
});

test("ordinary worker wakes do not reinject every AI tab after successful session repair", async () => {
  const tabs = Array.from({ length: 10 }, (_, id) => ({ id: id + 1, url: "https://chatgpt.com/c/" + id }));
  const data = {}, injections = [];
  let scans = 0;
  const ops = { session: { get: async key => ({ [key]: data[key] }), set: async values => Object.assign(data, values) },
    query: async () => { scans++; return tabs; } };
  const wake = async () => {
    loadBackgroundForSummaryTest(async () => {}, { tabs, injections, bootstrapHooks: ops });
    await new Promise(setImmediate);
  };
  await wake();
  assert.equal(injections.length, 30);
  await wake();
  assert.deepEqual([scans, injections.length], [1, 30]);
  ops.install({ reason: "update" });
  await new Promise(setImmediate);
  assert.deepEqual([scans, injections.length], [2, 60]);
});

test("a failed session repair leaves the next worker wake eligible to retry", async () => {
  const tabs = [{ id: 3, url: "https://claude.ai/chat/source" }];
  const data = {}, injections = [];
  const ops = { session: { get: async key => ({ [key]: data[key] }), set: async values => Object.assign(data, values) } };
  for (const injectionError of [true, false, false]) {
    loadBackgroundForSummaryTest(async () => {}, { tabs, injections, injectionError, bootstrapHooks: ops });
    await new Promise(setImmediate);
  }
  assert.equal(injections.length, 6);
});

test("overlapping worker bootstrap and browser startup repair supported open tabs only once", async () => {
  const tabs = ["claude.ai", "chatgpt.com", "gemini.google.com", "grok.com", "chat.deepseek.com", "example.invalid"]
    .map((host, i) => ({ id: i + 1, url: "https://" + host + "/" }));
  let scans = 0, release;
  const held = new Promise(resolve => { release = resolve; });
  const ops = { query: async () => { scans++; return tabs; }, execute: () => held };
  const injections = [];
  loadBackgroundForSummaryTest(async () => {}, { tabs, injections, bootstrapHooks: ops });
  await new Promise(setImmediate);
  assert.equal(injections.length, 5, "Each supported tab's page hook is started; unrelated tabs stay untouched.");
  ops.startup();
  await new Promise(setImmediate);
  release();
  await new Promise(setImmediate);
  assert.deepEqual([scans, injections.length], [2, 15],
    "Both events discover newly opened tabs; overlapping tabs get three ordered injection calls, not six.");
  assert.equal(injections.some(i => i.target.tabId === 6), false);
  for (const tab of tabs.slice(0, 5)) {
    const steps = injections.filter(i => i.target.tabId === tab.id);
    assert.equal(steps[0].world, "MAIN");
    assert.equal(steps.at(-1).files.at(-1), "platform-content.js");
  }
  // A later explicit update must still refresh every supported open tab.
  ops.install({ reason: "update" });
  await new Promise(setImmediate);
  assert.equal(scans, 3);
  assert.equal(injections.length, 30);
});

test("overlapping startup repair retains a second chance for a missing page hook but not for a navigated tab", async () => {
  for (const changed of [false, true]) {
    let release;
    const held = new Promise(resolve => { release = resolve; });
    const tabs = [{ id: 17, url: "https://claude.ai/" }];
    let mainAttempts = 0;
    const ops = { execute: async call => {
      if (call.world === "MAIN" && ++mainAttempts === 1) { await held; throw Error("Page was not yet ready"); }
    } };
    const injections = [];
    loadBackgroundForSummaryTest(async () => {}, { tabs, injections, bootstrapHooks: ops });
    await new Promise(setImmediate);
    ops.install({ reason: "update" });
    await new Promise(setImmediate);
    if (changed) tabs[0].url = "https://claude.ai/chat/different";
    release();
    await new Promise(setImmediate);
    assert.equal(mainAttempts, changed ? 1 : 2);
    assert.equal(injections.length, changed ? 3 : 6);
  }
});

test("a reloaded document at the same URL and a newly opened source each get a full independent repair", async () => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const tabs = [{ id: 1, url: "https://claude.ai/" }];
  const ops = { execute: () => held };
  const injections = [];
  loadBackgroundForSummaryTest(async () => {}, { tabs, injections, bootstrapHooks: ops });
  await new Promise(setImmediate);
  ops.updated(1, { status: "loading" });
  tabs.push({ id: 2, url: "https://chatgpt.com/" });
  ops.startup();
  await new Promise(setImmediate);
  release();
  await new Promise(setImmediate);
  assert.deepEqual(tabs.map(tab => injections.filter(i => i.target.tabId === tab.id).length), [6, 3]);
});

test("a stuck old startup repair never prevents a later repair of the same tab", async () => {
  let now = 0, release;
  class Clock extends Date { static now() { return now; } }
  const held = new Promise(resolve => { release = resolve; });
  let calls = 0;
  const ops = { execute: () => ++calls === 1 ? held : undefined };
  const tabs = [{ id: 17, url: "https://claude.ai/" }], injections = [];
  loadBackgroundForSummaryTest(async () => {}, { tabs, injections, bootstrapHooks: ops, clock: Clock });
  await new Promise(setImmediate);
  now = 20000;
  ops.startup();
  await new Promise(setImmediate);
  assert.equal(injections.length, 4, "Three fresh stages completed even though the old first stage never replied.");
  release(); await new Promise(setImmediate);
  assert.equal(injections.length, 6);
});

test("a failed startup tab query can be repaired by a later lifecycle event", async () => {
  let scans = 0;
  const tabs = [{ id: 17, url: "https://claude.ai/" }];
  const ops = { query: async () => { if (++scans === 1) throw Error("Tabs unavailable"); return tabs; } };
  const injections = [];
  loadBackgroundForSummaryTest(async () => {}, { tabs, injections, bootstrapHooks: ops });
  await new Promise(setImmediate);
  assert.equal(injections.length, 0);
  ops.install({ reason: "install" });
  await new Promise(setImmediate);
  assert.equal(injections.length, 3);
});

test("handoff palette uses USER origin on the sending AI document and removes only its exact CSS", async () => {
  let listener; const cssCalls = [];
  loadBackgroundForSummaryTest(async () => {}, { cssCalls, onMessage: value => { listener = value; } });
  const css = "/* Cap Context handoff test */\n#context-generator-overlay{color:#C8B6E9 !important}";
  for (const host of ["chatgpt.com", "claude.ai", "gemini.google.com", "grok.com", "chat.deepseek.com"]) {
    const sender = { id: "cap-context-test", tab: { id: 7, url: `https://${host}/` }, frameId: 0, documentId: "source-document" };
    const reply = await new Promise(resolve => listener({ type: "PROTECT_HANDOFF_PALETTE", operation: "apply", css, tabId: 999 }, sender, resolve));
    assert.equal(reply.ok, true);
    assert.deepEqual(JSON.parse(JSON.stringify(cssCalls.at(-1))), { operation: "apply", css, origin: "USER", target: { tabId: 7, documentIds: ["source-document"] } });
  }
  const reply = await new Promise(resolve => listener({ type: "PROTECT_HANDOFF_PALETTE", operation: "remove", css },
    { id: "cap-context-test", tab: { id: 7, url: "https://chatgpt.com/" }, frameId: 0 }, resolve));
  assert.equal(reply.ok, true);
  assert.deepEqual(JSON.parse(JSON.stringify(cssCalls.at(-1))), { operation: "remove", css, origin: "USER", target: { tabId: 7, frameIds: [0] } });
});

test("handoff styling rejects untrusted or oversized requests and reports API failure safely", async () => {
  let listener; const cssCalls = [];
  loadBackgroundForSummaryTest(async () => {}, { cssCalls, cssError: true, onMessage: value => { listener = value; } });
  const css = "/* Cap Context handoff test */\n#context-generator-overlay{color:white !important}";
  const message = { type: "PROTECT_HANDOFF_PALETTE", operation: "apply", css };
  const sender = { id: "cap-context-test", tab: { id: 7, url: "https://chatgpt.com/" }, frameId: 0 };
  for (const invalid of [{}, { ...sender, id: "another-extension" }, { ...sender, frameId: 2 }, { ...sender, tab: { id: 7, url: "https://example.com/" } }]) {
    assert.equal((await new Promise(resolve => listener(message, invalid, resolve))).ok, false);
  }
  assert.equal((await new Promise(resolve => listener({ ...message, css: css + " ".repeat(65536) }, sender, resolve))).ok, false);
  assert.equal(cssCalls.length, 0);
  assert.equal((await new Promise(resolve => listener(message, sender, resolve))).ok, false);
});

test("on-demand MAIN installation accepts only matching top-frame sources", async () => {
  let listener;
  const injections = [];
  loadBackgroundForSummaryTest(async () => {}, { injections, onMessage: value => { listener = value; } });
  const cases = [
    { type: "ENSURE_CLAUDE_JSON_HOOK", valid: ["https://claude.ai/chat/a"], wrong: "https://chatgpt.com/c/a",
      files: ["json-capture-metrics-main.js", "claude-fetch-main.js"] },
    { type: "ENSURE_CHATGPT_JSON_HOOK", valid: ["https://chatgpt.com/g/project/c/a"], wrong: "https://claude.ai/chat/a", invalidFrame: "https://chatgpt.com/c/a",
      files: ["json-capture-metrics-main.js", "chatgpt-fetch-main.js"] },
    { type: "ENSURE_NETWORK_JSON_HOOK", valid: ["https://gemini.google.com/app/a", "https://grok.com/c/a", "https://chat.deepseek.com/a/chat/s/a"],
      wrong: "https://chatgpt.com/c/a", invalidFrame: "https://grok.com/c/a", files: ["json-capture-metrics-main.js", "network-json-data.js", "network-fetch-main.js"] }
  ];
  for (const { type, valid, wrong, invalidFrame = valid[0], files } of cases) {
    injections.length = 0;
    const request = sender => new Promise(resolve => listener({ type }, sender, resolve));
    for (const sender of [{}, { tab: { id: 1, url: wrong }, frameId: 0 }, { tab: { id: 1, url: invalidFrame }, frameId: 2 }]) {
      assert.equal((await request(sender)).ok, false, type);
    }
    assert.equal(injections.length, 0, type);
    for (const url of valid) assert.equal((await request({ tab: { id: 1, url }, frameId: 0 })).ok, true, url);
    assert.equal(injections.length, valid.length, type);
    for (const injection of injections) {
      assert.equal(injection.world, "MAIN", type);
      assert.deepEqual([...injection.files], files, type);
    }
  }
});

test("Claude MAIN installation failures are returned without affecting default startup injection", async () => {
  let listener;
  loadBackgroundForSummaryTest(async () => {}, { injectionError: true, onMessage: value => { listener = value; } });
  const reply = await new Promise(resolve => listener({ type: "ENSURE_CLAUDE_JSON_HOOK" }, { tab: { id: 1, url: "https://claude.ai/chat/a" }, frameId: 0 }, resolve));
  assert.equal(reply.ok, false);
});

clockTest("DOM extension survives the old deadline with the same prepared destination and cancellation token", async t => {
  const sourceTab = { id: 9, url: "https://chat.deepseek.com/a/chat/s/source", windowId: 1, index: 0 };
  const h = loadBackgroundForTransferTest({ sourceTab });
  const prepared = await h.prepare("deepseek", sourceTab, Date.now() + 360000);
  const message = { type: "EXTEND_DOM_CAPTURE_DEADLINE", transferId: "transfer-test", deadlineAt: Date.now() + 26 * 60000 };
  const sender = { id: "cap-context-test", frameId: 0, tab: sourceTab };
  for (const bad of [{ ...sender, frameId: 1 }, { ...sender, id: "other" }, { ...sender, tab: { ...sourceTab, id: 10 } }])
    assert.equal(h.message(message, bad).ok, false);
  assert.equal(h.message({ ...message, deadlineAt: Date.now() + 127 * 60000 }, sender).ok, false);
  assert.equal(h.message(message, sender).ok, true);
  t.mock.timers.tick(360001);
  const delivered = await h.sendTransfer("deepseek", prepared.tabId, true, message.deadlineAt, sourceTab);
  assert.equal(delivered.ok, true);
  assert.equal(h.operations.created.length, 1, "Keep the already prepared destination past six minutes.");
  await h.cancel(sourceTab.id);
  assert.equal(h.message({ ...message, deadlineAt: message.deadlineAt + 60000 }, sender).ok, false);
  assert.equal((await h.sendTransfer("deepseek", prepared.tabId, true, message.deadlineAt, sourceTab)).code, "user_cancelled");
});

clockTest("a delayed DOM extension cannot revive an expired transfer", async t => {
  const sourceTab = { id: 9, url: "https://claude.ai/chat/source", windowId: 1, index: 0 };
  const h = loadBackgroundForTransferTest({ sourceTab });
  await h.prepare("deepseek", sourceTab, Date.now() + 100);
  t.mock.timers.tick(101);
  assert.equal(h.message({ type: "EXTEND_DOM_CAPTURE_DEADLINE", transferId: "transfer-test", deadlineAt: Date.now() + 600000 },
    { id: "cap-context-test", frameId: 0, tab: sourceTab }).ok, false);
});
