const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = ["user-notices.js", "summary-request-limits.js", "transfer-diagnostics.js", "background.js"]
  .map(name => fs.readFileSync(path.join(__dirname, "..", "..", "extension", name), "utf8")).join("\n");
const compiledTransferBackground = new vm.Script(`${source}\n;globalThis.__backgroundTestHooks = { getPlatformFromUrl, sendMessageWhenReady };`, {
  filename: "extension/background.js"
});

function loadBackgroundForTransferTest({
  preparedTab,
  sourceTab,
  updateError = false,
  tabUpdateImpl,
  windowUpdateImpl,
  windowGetImpl,
  tabGetImpl,
  sendMessageImpl,
  createTabImpl,
  executeScriptImpl,
  badgeImpl,
  setUninstallURL = async () => {},
  firstCreatedTabId = 100,
  useRealTimers = false,
  noticeStorage = null,
  cryptoImpl = null,
  remoteConfig = null,
  remoteRefresh = null,
  remoteClient = null,
  orbSession = null
} = {}) {
  let messageListener = null;
  let toolbarClickListener = null;
  let tabRemovedListener, tabUpdatedListener, tabActivatedListener, windowFocusChangedListener;
  const lifecycle = {};
  const closedTabs = new Set();
  let nextCreatedTabId = firstCreatedTabId;
  const operations = {
    cancellationOrder: [],
    created: [],
    gotten: [],
    sent: [],
    updated: [],
    injected: [],
    fetched: [],
    removed: [],
    errors: [],
    titles: [],
    badges: []
  };
  const event = { addListener: () => {} };
  const fastSetTimeout = (callback, _delay, ...args) => setTimeout(callback, 0, ...args);
  const sandbox = {
    AbortController,
    Date,
    TextEncoder,
    ...((remoteConfig || remoteClient) ? { CapRemoteControls: {
      ...require("../../extension/remote-controls"),
      create: () => remoteClient || ({ refresh: remoteRefresh || (async () => remoteConfig), current: () => remoteConfig })
    } } : {}),
    crypto: cryptoImpl || require("node:crypto").webcrypto,
    URL,
    clearTimeout,
    console: { debug() {}, error(...args) { operations.errors.push(args); }, log() {}, warn() {} },
    fetch: async (...args) => { operations.fetched.push(args); throw new Error("fetch is not expected in transfer tests"); },
    performance: { now: () => Date.now() },
    setTimeout: useRealTimers ? setTimeout : fastSetTimeout,
    chrome: {
      action: {
        onClicked: { addListener: listener => { toolbarClickListener = listener; } },
        setBadgeBackgroundColor: async () => badgeImpl?.(),
        setBadgeText: async options => { operations.badges.push(options.text); },
        setTitle: async options => { operations.titles.push(options); }
      },
      alarms: {
        clear: async () => true,
        create: () => {},
        onAlarm: { addListener: listener => { lifecycle.alarm = listener; } }
      },
      ...(orbSession ? { contextMenus: orbSession.menus } : {}),
      runtime: {
        id: "cap-context-test",
        get lastError() { return orbSession?.runtime.lastError; },
        setUninstallURL,
        onInstalled: { addListener: listener => { lifecycle.installed = listener; } },
        onStartup: { addListener: listener => { lifecycle.startup = listener; } },
        onMessage: {
          addListener(listener) {
            messageListener = listener;
          }
        }
      },
      scripting: { executeScript: async options => { operations.injected.push(options); return executeScriptImpl?.(options); } },
      storage: {
        ...(orbSession ? { session: orbSession.storage } : {}),
        local: {
          get: async () => noticeStorage || ({}),
          set: async values => { if (noticeStorage) Object.assign(noticeStorage, values); }
        },
        onChanged: event
      },
      tabs: {
        onRemoved: { addListener: listener => { tabRemovedListener = listener; } },
        onUpdated: { addListener: listener => { tabUpdatedListener = listener; } },
        onActivated: { addListener: listener => { tabActivatedListener = listener; } },
        create: async (options) => {
          const tab = { id: nextCreatedTabId++, active: options.active, url: options.url, windowId: options.windowId ?? 1, status: "complete" };
          operations.created.push({ options, tab });
          return createTabImpl ? createTabImpl(tab) : tab;
        },
        remove: async tabId => { operations.cancellationOrder.push("remove"); operations.removed.push(tabId); closedTabs.add(tabId); },
        get: async (tabId) => {
          operations.gotten.push(tabId);
          const override = tabGetImpl?.(tabId);
          if (override !== undefined) return override;
          if (closedTabs.has(tabId)) throw new Error(`No tab with id: ${tabId}`);
          if (sourceTab?.id === tabId) return sourceTab;
          if (preparedTab?.id === tabId) return preparedTab;
          const created = operations.created.find(entry => entry.tab.id === tabId);
          if (created) return created.tab;
          throw new Error(`No tab with id: ${tabId}`);
        },
        query: async () => orbSession?.tabs || [],
        sendMessage: async (tabId, message, options) => {
          if (message.type === "CANCEL_TRANSFER") operations.cancellationOrder.push("notify");
          operations.sent.push({ tabId, message });
          return sendMessageImpl ? sendMessageImpl(tabId, message, options) : { ok: true };
        },
        update: async (tabId, options) => {
          operations.updated.push({ tabId, options });
          if (updateError) throw new Error("No tab with id");
          return tabUpdateImpl ? tabUpdateImpl(tabId, options) : { id: tabId, windowId: 1 };
        }
      },
      windows: {
        update: async (...args) => windowUpdateImpl ? windowUpdateImpl(...args) : ({}),
        get: async (id) => windowGetImpl ? windowGetImpl(id) : ({ focused: false }),
        onFocusChanged: { addListener: listener => { windowFocusChangedListener = listener; } }
      }
    }
  };

  vm.createContext(sandbox);
  compiledTransferBackground.runInContext(sandbox);
  assert.ok(messageListener, "background transfer listener was registered");
  assert.ok(toolbarClickListener, "toolbar listener was registered");

  return {
    operations,
    lifecycle,
    message(message, sender) { let reply; messageListener(message, sender, value => { reply = value; }); return reply; },
    request(message, sender) { return new Promise(resolve => messageListener(message, sender, resolve)); },
    clickToolbar: toolbarClickListener,
    cancel(tabId, sender = {}, options = {}) {
      return new Promise(resolve => messageListener({ type: "CANCEL_TRANSFER", transferId: "transfer-test", ...options },
        { id: "cap-context-test", frameId: 0, tab: { id: tabId }, ...sender }, resolve));
    },
    getPlatformFromUrl: sandbox.__backgroundTestHooks.getPlatformFromUrl,
    sendMessageWhenReady: sandbox.__backgroundTestHooks.sendMessageWhenReady,
    closeTab(tabId, notify = true) { closedTabs.add(tabId); return notify ? tabRemovedListener(tabId) : undefined; },
    changeTabUrl(tabId, url) { return tabUpdatedListener(tabId, { url }); },
    reloadTab(tabId) { return tabUpdatedListener(tabId, { status: "loading" }); },
    activateTab(tabId, windowId) { tabActivatedListener?.({ tabId, windowId }); },
    focusWindow(windowId) { windowFocusChangedListener?.(windowId); },
    prepare(destination, senderTab = null, deadlineAt = null, transferId = "transfer-test") {
      return new Promise(resolve => messageListener(
        { type: "PREPARE_DESTINATION", destination, deadlineAt, transferId },
        { tab: senderTab }, resolve
      ));
    },
    sendTransfer(destination, preparedTabId = null, deferFinalActivation = false, deadlineAt = null, senderTab = null, transferId = "transfer-test", localDirect = false) {
      return new Promise((resolve, reject) => {
        const keepsChannelOpen = messageListener(
          {
            type: "TRANSFER_TO_DESTINATION",
            destination,
            text: "CONTEXT CARRY — READY TO PASTE\nUseful transfer context",
            preparedTabId,
            transferId,
            deferFinalActivation,
            localDirect,
            deadlineAt
          },
          { tab: senderTab },
          resolve
        );
        if (keepsChannelOpen !== true) reject(new Error("transfer listener did not keep the response channel open"));
      });
    },
    revealDestination(destination, tabId, senderTab, deadlineAt = Date.now() + 10000) {
      return new Promise(resolve => messageListener({ type: "REVEAL_DESTINATION_PROGRESS",
        destination, tabId, transferId: "transfer-test", deadlineAt }, { tab: senderTab }, resolve));
    },
    endProgress(tabId, senderTab) {
      return new Promise(resolve => messageListener({ type: "END_DESTINATION_PROGRESS",
        tabId, transferId: "transfer-test" }, { tab: senderTab }, resolve));
    },
    activateDestination(destination, tabId, deadlineAt = null, senderTab = null) {
      return new Promise((resolve, reject) => {
        const keepsChannelOpen = messageListener(
          { type: "ACTIVATE_DESTINATION_TAB", destination, tabId, deadlineAt, transferId: "transfer-test" },
          { tab: senderTab },
          resolve
        );
        if (keepsChannelOpen !== true) reject(new Error("activation listener did not keep the response channel open"));
      });
    }
  };
}

module.exports = { loadBackgroundForTransferTest };
