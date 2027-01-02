if (!globalThis.CapTransferDiagnostics && typeof importScripts === "function") importScripts("transfer-diagnostics.js");
// MV3 must discover worker dependencies during startup, before an event tries
// to use them. Importing a new script lazily from a transfer event can fail.
if (!globalThis.CapLargeTransfer && typeof importScripts === "function") importScripts("large-transfer.js");
if (!globalThis.CapSummaryRequestLimits && typeof importScripts === "function") importScripts("summary-request-limits.js");
if (!globalThis.CapUserNotices && typeof importScripts === "function") importScripts("user-notices.js");
if (!globalThis.CapUserFeedback && typeof importScripts === "function") importScripts("user-feedback.js");
const SUMMARY_BACKEND_URL = "https://context-generator-five.vercel.app/api/summarize";
function localPreviewAuthHeaders(url) {
  const auth = globalThis.CapLocalPreviewAuth;
  try {
    if (auth && new URL(url).origin === auth.origin && auth.origin !== "https://context-generator-five.vercel.app" &&
        Number.isFinite(auth.expiresAt) && Date.now() < auth.expiresAt && typeof auth.token === "string" && auth.token)
      return { "x-vercel-trusted-oidc-idp-token": auth.token };
  } catch {}
  return {};
}
// Opening a page after removal needs no host access. Keep this URL fixed and
// anonymous; never add the form to manifest permissions or content-script matches.
const UNINSTALL_FEEDBACK_URL = "https://docs.google.com/forms/d/e/1FAIpQLSdrKf4ajWa1BVa8Hs3yna2_qafP_RJoOPPytdWQ3HYDXh3aGw/viewform";
const SUMMARY_CLIENT_HEADER = "cap-context-extension/1";
const {
  LEGACY_MAX_CONVERSATION_CHARS: SUMMARY_LEGACY_MAX_CHARS,
  LARGE_CONVERSATION_THRESHOLD: SUMMARY_LARGE_CONVERSATION_THRESHOLD,
  MAX_CONVERSATION_CHARS: SUMMARY_SINGLE_MAX_CHARS,
  MAX_CONVERSATION_BYTES: SUMMARY_MAX_CONVERSATION_BYTES,
  // Keep the serialized body below Vercel's 4.5 MB ceiling. Character count
  // alone cannot bound JSON escaping; never submit a clipped conversation.
  MAX_REQUEST_BYTES: SUMMARY_MAX_REQUEST_BYTES,
  MAX_INFLATED_REQUEST_BYTES, COMPRESSED_PROVIDER_MAX_BYTES, GZIP_CONTENT_TYPE,
  wrappedProviderBytes, fitsSingleProviderRequest
} = globalThis.CapSummaryRequestLimits;
const PLATFORM_CONTENT_SCRIPT = "platform-content.js";
const SOURCE_MESSAGE_TIMEOUT_MS = 12000;
const DESTINATION_MESSAGE_TIMEOUT_MS = 30000;
const MESSAGE_RETRY_INTERVAL_MS = 120;
const CANCELLED_DESTINATION_CLOSE_MS = 1500;
const DESTINATION_WARMUP_TIMEOUT_MS = 9000;
const SUMMARY_BACKEND_TIMEOUT_MS = 320000;
// large-transfer reserves 80s for merging and 65s for delivery. Do not
// spend the whole six-minute transfer waiting for a silent single request.
const SINGLE_FIRST_ANSWER_MS = 180000;
const MULTIPART_RESERVED_MS = 145000;
const SUMMARY_TELEMETRY_WAIT_MS = 1000;
const SUMMARY_SERVICE_WORKER_KEEPALIVE_MS = 25000;
const SUMMARY_CACHE_TTL_MS = 120000;
const SUMMARY_CACHE_MAX_ENTRIES = 8;
const LAST_TRANSFER_STATS_STORAGE_KEY = "context-generator-last-transfer-stats-v1";
const RAW_TRANSCRIPT_RETENTION_MS = 24 * 60 * 60 * 1000;
const RAW_TRANSCRIPT_EXPIRY_ALARM = "expire-latest-run-raw-transcript";
const TELEMETRY_ENDPOINT_URL = "https://context-generator-five.vercel.app/api/telemetry";
// This local-only marker never chooses a URL: only the current explicitly
// configured, matching endpoint pair can send. Older production keys stay valid.
const TELEMETRY_DELIVERY_SCOPE = configuredTelemetryScope();
const FEEDBACK_KEY = "context-generator-summary-feedback-v1";
const FEEDBACK_RETRY_ALARM = "retry-summary-feedback-eligibility";
const FEEDBACK_RETRY_LIMIT = 3;
let feedbackRetryRunning = null;
const TELEMETRY_INSTALL_ID_STORAGE_KEY = "context-generator-install-id-v1";
let userNoticeDelivery = null;
let userFeedbackDelivery = null;
const TELEMETRY_OUTBOX_STORAGE_KEY = "context-generator-telemetry-outbox-v1";
const TELEMETRY_ACTIVE_STORAGE_KEY = "context-generator-active-transfers-v1";
const TELEMETRY_DIAGNOSTICS_STORAGE_KEY = "context-generator-telemetry-diagnostics-v1";
const TELEMETRY_OUTBOX_MAX_ENTRIES = 500;
const TELEMETRY_OUTBOX_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const TELEMETRY_ACTIVE_MAX_AGE_MS = 6 * 60 * 1000;
const TELEMETRY_DIAGNOSTICS_MAX_ENTRIES = 100;
const TELEMETRY_REJECTION_CODES = new Set(["invalid_schema", "invalid_json", "invalid_payload", "invalid_summary_proof",
  "attempt_identity_mismatch", "request_too_large", "unsupported_content_type"]);
const FOLLOW_UP_RETRY_ALARM = "retry-transfer-counts";
const FOLLOW_UP_ALARM = "flush-transfer-counts";
const FOLLOW_UP_FLUSH_DELAY_MS = 3000;
const TELEMETRY_RETRY_ALARM = "retry-transfer-telemetry";
const TELEMETRY_REQUEST_TIMEOUT_MS = 8000;
const TELEMETRY_RETRY_BASE_MS = 30000;
const TELEMETRY_RETRY_MAX_MS = 60 * 60 * 1000;
const TELEMETRY_CONFIG_RETRY_BASE_MS = 5 * 60 * 1000;
const TELEMETRY_MAX_CHARACTER_COUNT = 2147483647;
const TELEMETRY_PLATFORMS = new Set(["claude", "chatgpt", "gemini", "grok", "deepseek"]);
const TELEMETRY_STATUSES = new Set(["started", "succeeded", "failed"]);
// Only serving-route identifiers enter reports; transcript text and attempted
// providers never belong in this field. Keep the catalog aligned with ingress.
// BEGIN GENERATED SUMMARY MODELS — npm run models:sync
const TELEMETRY_REPORTED_MODELS = new Set([
  "local-direct",
  "gemini-3.6-flash",
  "gemini-3.5-flash-lite",
  "gemini-4-hydrogen",
  "ministral-14b-2512",
  "inclusionai/ling-3.1-flash",
  "dots-studio/dots-3-note-preview:free",
  "qwen/qwen3.8-27b:free",
  "google/gemma-4-26b-a4b-it:free",
  "claude-haiku-5.5:free",
  "deepseek-v4.1-flash:free",
  "nvidia/nemotron-3.5-super-vl:free"
]);
// END GENERATED SUMMARY MODELS
const TELEMETRY_MODEL_STAGES = new Set(["summary_completed", "paste_started", "completed"]);
const TELEMETRY_STAGES = new Set([
  "intent_started",
  "capture_started",
  "capture_completed",
  "summary_request_started",
  "summary_response_started",
  "summary_completed",
  "paste_started",
  "completed"
]);
const TELEMETRY_FAILURE_REASONS = new Set([
  "no_conversation",
  "conversation_too_large",
  "capture_failed",
  "summary_rate_limited",
  "summary_service_busy",
  "summary_access_denied",
  "summary_failed",
  "destination_open_failed",
  "paste_failed",
  "extension_reloaded",
  "client_interrupted",
  "user_cancelled",
  "unknown_failure"
]);
const summaryCache = new Map();
const summaryInflight = new Map();
const transferOperations = new Map();
const activeTransferTelemetry = new Map();
const deferredReports = new Map();
const pendingPasteTimers = new Map();
const PENDING_PASTE_REPORT_MS = 10000; // Same threshold as the source Copy offer, independent of its UI.
const preparedSummaryTelemetry = new Map();
const activeTransferSourceTabs = new Map();
const summaryProofs = new Map();
let telemetryInstallIdPromise = null;
let telemetryWorkChain = Promise.resolve();
let telemetryDeliveryChain = Promise.resolve();
let telemetryDeliveryRunning = false;
let telemetryDeliveryRequested = false;
let followUpFlushTimer = null;
const DESTINATIONS = {
  claude: {
    name: "Claude",
    url: "https://claude.ai/",
    // Reveal the native composer before it hydrates and restores its draft.
    focusBeforePaste: true,
    activationSettleMs: 350
  },
  chatgpt: {
    name: "ChatGPT",
    url: "https://chatgpt.com/",
    focusBeforePaste: true,
    activationSettleMs: 350,
    messageTimeoutMs: 45000,
    warmupTimeoutMs: 12000
  },
  gemini: {
    name: "Gemini",
    // Use Gemini's own New chat route, avoiding the root-to-app redirect.
    // Visibility lets the app finish mounting/restoring its native composer.
    url: "https://gemini.google.com/app",
    focusBeforePaste: true,
    activationSettleMs: 350
  },
  grok: {
    name: "Grok",
    url: "https://grok.com/",
    focusBeforePaste: true
  },
  deepseek: {
    name: "DeepSeek",
    url: "https://chat.deepseek.com/"
  }
};
// Keep these rules aligned with manifest host access. Ordinary OpenAI pages are
// not ChatGPT surfaces and must never receive programmatic injection.
const DESTINATION_HOST_RULES = {
  claude: { domains: ["claude.ai"] },
  chatgpt: { domains: ["chatgpt.com"], exact: ["chat.openai.com"] },
  gemini: { exact: ["gemini.google.com"] },
  grok: { exact: ["grok.com"] },
  deepseek: { exact: ["chat.deepseek.com"] }
};
// Only reuse the new-chat surfaces opened by this extension, never a saved chat.
const DESTINATION_LANDING_PATHS = {
  claude: ["/", "/new"], chatgpt: ["/"], gemini: ["/", "/app"],
  grok: ["/", "/chat"], deepseek: ["/", "/a/chat"]
};

const openSourceRepairs = new Map();
chrome.runtime.onInstalled.addListener(initializeBackground);
chrome.runtime.onStartup.addListener(initializeBackground);

chrome.tabs.onRemoved?.addListener((tabId) => {
  openSourceRepairs.delete(tabId);
  // Only losing the source cancels. A closed destination uses fresh-tab recovery
  // once the carry is ready, without discarding capture or provider work.
  for (const operation of transferOperations.values()) {
    if (operation.sourceTabId === tabId) cancelTransferOperation(operation, { sourceTabLost: true });
    else operation.tabIds.delete(tabId);
  }
  return recordUserCancelledTransfersForTab(tabId).catch(() => {});
});

// A failed background paste may reveal its already-open tab only while the
// user has stayed on the source. Remember a switch even if they come back.
chrome.tabs.onActivated?.addListener(({ tabId, windowId }) => {
  for (const operation of transferOperations.values()) {
    const reveal = operation.pasteCheckpoint?.failureReveal;
    if (reveal && (windowId !== reveal.windowId || tabId !== operation.sourceTabId)) reveal.departed = true;
  }
});
chrome.windows?.onFocusChanged?.addListener(windowId => {
  for (const operation of transferOperations.values()) {
    const reveal = operation.pasteCheckpoint?.failureReveal;
    if (reveal && windowId !== reveal.windowId) reveal.departed = true;
  }
});

chrome.tabs.onUpdated?.addListener((tabId, changeInfo) => {
  if (changeInfo.url || changeInfo.status === "loading") openSourceRepairs.delete(tabId);
  if (changeInfo.url) {
    for (const operation of transferOperations.values()) {
      const reveal = operation.pasteCheckpoint?.failureReveal;
      if (reveal?.tabId === tabId && !sameDestinationLanding(reveal.url, changeInfo.url)) reveal.departed = true;
    }
  }
  if (changeInfo.url || changeInfo.status) {
    for (const operation of transferOperations.values()) {
      const landing = operation.closeOnEscape.get(tabId);
      if (!landing) continue;
      // A chat switch or a new load after the prepared document settled
      // gives the tab to the user, even if it returns to the same URL.
      if ((changeInfo.url && changeInfo.url !== "about:blank" && !sameDestinationLanding(landing.url, changeInfo.url))
          || (changeInfo.status === "loading" && landing.loaded)) operation.closeOnEscape.delete(tabId);
      else if (changeInfo.status === "complete") landing.loaded = true;
    }
  }
  if (changeInfo.status !== "loading") {
    // A same-document chat switch need not start a load. Remember a departure
    // even if the user comes back before the pending browser lookup resolves.
    if (changeInfo.url) {
      for (const operation of transferOperations.values()) {
        if (operation.incomingPickerWarmup?.tabId === tabId && changeInfo.url !== DESTINATIONS.chatgpt.url)
          delete operation.incomingPickerWarmup;
        if (operation.sourceTabId === tabId && operation.sourceUrl
            && !sameSourceChat(operation.sourceUrl, changeInfo.url)) {
          // Latch departure even if A comes back before the next pre-write check.
          // Do not abort an in-flight acknowledgement: the draft may already exist.
          operation.sourceChatChanged = true;
          if (operation.preparingSourceUrl) cancelTransferOperation(operation, { sourceTabLost: true });
        }
      }
    }
    return;
  }
  // A new document destroys the source's pending reply/final-report code even
  // though its tab ID survives. Record the observed interruption in the worker.
  const interruptedAt = Date.now();
  for (const operation of transferOperations.values()) {
    const fresh = operation.incomingPickerWarmup;
    if (fresh?.tabId === tabId) {
      if (fresh.sawLoading || (changeInfo.url && changeInfo.url !== DESTINATIONS.chatgpt.url)) delete operation.incomingPickerWarmup;
      else fresh.sawLoading = true;
    }
    if (operation.sourceTabId === tabId) cancelTransferOperation(operation, { sourceTabLost: true });
  }
  return recordInterruptedTransfersForTab(tabId, "client_interrupted", "conversation_changed", interruptedAt).catch(() => {});
});

// Match the source page's conversation identity (origin, path and query).
// Browser-provided URLs are absolute and normalized. A fragment is not a chat change.
function sameSourceChat(expected, observed) {
  return typeof observed === "string" && expected.split("#", 1)[0] === observed.split("#", 1)[0];
}

function createTransferCancelledError() {
  const error = new Error("Transfer cancelled.");
  error.code = "user_cancelled";
  return error;
}

function getTransferOperation(transferId, sourceTab, deadlineAt) {
  // Legacy/internal calls without an owner retain their existing behavior.
  if (!transferId || !Number.isInteger(sourceTab?.id)) return null;
  for (const [id, operation] of transferOperations) {
    if (operation.expiresAt <= Date.now()) transferOperations.delete(id);
  }
  let operation = transferOperations.get(transferId);
  if (!operation) {
    operation = { transferId, sourceTabId: sourceTab.id, sourceUrl: sourceTab.url, sourcePlatform: getPlatformFromUrl(sourceTab.url),
      tabIds: new Set([sourceTab.id]), createdTabIds: new Set(), closeOnEscape: new Map(),
      controller: new AbortController(), deadlineAt, expiresAt: deadlineAt || Date.now() + 360000 };
    transferOperations.set(transferId, operation);
  }
  if (operation.sourceTabId !== sourceTab.id) throw createTransferCancelledError();
  checkTransferOperation(operation);
  return operation;
}

function checkTransferOperation(operation) {
  operation?.controller.signal.throwIfAborted();
  checkTransferDeadline(operation?.deadlineAt);
}

function sameDestinationLanding(opened, observed) {
  try {
    const from = new URL(opened), to = new URL(observed);
    // Claude redirects / to /new. Both represent the same new chat.
    return from.origin === to.origin && from.search === to.search
      && isDestinationLandingUrl(observed, getPlatformFromUrl(opened));
  } catch { return false; }
}

async function closeCancelledDestination(operation, tabId, landing) {
  const deadlineAt = Date.now() + CANCELLED_DESTINATION_CLOSE_MS;
  const stillEligible = tab => operation.closeOnEscape.get(tabId) === landing
    && operation.tabIds.has(tabId) && operation.createdTabIds.has(tabId)
    && operation.verifiedPaste?.tabId !== tabId && operation.unconfirmedPasteTabId !== tabId
    && tab?.status === "complete" && !tab.pendingUrl && !tab.discarded && !tab.frozen
    && sameDestinationLanding(landing.url, tab.url);
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!stillEligible(tab)) return;
    landing.loaded = true;
    const requestId = crypto.randomUUID();
    const request = { transferId: operation.transferId, requestId, url: tab.url, deadlineAt };
    const send = type => sendMessageBeforeDeadline(tabId, { type, ...request }, deadlineAt, "cancelled destination",
      null, { frameId: 0 });
    const reply = await send("CHECK_CANCELLED_DESTINATION_CLOSE");
    if (reply?.ok !== true || reply.transferId !== request.transferId || reply.requestId !== requestId) return;
    const current = await chrome.tabs.get(tabId);
    if (!stillEligible(current) || current.url !== tab.url) return;
    // Only that live document can commit the close. Never remove from a stale
    // browser-side snapshot, or if the browser declines the page's close.
    await send("CLOSE_CANCELLED_DESTINATION");
  } catch { /* Missing page, expired confirmation, or native close: no forced removal. */ }
}

function cancelTransferOperation(operation, { closeDestinations = false, waitForDestinations = false, sourceTabLost = false } = {}) {
  const newlyCancelled = !operation.controller.signal.aborted;
  if (newlyCancelled) {
    clearPendingPasteTimer(operation.transferId);
    // Freeze what this worker knew before abort can produce its own failure reply.
    operation.pasteCutoff = snapshotPasteProgress(operation);
    // Escape cannot prove the state of a tab whose creation is still pending.
    if (closeDestinations) operation.keepLateCreatedTab = true;
    operation.controller.abort(createTransferCancelledError());
  }
  if (waitForDestinations) {
    // Manual takeover keeps tabs open. Acknowledge only after their guards are
    // revoked; aborting the worker alone cannot stop a paste already dispatched.
    return Promise.all([...operation.tabIds].filter(tabId => tabId !== operation.sourceTabId).map(async tabId => {
      try {
        const reply = await sendMessageBeforeDeadline(tabId, { type: "CANCEL_TRANSFER", transferId: operation.transferId }, Date.now() + 3000, "destination cancellation");
        return reply?.ok === true;
      } catch (error) {
        if (/Receiving end does not exist|Could not establish connection/.test(String(error?.message || ""))) return true;
        try { await chrome.tabs.get(tabId); }
        catch (tabError) { return /No tab with id/i.test(String(tabError?.message || "")); }
        return false;
      }
    })).then(results => results.every(Boolean));
  }
  if (newlyCancelled) {
    // Source loss still stops work. Only the settled destination may retain
    // its manual backup, which remains scoped to the current chat.
    const backupTabId = sourceTabLost ? (operation.verifiedPaste?.tabId ?? operation.unconfirmedPasteTabId) : null;
    for (const tabId of operation.tabIds) {
      chrome.tabs.sendMessage(tabId, { type: "CANCEL_TRANSFER", transferId: operation.transferId,
        ...(tabId === backupTabId ? { preservePasteBackup: true } : {}) }).catch(() => {});
    }
  }
  return closeDestinations ? Promise.all(newlyCancelled
    ? [...operation.closeOnEscape].map(([id, landing]) => closeCancelledDestination(operation, id, landing))
    : []) : undefined;
}

function sourceChatDeparted(operation, source) {
  if (!operation?.sourceUrl) return false;
  if (operation.sourceChatChanged || !sameSourceChat(operation.sourceUrl, source?.url)
      || (source?.pendingUrl && !sameSourceChat(operation.sourceUrl, source.pendingUrl))) {
    operation.sourceChatChanged = true;
    return true;
  }
  return false;
}

function checkSourceChatForWrite(operation, source) {
  if (sourceChatDeparted(operation, source)) throw createTransferCancelledError();
}

async function checkTransferSource(operation) {
  checkTransferOperation(operation);
  if (!operation) return;
  let source;
  try { source = await chrome.tabs.get(operation.sourceTabId); }
  catch { cancelTransferOperation(operation, { sourceTabLost: true }); }
  checkTransferOperation(operation);
  if (operation.deliveryStarted && !operation.verifiedPaste) checkSourceChatForWrite(operation, source);
  return source;
}

async function waitForTransferWork(work, operation) {
  if (!operation) return work;
  const signal = operation.controller.signal;
  let onAbort;
  try {
    return await Promise.race([work, new Promise((_, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    })]);
  } finally { signal.removeEventListener("abort", onAbort); }
}

async function checkDestinationTransfer(transferId, sourceTabId) {
  const operation = transferOperations.get(transferId);
  checkTransferOperation(operation);
  if (operation?.unconfirmedPasteTabId) throw createTransferCancelledError();
  // Destination work can survive a worker restart. Recheck the source rather
  // than treating a lost in-memory cancellation token as permission to paste.
  if (!Number.isInteger(sourceTabId) || (operation && operation.sourceTabId !== sourceTabId)) {
    throw createTransferCancelledError();
  }
  let source;
  try { source = await chrome.tabs.get(sourceTabId); }
  catch { throw createTransferCancelledError(); }
  checkTransferOperation(operation);
  if (operation?.unconfirmedPasteTabId) throw createTransferCancelledError();
  if (operation) checkSourceChatForWrite(operation, source);
  else {
    // A restarted worker no longer knows the selected URL. Ask the original
    // active source trace; a tab ID alone does not establish chat ownership.
    const owner = await chrome.tabs.sendMessage(sourceTabId,
      { type: "CHECK_SOURCE_CHAT_OWNER", transferId }, { frameId: 0 }).catch(() => null);
    if (owner?.ownsSourceChat !== true) throw createTransferCancelledError();
  }
}

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local" || !changes[LAST_TRANSFER_STATS_STORAGE_KEY]) return;
  scheduleRawTranscriptExpiry(changes[LAST_TRANSFER_STATS_STORAGE_KEY].newValue || null).catch(() => {
    console.debug("[Context Generator] Raw transcript expiry alarm unavailable; retrying on startup.");
  });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm?.name === RAW_TRANSCRIPT_EXPIRY_ALARM) expireStoredRawTranscript();
  if (alarm?.name === FEEDBACK_RETRY_ALARM) retryFeedbackEligibility();
  if (alarm?.name === TELEMETRY_RETRY_ALARM || alarm?.name === FOLLOW_UP_ALARM || alarm?.name === FOLLOW_UP_RETRY_ALARM) initializeTelemetryDelivery();
});

initializeBackground({ workerWake: true });

function initializeBackground({ workerWake = false } = {}) {
  // Clear only the obsolete minute alarm on upgrade/startup; other alarms still own active work.
  if (!workerWake) chrome.alarms.clear("refresh-cap-context-remote-controls").catch(() => {});
  registerUninstallFeedback();
  injectIntoOpenSupportedTabs(workerWake);
  scheduleStoredRawTranscriptExpiry();
  initializeTelemetryDelivery();
  retryFeedbackEligibility();
}

async function registerUninstallFeedback() {
  try {
    // Initialization also runs on updates so existing installations get the form.
    await chrome.runtime.setUninstallURL(UNINSTALL_FEEDBACK_URL);
  } catch {
    // Optional feedback must never prevent normal extension startup.
    console.debug("[Context Generator] Could not register uninstall feedback.");
  }
}

async function scheduleStoredRawTranscriptExpiry() {
  try {
    const result = await chrome.storage.local.get(LAST_TRANSFER_STATS_STORAGE_KEY);
    await scheduleRawTranscriptExpiry(result?.[LAST_TRANSFER_STATS_STORAGE_KEY] || null);
  } catch (error) {
    console.debug("[Context Generator] Could not schedule raw transcript expiry:", error?.message || error);
  }
}

async function scheduleRawTranscriptExpiry(stats) {
  const expiresAt = getRawTranscriptExpiryEpoch(stats);
  if (!expiresAt) {
    await chrome.alarms.clear(RAW_TRANSCRIPT_EXPIRY_ALARM);
    return;
  }

  if (expiresAt <= Date.now()) {
    await expireStoredRawTranscript();
    return;
  }

  await chrome.alarms.create(RAW_TRANSCRIPT_EXPIRY_ALARM, { when: expiresAt });
}

async function expireStoredRawTranscript() {
  try {
    const result = await chrome.storage.local.get(LAST_TRANSFER_STATS_STORAGE_KEY);
    const stats = result?.[LAST_TRANSFER_STATS_STORAGE_KEY];
    const expiresAt = getRawTranscriptExpiryEpoch(stats);
    if (!expiresAt) return;

    if (expiresAt > Date.now()) {
      await chrome.alarms.create(RAW_TRANSCRIPT_EXPIRY_ALARM, { when: expiresAt });
      return;
    }

    // Preserve the receipt as-is and remove only the sensitive, short-lived payload.
    const retainedStats = { ...stats };
    delete retainedStats.rawScrapedText;
    delete retainedStats.rawScrapedTextExpiresAt;
    await chrome.storage.local.set({ [LAST_TRANSFER_STATS_STORAGE_KEY]: retainedStats });
  } catch (error) {
    console.debug("[Context Generator] Could not expire raw transcript:", error?.message || error);
  }
}

function getRawTranscriptExpiryEpoch(stats) {
  if (!stats || typeof stats.rawScrapedText !== "string" || !stats.rawScrapedText) return null;

  const explicitExpiry = Date.parse(stats.rawScrapedTextExpiresAt || "");
  if (Number.isFinite(explicitExpiry)) return explicitExpiry;

  // Receipts created before expiry metadata existed still receive the same 24-hour limit.
  const completedAt = Date.parse(stats.completedAt || "");
  return Number.isFinite(completedAt) ? completedAt + RAW_TRANSCRIPT_RETENTION_MS : Date.now();
}

// Firefox's built-in switch covers both analytics POSTs and the optional
// identity envelope attached to summary requests. Chromium has no such switch.
async function hasTelemetryConsent() {
  let timer;
  try {
    const optional = chrome.runtime.getManifest?.().browser_specific_settings?.gecko?.data_collection_permissions?.optional;
    if (!optional?.includes("technicalAndInteraction")) return true;
    const permissions = await Promise.race([
      chrome.permissions.getAll(),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), 1000); })
    ]);
    return permissions?.data_collection?.includes("technicalAndInteraction") === true;
  } catch { return false; }
  finally { clearTimeout(timer); }
}

function previewTelemetryScope(scope) {
  return typeof scope === "string" && /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.vercel\.app|127\.0\.0\.1:[0-9]+)$/.test(scope)
    && scope !== "context-generator-five.vercel.app";
}

function configuredTelemetryScope() {
  try {
    const backend = new URL(SUMMARY_BACKEND_URL);
    if (SUMMARY_BACKEND_URL !== `${backend.origin}/api/summarize` || TELEMETRY_ENDPOINT_URL !== `${backend.origin}/api/telemetry`) return null;
    if (backend.origin === "https://context-generator-five.vercel.app") return "production";
    const approvedProtocol = backend.hostname === "127.0.0.1" ? "http:" : "https:";
    if (previewTelemetryScope(backend.host) && backend.protocol === approvedProtocol) return backend.host;
  } catch {}
  return null;
}

function supportedTelemetryScope(scope) {
  return scope === "production" || previewTelemetryScope(scope);
}

function storedTelemetryScope(entry, payload = entry.payload) {
  if (entry.deliveryScope !== undefined) return supportedTelemetryScope(entry.deliveryScope) ? entry.deliveryScope : null;
  // Never guess an issuing deployment for a Hydrogen receipt queued by an
  // earlier preview build with no binding. Normal expiry/capacity still apply.
  return [payload?.model, payload?.reported_model, entry.model, entry.event?.reportedModel]
    .includes("gemini-4-hydrogen") ? null : "production";
}

function telemetryEntryIsCurrent(entry) {
  return TELEMETRY_DELIVERY_SCOPE !== null && storedTelemetryScope(entry) === TELEMETRY_DELIVERY_SCOPE;
}

function activeTelemetryStorageId(attemptId) {
  return previewTelemetryScope(TELEMETRY_DELIVERY_SCOPE) ? `${TELEMETRY_DELIVERY_SCOPE}:${attemptId}` : attemptId;
}

async function clearUnconsentedTelemetry() {
  clearFollowUpFlush();
  for (const timer of deferredReports.values()) clearTimeout(timer);
  deferredReports.clear();
  for (const attemptId of pendingPasteTimers.keys()) clearPendingPasteTimer(attemptId);
  preparedSummaryTelemetry.clear();
  activeTransferTelemetry.clear();
  activeTransferSourceTabs.clear();
  summaryProofs.clear();
  const feedback = (await chrome.storage.local.get(FEEDBACK_KEY).catch(() => ({})))[FEEDBACK_KEY];
  await chrome.storage.local.set({ [TELEMETRY_OUTBOX_STORAGE_KEY]: [], [TELEMETRY_ACTIVE_STORAGE_KEY]: {},
    ...(feedback ? { [FEEDBACK_KEY]: "done" } : {}) });
  if (chrome.storage.session) await chrome.storage.session.set({ [TELEMETRY_ACTIVE_STORAGE_KEY]: {} });
  await chrome.alarms.clear(FOLLOW_UP_ALARM);
  await chrome.alarms.clear(FOLLOW_UP_RETRY_ALARM);
  await chrome.alarms.clear(TELEMETRY_RETRY_ALARM);
  await chrome.alarms.clear(FEEDBACK_RETRY_ALARM);
}

const activeTelemetryRequests = new Set();
chrome.permissions?.onRemoved?.addListener(permissions => {
  if (!permissions.data_collection?.includes("technicalAndInteraction")) return;
  for (const controller of activeTelemetryRequests) controller.abort();
  if (globalThis.CapUserFeedback) void getUserFeedbackDelivery().clear();
  // Include watchers still awaiting their initial consent response.
  void chrome.tabs.query({}).then(tabs => Promise.allSettled(tabs
    .filter(tab => tab.id && getPlatformFromUrl(tab.url))
    .map(tab => chrome.tabs.sendMessage(tab.id, { type: "STOP_FOLLOW_UP_OBSERVATION" }, { frameId: 0 }))))
    .catch(() => {});
  initializeTelemetryDelivery();
});

function clearFollowUpFlush() {
  if (followUpFlushTimer !== null) clearTimeout(followUpFlushTimer);
  followUpFlushTimer = null;
}

function scheduleFollowUpFlush() {
  if (followUpFlushTimer !== null) return;
  // Coalesce rapid durable revisions without moving the first deadline.
  // The browser alarm and startup recovery still cover worker suspension.
  followUpFlushTimer = setTimeout(() => {
    followUpFlushTimer = null;
    initializeTelemetryDelivery();
  }, FOLLOW_UP_FLUSH_DELAY_MS);
}

function initializeTelemetryDelivery() {
  clearFollowUpFlush();
  telemetryDeliveryRequested = true;
  if (telemetryDeliveryRunning) return;
  // The storage chain never waits for a network request. One delivery loop is
  // enough, even while many progress updates arrive during a slow request.
  telemetryDeliveryRunning = true;
  telemetryDeliveryChain = (async () => {
    do {
      telemetryDeliveryRequested = false;
      if (!await hasTelemetryConsent()) {
        await enqueueTelemetryWork(clearUnconsentedTelemetry);
        continue;
      }
      if (TELEMETRY_DELIVERY_SCOPE === null) return;
      let recoveryUnavailable = false;
      await enqueueTelemetryWork(async () => {
        await getOrCreateTelemetryInstallId();
        try {
          const restored = await restoreActiveTransferTelemetry();
          await recoverPendingTransferTelemetry(restored);
        } catch {
          // Active snapshots are recovery aids. Their failure must not stop a
          // healthy local outbox from reaching the database.
          console.warn("cap_context_telemetry", { reason: "active_storage_unavailable" });
          recoveryUnavailable = true;
        }
      });
      await flushTelemetryOutbox();
      if (recoveryUnavailable) await enqueueTelemetryWork(async () => {
        // An empty local queue does not prove that the unreadable fallback is
        // empty. Keep a wakeup even if flushing just cleared the ordinary alarm.
        const diagnostics = await readTelemetryDiagnostics();
        await chrome.alarms.create(TELEMETRY_RETRY_ALARM, {
          when: Math.min(Date.now() + TELEMETRY_CONFIG_RETRY_BASE_MS, currentTelemetryRetry(diagnostics)?.nextAttemptAt || Infinity)
        });
      });
    } while (telemetryDeliveryRequested);
  })().catch(async () => {
    try {
      await chrome.alarms.create(TELEMETRY_RETRY_ALARM, { delayInMinutes: 5 });
    } catch {
      // Reload/shutdown can reject even this fallback with "No SW". The durable
      // outbox and retry timestamp remain available to the next worker startup.
      console.debug("[Context Generator] Telemetry retry alarm unavailable; saved reports retry on startup.");
    }
  }).finally(() => {
    telemetryDeliveryRunning = false;
    if (telemetryDeliveryRequested) initializeTelemetryDelivery();
  });
}

function enqueueTelemetryWork(work) {
  const next = telemetryWorkChain.catch(() => {}).then(work);
  telemetryWorkChain = next.catch(() => {});
  return next;
}

async function recordTransferTelemetry(event, sourceTabId = null) {
  const receivedAt = event?.lastStage === "paste_started" ? Date.now() : null;
  const sanitizedEvent = sanitizeTransferTelemetryEvent(event);
  if (!sanitizedEvent || TELEMETRY_DELIVERY_SCOPE === null) return false;
  if (sanitizedEvent.failureReason === "user_cancelled" && sanitizedEvent.lastStage === "paste_started") {
    const operation = transferOperations.get(sanitizedEvent.attemptId);
    if (operation && operation.sourceTabId === sourceTabId && operation.sourcePlatform === sanitizedEvent.sourcePlatform
        && operation.destinationId === sanitizedEvent.destinationPlatform) {
      // CANCEL_TRANSFER and the source terminal report can arrive in either order.
      const cutoff = operation.pasteCutoff || snapshotPasteProgress(operation);
      if (cutoff) {
        const original = sanitizedEvent.diagnostics || { version: 1 };
        const combined = globalThis.CapTransferDiagnostics?.snapshot({ ...original, ...cutoff,
          ...mergePasteCheckpointEvents(original.delivery_events, cutoff.delivery_events, "delivery_events"),
          ...mergePasteCheckpointEvents(original.paste_events, cutoff.paste_events) });
        if (combined) sanitizedEvent.diagnostics = combined;
      }
    }
  }
  if (!await hasTelemetryConsent()) return false;
  // Once capture has resolved the durable identity, later progress can update
  // its memory snapshot without waiting behind unrelated storage writes.
  updatePreparedSummaryTelemetry(sanitizedEvent);
  return enqueueTelemetryWork(async () => {
    const continuing = deferredReports.has(sanitizedEvent.attemptId) && activeTransferTelemetry.has(sanitizedEvent.attemptId);
    try { if (!continuing) await restoreActiveTransferTelemetry(); }
    catch { console.warn("cap_context_telemetry", { reason: "active_storage_unavailable" }); }
    const known = activeTransferTelemetry.get(sanitizedEvent.attemptId);
    if (known && !sameTransferIdentity(known, sanitizedEvent)) {
      await recordTelemetryDiagnostic("identity_conflict", makeTelemetryPayload(sanitizedEvent, null));
      return false;
    }
    let queuedIdentity;
    try { if (!continuing) queuedIdentity = (await readTelemetryOutbox()).find(entry => telemetryEntryIsCurrent(entry) && entry.payload.attempt_id === sanitizedEvent.attemptId)?.payload; }
    catch { console.warn("cap_context_telemetry", { reason: "outbox_storage_unavailable" }); }
    const mergedEvent = mergeTransferTelemetryEvents(known, {
      ...sanitizedEvent, extensionVersion: queuedIdentity?.extension_version || known?.extensionVersion || chrome.runtime.getManifest?.().version || null
    });
    if (known?.status !== "started" && known?.status && known.status !== sanitizedEvent.status && sanitizedEvent.status !== "started") {
      await recordTelemetryDiagnostic("terminal_conflict", makeTelemetryPayload(sanitizedEvent, null));
    }
    activeTransferTelemetry.set(mergedEvent.attemptId, mergedEvent);
    if (Number.isInteger(sourceTabId)) activeTransferSourceTabs.set(mergedEvent.attemptId, sourceTabId);
    if (mergedEvent.status === "started" && mergedEvent.lastStage === "paste_started" && known?.lastStage !== "paste_started") {
      schedulePendingPasteReport(mergedEvent, activeTransferSourceTabs.get(mergedEvent.attemptId), receivedAt);
    }
    const installId = await getOrCreateTelemetryInstallId();
    const payload = makeTelemetryPayload(mergedEvent, installId);
    updatePreparedSummaryTelemetry(mergedEvent, installId);
    // Intent can arrive before tab preparation, particularly after a reload.
    if (sanitizedEvent.lastStage === "intent_started" && mergedEvent.status === "started" && !continuing) {
      deferTransferReport(mergedEvent.attemptId);
    }
    return queueActiveTransferTelemetry(payload, mergedEvent.attemptId);
  });
}

function clearPendingPasteTimer(id) {
  clearTimeout(pendingPasteTimers.get(id));
  pendingPasteTimers.delete(id);
}

function pendingPasteObserved(diagnostics) {
  return diagnostics?.delivery_events?.some(e => e.event === "paste_verify" && e.code === "paste_unconfirmed");
}

function schedulePendingPasteReport(event, sourceTabId, receivedAt) {
  const id = event.attemptId;
  const ownedOperation = () => {
    const op = transferOperations.get(id);
    return op?.sourceTabId === sourceTabId && op.sourcePlatform === event.sourcePlatform
      && op.destinationId === event.destinationPlatform ? op : null;
  };
  const finished = op => op?.controller.signal.aborted || op?.verifiedPaste || op?.pasteCheckpoint?.events?.some(e => e.event === "paste_complete");
  if (!Number.isInteger(sourceTabId) || pendingPasteTimers.has(id) || finished(ownedOperation())) return;
  // Only the first accepted paste-stage transition arms this one-shot. Neither the
  // source Copy offer nor the destination needs to send a new message.
  const timer = setTimeout(() => {
    enqueueTelemetryWork(async () => {
      const active = activeTransferTelemetry.get(id), op = ownedOperation();
      if (pendingPasteTimers.get(id) !== timer || !active || !sameTransferIdentity(event, active)
          || active.status !== "started" || active.lastStage !== "paste_started" || activeTransferSourceTabs.get(id) !== sourceTabId
          || finished(op) || pendingPasteObserved(active.diagnostics)) return;
      const original = active.diagnostics || { version: 1 }, live = op && snapshotPasteProgress(op);
      const diagnostics = { ...original, ...live,
        ...mergePasteCheckpointEvents(original.delivery_events, live?.delivery_events, "delivery_events"),
        ...mergePasteCheckpointEvents(original.paste_events, live?.paste_events) };
      const contract = globalThis.CapTransferDiagnostics;
      contract?.event(diagnostics, "paste_verify", Date.now() - Date.parse(active.attemptedAt), "delivery_events", "paste_unconfirmed");
      const safe = contract?.snapshot(diagnostics);
      if (!safe) return;
      const updated = { ...active, diagnostics: safe };
      activeTransferTelemetry.set(id, updated);
      const installId = await getOrCreateTelemetryInstallId();
      updatePreparedSummaryTelemetry(updated, installId);
      await queueActiveTransferTelemetry(makeTelemetryPayload(updated, installId), id, false, true);
    }).catch(() => {}).finally(() => {
      if (pendingPasteTimers.get(id) === timer) clearPendingPasteTimer(id);
    });
  }, Math.max(0, PENDING_PASTE_REPORT_MS - (Date.now() - receivedAt)));
  timer.unref?.();
  pendingPasteTimers.set(id, timer);
}

function releaseTransferReport(attemptId) {
  clearPendingPasteTimer(attemptId);
  clearTimeout(deferredReports.get(attemptId));
  deferredReports.delete(attemptId);
}

function deferTransferReport(attemptId) {
  // If the source disappears without a final message, drain progress before
  // session expiry. Worker restart drops the timers and replays pending data.
  const timer = setTimeout(() => {
    if (transferOperations.get(attemptId)?.expiresAt > Date.now()) {
      deferTransferReport(attemptId);
      return;
    }
    releaseTransferReport(attemptId);
    initializeTelemetryDelivery();
  }, TELEMETRY_ACTIVE_MAX_AGE_MS / 2);
  timer.unref?.();
  deferredReports.set(attemptId, timer);
}

async function queueActiveTransferTelemetry(payload, attemptId, receipt = false, pendingPaste = false) {
  if (!await hasTelemetryConsent()) return false;
  if (payload.status !== "started") releaseTransferReport(attemptId);
  // Keep the initial attempt and signed receipts durable across browser exit.
  // Intermediate snapshots need only survive worker restart until paste finishes.
  if (deferredReports.has(attemptId) && payload.last_stage !== "intent_started" && !receipt && !pendingPaste) {
    try {
      await persistActiveTransferTelemetry(attemptId, true, false, true);
      return true;
    } catch { /* Fall back to the durable outbox if session storage fails. */ }
  }
  let queued = false;
  try {
    queued = await appendTelemetryOutbox(payload);
    if (!queued) return false; // A diagnosed identity conflict is not recoverable.
  } catch {
    console.warn("cap_context_telemetry", { reason: "outbox_storage_unavailable" });
  }
  try {
    // Preserve a failed queue append in the existing active store. The pending
    // bit survives worker restart and is cleared only after an outbox commit.
    await persistActiveTransferTelemetry(attemptId, !queued, pendingPaste && !queued);
  } catch (error) {
    console.warn("cap_context_telemetry", { reason: "active_storage_unavailable" });
    if (!queued) throw error;
  } finally { if (pendingPaste || !deferredReports.has(attemptId)) initializeTelemetryDelivery(); }
  return true;
}

async function recoverPendingTransferTelemetry(entries) {
  const installId = await getOrCreateTelemetryInstallId();
  for (const [attemptId, entry] of Object.entries(entries)) {
    const event = activeTransferTelemetry.get(attemptId);
    if (entry?.outboxPending !== true || !event || entry.expiresAt <= Date.now()) continue;
    if (deferredReports.has(attemptId) && event.status === "started" && !entry.pendingPasteReport) continue;
    await appendTelemetryOutbox(makeTelemetryPayload(event, installId));
    // Replaying a committed revision after a crash is safe: server writes are
    // idempotent. Keeping this marker after ordinary delivery would loop forever.
    await persistActiveTransferTelemetry(attemptId, false);
  }
}

function updatePreparedSummaryTelemetry(event, installId = null) {
  const previous = preparedSummaryTelemetry.get(event.attemptId);
  if (!installId && (!previous || previous.expiresAt <= Date.now())) return;
  if (previous && !sameTransferIdentity(previous.event, event)) return;
  preparedSummaryTelemetry.set(event.attemptId, {
    event: previous ? { ...mergeTransferTelemetryEvents(previous.event, event), extensionVersion: event.extensionVersion || previous.event.extensionVersion } : event,
    installId: installId || previous.installId,
    expiresAt: installId ? Math.max(Date.now() + TELEMETRY_ACTIVE_MAX_AGE_MS,
      transferOperations.get(event.attemptId)?.expiresAt || 0) : previous.expiresAt
  });
  while (preparedSummaryTelemetry.size > TELEMETRY_OUTBOX_MAX_ENTRIES) {
    preparedSummaryTelemetry.delete(preparedSummaryTelemetry.keys().next().value);
  }
}

function getPreparedSummaryTelemetry(transferId) {
  const prepared = preparedSummaryTelemetry.get(transferId);
  if (!prepared) return null;
  if (prepared.expiresAt <= Date.now()) {
    preparedSummaryTelemetry.delete(transferId);
    return null;
  }
  return prepared.event.status === "started" ? makeTelemetryPayload(prepared.event, prepared.installId) : null;
}

function sameTransferIdentity(first, second) {
  return first.attemptId === second.attemptId && first.attemptedAt === second.attemptedAt
    && first.sourcePlatform === second.sourcePlatform && first.destinationPlatform === second.destinationPlatform;
}

function mergePasteCheckpointEvents(first = [], second = [], key = "paste_events") {
  if (!first.length && !second.length) return {};
  const records = new Map();
  for (const entry of [...first, ...second]) records.set(`${entry.event}:${entry.at_ms}:${entry.code || ""}`, entry);
  const ordered = [...records.values()].sort((a, b) => a.at_ms - b.at_ms);
  if (ordered.length <= 32) return { [key]: ordered };
  const early = ordered.slice(0, 16);
  const late = ordered.slice(-16);
  const firstInjectionFailure = key === "delivery_events" && ordered.find(entry => entry.event === "script_inject" && entry.code);
  if (firstInjectionFailure && !early.includes(firstInjectionFailure) && !late.includes(firstInjectionFailure)) {
    // Keep the original evidence and newest outcomes if progress and delivery
    // snapshots overlap enough to push the failure into the middle.
    early[early.length - 1] = firstInjectionFailure;
  }
  return { [key]: [...early, ...late], events_truncated: true };
}

function mergeRecoveryDiagnostics(first, second) {
  return {
    ...((first?.recovery_events || second?.recovery_events) ? { version: 1,
      recovery_events: globalThis.CapTransferDiagnostics.mergeRecoveryEvents(first?.recovery_events, second?.recovery_events) } : {}),
    ...((first?.large_summary_requests || second?.large_summary_requests) ? { version: 1,
      large_summary_requests: globalThis.CapTransferDiagnostics.mergeLargeSummaryRequests(first?.large_summary_requests, second?.large_summary_requests) } : {})
  };
}

function mergeTransferTelemetryEvents(previous, next) {
  if (!previous) return next;
  // First terminal outcome wins as a unit: never produce failed + completed.
  if (previous.status !== "started") return {
    ...previous,
    ...(!previous.diagnostics && next.status === previous.status && next.lastStage === previous.lastStage
      && next.failureReason === previous.failureReason && next.diagnostics ? { diagnostics: next.diagnostics } : {}),
    ...((previous.diagnostics?.recovery_events || next.diagnostics?.recovery_events) ? { diagnostics: {
      ...(previous.diagnostics || {}), ...mergeRecoveryDiagnostics(previous.diagnostics, next.diagnostics) } } : {}),
    ...(TELEMETRY_MODEL_STAGES.has(previous.lastStage) && !previous.reportedModel && next.reportedModel
      ? { reportedModel: next.reportedModel } : {})
  };
  const stages = [...TELEMETRY_STAGES];
  return {
    ...next,
    lastStage: next.status === "succeeded" ? "completed"
      : stages.indexOf(previous.lastStage) > stages.indexOf(next.lastStage) ? previous.lastStage : next.lastStage,
    characterCount: next.characterCount ?? previous.characterCount,
    ...((previous.diagnostics || next.diagnostics) ? { diagnostics: {
      ...(previous.diagnostics || {}), ...(next.status !== "started" || stages.indexOf(next.lastStage) >= stages.indexOf(previous.lastStage)
        ? next.diagnostics || {} : {}),
      ...mergePasteCheckpointEvents(previous.diagnostics?.paste_events, next.diagnostics?.paste_events),
      ...mergePasteCheckpointEvents(previous.diagnostics?.delivery_events, next.diagnostics?.delivery_events, "delivery_events"),
      ...mergeRecoveryDiagnostics(previous.diagnostics, next.diagnostics),
      ...((previous.diagnostics?.json_attempts || next.diagnostics?.json_attempts) ? { version: 1,
        json_attempts: globalThis.CapTransferDiagnostics.mergeJsonAttempts(previous.diagnostics?.json_attempts, next.diagnostics?.json_attempts) } : {}),
      ...((previous.diagnostics?.summary_response_failures || next.diagnostics?.summary_response_failures) ? {
        version: 1,
        summary_response_failures: globalThis.CapTransferDiagnostics.mergeSummaryResponseFailures(
          previous.diagnostics?.summary_response_failures, next.diagnostics?.summary_response_failures) } : {}) } } : {}),
    ...(previous.reportedModel || next.reportedModel ? { reportedModel: previous.reportedModel || next.reportedModel } : {})
  };
}

function makeTelemetryPayload(event, installId, confirmation = summaryProofs.get(event.attemptId)) {
  return {
    attempt_id: event.attemptId,
    install_id: installId,
    attempted_at: event.attemptedAt,
    source_platform: event.sourcePlatform,
    destination_platform: event.destinationPlatform,
    character_count: event.characterCount,
    status: event.status,
    last_stage: event.lastStage,
    failure_reason: event.failureReason,
    extension_version: event.extensionVersion || chrome.runtime.getManifest?.().version || null,
    ...(event.diagnostics ? { diagnostics: event.diagnostics } : {}),
    ...(event.completedAt ? { completed_at: event.completedAt } : {}),
    ...(event.reportedModel ? { reported_model: event.reportedModel } : {}),
    ...(confirmation ? confirmation : {})
  };
}

async function restoreActiveTransferTelemetry() {
  const activeStorage = chrome.storage.session || chrome.storage.local;
  const stored = await activeStorage.get(TELEMETRY_ACTIVE_STORAGE_KEY);
  const entries = stored?.[TELEMETRY_ACTIVE_STORAGE_KEY] || {};
  const retained = {}, current = {};
  let releasedProgress = false;
  activeTransferTelemetry.clear();
  activeTransferSourceTabs.clear();
  summaryProofs.clear();
  for (const [key, entry] of Object.entries(entries)) {
    const event = sanitizeTransferTelemetryEvent(entry?.event, false);
    const scope = entry && storedTelemetryScope(entry);
    if (!event || (entry.deliveryScope !== undefined && scope === null)) continue;
    const attemptId = event.attemptId;
    if (key !== (previewTelemetryScope(scope) ? `${scope}:${attemptId}` : attemptId)) continue;
    if (!Number.isFinite(entry.expiresAt) || entry.expiresAt <= Date.now()) {
      if (telemetryEntryIsCurrent(entry) && await recoverExpiredActiveTelemetry(event, entry)) releasedProgress = true;
      continue;
    }
    const confirmation = sanitizeSummaryConfirmation(entry);
    retained[key] = { event, tabId: Number.isInteger(entry.tabId) ? entry.tabId : null, expiresAt: entry.expiresAt,
      ...(entry.outboxPending === true ? { outboxPending: true, ...(entry.pendingPasteReport === true ? { pendingPasteReport: true } : {}),
        ...(entry.deferredProgress === true && event.status === "started" ? { deferredProgress: true } : {}) } : {}),
      ...(entry.deliveryScope !== undefined ? { deliveryScope: scope } : {}), ...(confirmation || {}) };
    if (!telemetryEntryIsCurrent(entry)) continue;
    current[attemptId] = retained[key];
    activeTransferTelemetry.set(attemptId, event);
    if (Number.isInteger(entry.tabId)) activeTransferSourceTabs.set(attemptId, entry.tabId);
    if (confirmation) summaryProofs.set(attemptId, confirmation);
  }
  for (const [attemptId, prepared] of preparedSummaryTelemetry) {
    const restored = activeTransferTelemetry.get(attemptId);
    if (!restored || !sameTransferIdentity(prepared.event, restored)) preparedSummaryTelemetry.delete(attemptId);
    else {
      updatePreparedSummaryTelemetry(restored);
      preparedSummaryTelemetry.get(attemptId).expiresAt = current[attemptId].expiresAt;
    }
  }
  // Normal progress rereads clean records; only expiry/schema cleanup needs a
  // write. Avoid putting unchanged snapshots back on the summary's I/O path.
  if (JSON.stringify(entries) !== JSON.stringify(retained)) {
    await activeStorage.set({ [TELEMETRY_ACTIVE_STORAGE_KEY]: retained });
  }
  if (releasedProgress) initializeTelemetryDelivery();
  return current;
}

async function recoverExpiredActiveTelemetry(event, entry) {
  // Deferred progress can expire between the operation's deadline and its
  // next three-minute release tick (or a worker restart). Allow one bounded
  // recovery window, but never restore an expired attempt as active.
  if (entry.deferredProgress === true && entry.outboxPending === true && event.status === "started"
      && Number.isFinite(entry.expiresAt) && Date.now() < entry.expiresAt + TELEMETRY_ACTIVE_MAX_AGE_MS
      && !(transferOperations.get(event.attemptId)?.expiresAt > Date.now()) && await hasTelemetryConsent()) {
    const installId = await getOrCreateTelemetryInstallId();
    const queued = await appendTelemetryOutbox(makeTelemetryPayload(event, installId, sanitizeSummaryConfirmation(entry) || null));
    // If the append fails, leave the session snapshot for existing retry.
    // An identity conflict, unlike a storage rejection, was already diagnosed.
    releaseTransferReport(event.attemptId);
    return queued;
  }
  await recordActiveTelemetryDrop(event, entry, true);
  return false;
}

async function recordActiveTelemetryDrop(event, entry, expired = false) {
  if (entry.outboxPending === true) {
    const payload = { ...makeTelemetryPayload(event, null), ...(sanitizeSummaryConfirmation(entry) || {}) };
    const priority = telemetryDeliveryPriority(payload);
    await recordTelemetryDiagnostic(`${expired ? "expired" : "overflow"}_${priority === 2 ? "terminal" : priority === 1 ? "confirmation" : "progress"}`,
      payload);
  } else if (event.status === "started") {
    await recordTelemetryDiagnostic("outcome_unknown", makeTelemetryPayload(event, null));
  }
}

async function persistActiveTransferTelemetry(attemptId, outboxPending = null, pendingPaste = false, deferredProgress = false) {
  const activeStorage = chrome.storage.session || chrome.storage.local;
  const stored = await activeStorage.get(TELEMETRY_ACTIVE_STORAGE_KEY);
  const entries = stored?.[TELEMETRY_ACTIVE_STORAGE_KEY] || {};
  const currentEvent = activeTransferTelemetry.get(attemptId);
  const currentSourceTabId = activeTransferSourceTabs.get(attemptId);
  const currentConfirmation = summaryProofs.get(attemptId);
  let releasedProgress = false;
  for (const [key, entry] of Object.entries(entries)) {
    if (entry?.expiresAt > Date.now()) continue;
    const event = sanitizeTransferTelemetryEvent(entry?.event, false);
    if (event && telemetryEntryIsCurrent(entry) && await recoverExpiredActiveTelemetry(event, entry)) releasedProgress = true;
    delete entries[key];
    forgetActiveTelemetryEntry(entry);
  }
  const key = activeTelemetryStorageId(attemptId);
  if (currentEvent) entries[key] = {
    event: currentEvent,
    tabId: currentSourceTabId ?? null,
    expiresAt: Math.max(Date.now() + TELEMETRY_ACTIVE_MAX_AGE_MS, transferOperations.get(attemptId)?.expiresAt || 0),
    ...((outboxPending ?? entries[key]?.outboxPending) === true ? { outboxPending: true,
      ...(pendingPaste || entries[key]?.pendingPasteReport ? { pendingPasteReport: true } : {}),
      ...((deferredProgress || entries[key]?.deferredProgress === true) && currentEvent.status === "started" ? { deferredProgress: true } : {}) } : {}),
    ...(TELEMETRY_DELIVERY_SCOPE ? { deliveryScope: TELEMETRY_DELIVERY_SCOPE } : {}),
    ...(currentConfirmation || {})
  };
  if (currentEvent) activeTransferTelemetry.set(attemptId, currentEvent);
  if (Number.isInteger(currentSourceTabId)) activeTransferSourceTabs.set(attemptId, currentSourceTabId);
  if (currentConfirmation) summaryProofs.set(attemptId, currentConfirmation);
  while (Object.keys(entries).length > TELEMETRY_OUTBOX_MAX_ENTRIES) {
    // Already queued snapshots can be discarded before this store's only copy
    // of an unsent report. Among pending copies, retain outcomes and proofs first.
    const priority = entry => entry.outboxPending === true
      ? 2 + telemetryDeliveryPriority({ status: entry.event?.status, summary_proof: entry.summary_proof })
      : entry.event?.status === "started" ? 1 : 0;
    const oldestId = Object.keys(entries).reduce((selected, id) =>
      selected === null || priority(entries[id]) < priority(entries[selected]) ? id : selected, null);
    const removed = entries[oldestId];
    const removedEvent = sanitizeTransferTelemetryEvent(removed.event, false);
    if (removedEvent && telemetryEntryIsCurrent(removed)) await recordActiveTelemetryDrop(removedEvent, removed);
    delete entries[oldestId];
    forgetActiveTelemetryEntry(removed);
  }
  await activeStorage.set({ [TELEMETRY_ACTIVE_STORAGE_KEY]: entries });
  if (releasedProgress) initializeTelemetryDelivery();
}

function forgetActiveTelemetryEntry(entry) {
  if (!entry?.event || !telemetryEntryIsCurrent(entry)) return;
  const id = entry.event.attemptId;
  releaseTransferReport(id);
  activeTransferTelemetry.delete(id);
  preparedSummaryTelemetry.delete(id);
  activeTransferSourceTabs.delete(id);
  summaryProofs.delete(id);
}

async function recordUserCancelledTransfersForTab(tabId) {
  return recordInterruptedTransfersForTab(tabId, "user_cancelled", "source_tab_closed");
}

async function recordInterruptedTransfersForTab(tabId, failureReason, errorCode, interruptedAt = Infinity) {
  const restored = await enqueueTelemetryWork(async () => {
    try { await restoreActiveTransferTelemetry(); return true; }
    catch {
      console.warn("cap_context_telemetry", { reason: "active_storage_unavailable" });
      return false;
    }
  });
  const work = [];
  for (const [attemptId, sourceTabId] of activeTransferSourceTabs.entries()) {
    if (sourceTabId !== tabId) continue;
    const active = activeTransferTelemetry.get(attemptId);
    if (!active || active.status !== "started") continue;
    if (!restored) {
      // A session read failure must not hide a real tab interruption when this
      // worker still has a live, identity-matched snapshot. Never revive expiry.
      const prepared = preparedSummaryTelemetry.get(attemptId);
      if (!prepared || prepared.expiresAt <= Date.now() || !sameTransferIdentity(prepared.event, active)) continue;
    }
    // Storage work can finish after the new document starts its next transfer.
    // A delayed interruption must never finalize that newer attempt.
    if (Date.parse(active.attemptedAt) > interruptedAt) continue;

    // Tab closure is a user cancellation; document replacement is an observed
    // interruption. Neither tells us whether an unacknowledged paste happened.
    const diagnostics = { ...(active.diagnostics || { version: 1 }), error_code: errorCode,
      error_origin: "background", cancelled: true };
    if (errorCode === "conversation_changed") diagnostics.source_changed = true;
    globalThis.CapTransferDiagnostics?.event(diagnostics, "cancelled", Date.now() - Date.parse(active.attemptedAt), "events", errorCode);
    work.push(recordTransferTelemetry({
      ...active,
      status: "failed",
      failureReason,
      diagnostics
    }, sourceTabId));
  }
  await Promise.all(work);
}

function recordKnownTransferTelemetryStage(attemptId, lastStage) {
  const active = activeTransferTelemetry.get(attemptId);
  if (!active || active.status !== "started" || !TELEMETRY_STAGES.has(lastStage)) return;
  recordTransferTelemetry({
    ...active,
    status: "started",
    lastStage,
    failureReason: null
  }).catch(() => {});
}

function snapshotPasteProgress(operation) {
  const progress = operation.pasteProgress;
  if (!progress?.diagnostics) return null; // A restarted worker cannot claim zero sends.
  const d = progress.diagnostics;
  const snapshot = { version: 1, diagnostics_revision: 4, message_attempts: progress.nativeSends };
  // Keep observations only, not the later abort error, the source's failure site,
  // a local trace mark's tab ID, or any transfer payload. No additional storage work.
  for (const key of ["delivery_events", "paste_events", "events_truncated", "message_reply", "editor_seen", "editor_insert_attempted",
    "editor_text_chars", "paste_attempts", "paste_populated", "paste_stable"]) {
    if (d[key] !== undefined) snapshot[key] = d[key];
  }
  return globalThis.CapTransferDiagnostics?.snapshot(snapshot) || null;
}

function recordDeliveryDiagnostics(attemptId, destinationId, sourceTab, diagnostics) {
  const snapshot = globalThis.CapTransferDiagnostics?.snapshot(diagnostics);
  if (!attemptId || !snapshot || !Number.isInteger(sourceTab?.id)) return;
  // Independent of the reply channel: a source reload must not erase what the
  // worker observed. Optional logging never waits on storage before delivery.
  enqueueTelemetryWork(async () => {
    await restoreActiveTransferTelemetry();
    const active = activeTransferTelemetry.get(attemptId);
    if (active?.status !== "started" || active.destinationPlatform !== destinationId
      || activeTransferSourceTabs.get(attemptId) !== sourceTab.id) return null;
    return { ...active, lastStage: "paste_started", diagnostics: { ...(active.diagnostics || {}), ...snapshot } };
  }).then(event => event && recordTransferTelemetry(event, sourceTab.id)).catch(() => {});
}

function recordPasteCheckpoint(message, sender) {
  const searching = message.checkpoint === "searching";
  const steps = ["received", "editor_found", "insert_started", "insert_blocked", "inserted", "verified"];
  const index = steps.indexOf(message.checkpoint);
  const operation = transferOperations.get(message.transferId);
  const target = operation?.pasteCheckpoint;
  const active = activeTransferTelemetry.get(message.transferId);
  if (sender?.id !== chrome.runtime.id || sender.frameId !== 0 || !Number.isInteger(sender.tab?.id)
      || (index < 0 && !searching) || !target || target.tabId !== sender.tab.id || sender.tab.id === operation.sourceTabId
      || target.destinationId !== message.destination || getPlatformFromUrl(sender.url || sender.tab.url) !== message.destination
      || operation.controller.signal.aborted || operation.expiresAt <= Date.now()
      || active?.status !== "started" || active.destinationPlatform !== message.destination
      || activeTransferSourceTabs.get(message.transferId) !== operation.sourceTabId
      || Object.keys(message).some(key => !["type", "transferId", "destination", "checkpoint", "diagnostics"].includes(key))) return false;
  const safe = globalThis.CapTransferDiagnostics?.validate(message.diagnostics);
  if (!safe || (index >= 1 && index <= 4) && safe.editor_seen !== true || index === 5 && safe.paste_populated !== true
    || index === 2 && safe.editor_insert_attempted !== true || index === 3 && !safe.insertion_blocked_reason) return false;
  // Each dispatched paste has bounded semantic observations. Duplicates and delayed
  // earlier milestones cannot overwrite newer progress or flood the outbox.
  if (searching) {
    const key = JSON.stringify([safe.editor_match_count, safe.editor_ready_count, safe.editor_hidden_count,
      safe.editor_disabled_count, safe.editor_readonly_count, safe.document_ready_state]);
    if (target.lastIndex > 0 || safe.editor_seen !== false || !Number.isInteger(safe.editor_match_count)
      || (target.searchReports || 0) >= 8
      || Date.now() - (target.lastSearchAt ?? -Infinity) < (key === target.lastSearchKey ? 5000 : 1000)) return false;
    target.searchReports = (target.searchReports || 0) + 1;
    target.lastSearchAt = Date.now(); target.lastSearchKey = key;
  } else {
    if (target.seen.has(index) || index < target.lastIndex) return false;
    target.seen.add(index);
    target.lastIndex = index;
  }
  const snapshot = { version: 1, diagnostics_revision: 3, summary_chars: target.textChars };
  const keys = ["document_ready_state", "visibility", "editor_seen", "editor_connected", "editor_kind", "editor_text_chars",
    "composer_wait_ms", "paste_retry_limit_ms", "paste_verify_limit_ms", "paste_stability_ms", "paste_attempts", "editor_remounts",
    "insertion_method", "paste_populated", "paste_stable", "draft_present", "user_handled", "page_load_ms", "destination_message_count",
    "destination_auth_prompt", "destination_loading", "destination_error_prompt", "destination_challenge_prompt", "paste_ms", "insertion_method", "insertion_blocked_reason", "editor_insert_attempted", "editor_retained", "editor_document_focused",
    "editor_match_count", "editor_match_peak", "editor_unmatched_count", "editor_hidden_count", "editor_aria_hidden_count",
    "editor_modal_count", "editor_owned_count", "editor_disabled_count", "editor_readonly_count", "editor_not_editable_count", "editor_ready_count"];
  for (const key of keys) if (safe[key] !== undefined) snapshot[key] = safe[key];
  snapshot.last_operation = searching ? "editor_wait" : ["paste_start", "editor_wait", "editor_insert", "editor_insert", "paste_verify", "paste_complete"][index];
  if (message.checkpoint === "verified") {
    clearPendingPasteTimer(message.transferId);
    // Preserve only this validated readback clue if the final reply is lost.
    // Its original time lets the ordinary final reply dedupe the same event.
    const clipping = safe.paste_events?.find(entry => entry.event === "paste_verify" && entry.code === "paste_unconfirmed");
    if (clipping) target.events.push(clipping);
  }
  target.events.push({ event: snapshot.last_operation,
    at_ms: safe.paste_ms ?? Math.max(0, Date.now() - target.startedAt) });
  snapshot.paste_events = target.events.slice();
  // Keep these observations in the delivery trace before queuing storage, so a
  // lost final paste reply still carries them into the worker's failure report.
  Object.assign(target.trace.diagnostics, snapshot,
    mergePasteCheckpointEvents(target.trace.diagnostics?.paste_events, snapshot.paste_events));
  return recordTransferTelemetry({ ...active, lastStage: "paste_started", diagnostics: {
    ...(active.diagnostics || {}), ...snapshot,
    ...mergePasteCheckpointEvents(active.diagnostics?.paste_events, snapshot.paste_events)
  } }, operation.sourceTabId);
}

async function recordRecoveryCheckpoint(message, sender) {
  if (sender?.id !== chrome.runtime.id || sender.frameId !== 0 || !Number.isInteger(sender.tab?.id)
      || !isUuid(message.transferId)
      || Object.keys(message).some(key => !["type", "transferId", "destination", "checkpoint", "surface", "method", "stopConfirmed", "reason", "cause"].includes(key))
      || message.stopConfirmed !== undefined && typeof message.stopConfirmed !== "boolean") return false;
  const event = await enqueueTelemetryWork(async () => {
    await restoreActiveTransferTelemetry();
    const active = activeTransferTelemetry.get(message.transferId);
    const sourceTabId = activeTransferSourceTabs.get(message.transferId);
    if (!active || active.destinationPlatform !== message.destination || !Number.isInteger(sourceTabId)) return null;
    const platform = getPlatformFromUrl(sender.url || sender.tab.url);
    const operation = transferOperations.get(message.transferId);
    const side = sender.tab.id === sourceTabId && platform === active.sourcePlatform ? "source"
      : operation?.sourceTabId === sourceTabId && operation.tabIds.has(sender.tab.id)
        && platform === active.destinationPlatform ? "destination" : null;
    if (!side) return null;
    const observation = globalThis.CapTransferDiagnostics.validateRecoveryEvent({ event: message.checkpoint, surface: message.surface, side,
      at_ms: Math.max(0, Math.min(2147483647, Date.now() - Date.parse(active.attemptedAt))),
      ...(message.reason !== undefined ? { reason: message.reason } : {}), ...(message.cause !== undefined ? { cause: message.cause } : {}),
      ...(message.method !== undefined ? { method: message.method } : {}),
      ...(message.stopConfirmed !== undefined ? { stop_confirmed: message.stopConfirmed } : {}) });
    if (!observation) return null;
    const previous = active.diagnostics?.recovery_events || [];
    const recovery_events = globalThis.CapTransferDiagnostics.mergeRecoveryEvents(previous, [observation]);
    if (JSON.stringify(previous) === JSON.stringify(recovery_events)) return null;
    // Only this bounded append-only trail may enrich a terminal client report.
    // Clipboard recovery never rewrites the original delivery or counting facts.
    return { ...active, diagnostics: { ...(active.diagnostics || { version: 1 }), recovery_events } };
  });
  return event ? recordTransferTelemetry(event, activeTransferSourceTabs.get(message.transferId)) : false;
}

function sanitizeTransferTelemetryEvent(event, captureCompletionTime = true) {
  if (!event || typeof event !== "object") return null;
  if (!isUuid(event.attemptId)) return null;
  if (!TELEMETRY_PLATFORMS.has(event.sourcePlatform)) return null;
  if (!TELEMETRY_PLATFORMS.has(event.destinationPlatform)) return null;
  if (!TELEMETRY_STATUSES.has(event.status)) return null;
  if (!TELEMETRY_STAGES.has(event.lastStage)) return null;
  if (event.status === "succeeded" && event.lastStage !== "completed") return null;
  if (event.status !== "succeeded" && event.lastStage === "completed") return null;
  if (event.reportedModel !== undefined && (!TELEMETRY_REPORTED_MODELS.has(event.reportedModel)
    || !TELEMETRY_MODEL_STAGES.has(event.lastStage))) return null;
  const diagnostics = event.diagnostics === undefined ? undefined : globalThis.CapTransferDiagnostics?.validate(event.diagnostics);
  if (event.diagnostics !== undefined && !diagnostics) return null;

  const attemptedAtEpoch = Date.parse(event.attemptedAt || "");
  if (!Number.isFinite(attemptedAtEpoch)) return null;

  const characterCount = event.characterCount === null || event.characterCount === undefined
    ? null
    : Number(event.characterCount);
  if (characterCount !== null && (!Number.isInteger(characterCount) || characterCount < 0 || characterCount > TELEMETRY_MAX_CHARACTER_COUNT)) {
    return null;
  }

  const failureReason = event.status === "failed" ? event.failureReason : null;
  if (event.status === "failed" && !TELEMETRY_FAILURE_REASONS.has(failureReason)) return null;

  return {
    attemptId: event.attemptId,
    attemptedAt: new Date(attemptedAtEpoch).toISOString(),
    sourcePlatform: event.sourcePlatform,
    destinationPlatform: event.destinationPlatform,
    characterCount,
    status: event.status,
    lastStage: event.lastStage,
    failureReason,
    ...(diagnostics ? { diagnostics } : {}),
    ...(event.reportedModel ? { reportedModel: event.reportedModel } : {}),
    ...(!captureCompletionTime && typeof event.extensionVersion === "string" && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(event.extensionVersion)
      ? { extensionVersion: event.extensionVersion } : {}),
    ...(event.status !== "started" && (event.completedAt || captureCompletionTime)
      ? { completedAt: Number.isFinite(Date.parse(event.completedAt || ""))
        ? new Date(event.completedAt).toISOString() : new Date().toISOString() } : {})
  };
}

function getUserNoticeDelivery() {
  userNoticeDelivery ||= globalThis.CapUserNotices.create({ chrome,
    endpoint: () => new URL("/api/user-notices", SUMMARY_BACKEND_URL).href,
    headers: localPreviewAuthHeaders, hasConsent: hasTelemetryConsent });
  return userNoticeDelivery;
}

function getUserFeedbackDelivery() {
  userFeedbackDelivery ||= globalThis.CapUserFeedback.createDelivery({ chrome,
    endpoint: () => new URL("/api/user-feedback", SUMMARY_BACKEND_URL).href,
    headers: localPreviewAuthHeaders, hasConsent: hasTelemetryConsent });
  return userFeedbackDelivery;
}

async function getOrCreateTelemetryInstallId() {
  if (telemetryInstallIdPromise) return telemetryInstallIdPromise;

  telemetryInstallIdPromise = (async () => {
    const stored = await chrome.storage.local.get(TELEMETRY_INSTALL_ID_STORAGE_KEY);
    const existing = stored?.[TELEMETRY_INSTALL_ID_STORAGE_KEY];
    if (isUuid(existing)) return existing;

    const installId = crypto.randomUUID();
    await chrome.storage.local.set({ [TELEMETRY_INSTALL_ID_STORAGE_KEY]: installId });
    return installId;
  })();

  try {
    return await telemetryInstallIdPromise;
  } catch (error) {
    telemetryInstallIdPromise = null;
    throw error;
  }
}

// This function is called only on the storage chain. Legacy entries without
// queuedAt get their retention clock on upgrade, preserving existing reports.
async function readTelemetryOutbox() {
  const stored = await chrome.storage.local.get(TELEMETRY_OUTBOX_STORAGE_KEY);
  const entries = Array.isArray(stored?.[TELEMETRY_OUTBOX_STORAGE_KEY])
    ? stored[TELEMETRY_OUTBOX_STORAGE_KEY]
    : [];
  const retained = await compactTelemetryOutbox(entries);
  if (JSON.stringify(entries) !== JSON.stringify(retained)) {
    await chrome.storage.local.set({ [TELEMETRY_OUTBOX_STORAGE_KEY]: retained });
  }
  return retained;
}

async function compactTelemetryOutbox(entries) {
  const retained = [];
  for (const entry of entries) {
    const payload = sanitizeStoredTelemetryPayload(entry?.payload);
    if (!entry?.deliveryId || typeof entry.deliveryId !== "string" || !payload
      || (entry.deliveryScope !== undefined && !supportedTelemetryScope(entry.deliveryScope))) {
      await recordTelemetryDiagnostic("quarantined_local", entry?.payload);
      continue;
    }
    const queuedAt = Number.isFinite(entry.queuedAt) ? entry.queuedAt : Date.now();
    if (queuedAt <= Date.now() - TELEMETRY_OUTBOX_MAX_AGE_MS) {
      await recordTelemetryDiagnostic(payload.rating !== undefined ? "expired_rating" : payload.follow_up_count !== undefined ? "expired_count" : payload.status === "started" ? "expired_progress" : "expired_terminal", payload);
      continue;
    }
    const scope = storedTelemetryScope(entry, payload);
    const revision = { deliveryId: entry.deliveryId, payload, queuedAt,
      ...((payload.follow_up_count !== undefined || payload.rating !== undefined) && Number.isFinite(entry.countRetryAt)
        ? { countRetryAt: Math.min(entry.countRetryAt, Date.now() + TELEMETRY_RETRY_MAX_MS) } : {}),
      ...(payload.follow_up_count !== undefined && Number.isFinite(entry.countRetryAt)
        && Number.isInteger(entry.countRetryFailures) && entry.countRetryFailures >= 1 && entry.countRetryFailures <= 12
        ? { countRetryFailures: entry.countRetryFailures } : {}),
      ...(entry.deliveryScope !== undefined ? { deliveryScope: scope } : {}) };
    const previousIndex = retained.findIndex(item => sameReport(item.payload, payload)
      && storedTelemetryScope(item) === scope);
    if (previousIndex !== -1 && samePayloadIdentity(retained[previousIndex].payload, payload)) {
      const previous = retained[previousIndex];
      // Composing a previously bound proof with an older production
      // terminal revision must not yield an unbound Hydrogen receipt.
      const deliveryScope = revision.deliveryScope ?? previous.deliveryScope;
      retained[previousIndex] = {
        ...revision, ...(deliveryScope ? { deliveryScope } : {}),
        // A newer/higher count revision must not erase a prior transport
        // backoff. Same scoped identity only; ratings keep their own policy.
        ...(payload.follow_up_count !== undefined && (Number.isFinite(previous.countRetryAt) || Number.isFinite(revision.countRetryAt))
          ? { countRetryAt: Math.max(previous.countRetryAt ?? 0, revision.countRetryAt ?? 0),
            countRetryFailures: Math.max(previous.countRetryFailures ?? (Number.isFinite(previous.countRetryAt) ? 1 : 0),
              revision.countRetryFailures ?? (Number.isFinite(revision.countRetryAt) ? 1 : 0)) } : {}),
        payload: mergeTelemetryPayloads(previous.payload, payload), queuedAt: Math.min(previous.queuedAt, queuedAt)
      };
    } else retained.push(revision);
  }
  while (retained.length > TELEMETRY_OUTBOX_MAX_ENTRIES) {
    const countIndex = retained.findIndex(entry => telemetryDeliveryPriority(entry.payload) < 0);
    const progressIndex = retained.findIndex(entry => telemetryDeliveryPriority(entry.payload) === 0);
    const confirmationIndex = retained.findIndex(entry => telemetryDeliveryPriority(entry.payload) === 1);
    const removed = retained.splice(countIndex !== -1 ? countIndex : progressIndex !== -1 ? progressIndex : confirmationIndex !== -1 ? confirmationIndex : 0, 1)[0];
    await recordTelemetryDiagnostic(removed.payload.rating !== undefined ? "overflow_rating" : removed.payload.follow_up_count !== undefined ? "overflow_count" : removed.payload.status !== "started" ? "overflow_terminal"
      : removed.payload.summary_proof ? "overflow_confirmation" : "overflow_progress", removed.payload);
  }
  return retained;
}

async function appendTelemetryOutbox(payload, feedbackState = "done") {
  const outbox = await readTelemetryOutbox();
  const previousIndex = outbox.findIndex(entry => telemetryEntryIsCurrent(entry) && sameReport(entry.payload, payload));
  if (previousIndex !== -1 && !samePayloadIdentity(outbox[previousIndex].payload, payload)) {
    await recordTelemetryDiagnostic("identity_conflict", payload);
    return false;
  }
  const previous = previousIndex === -1 ? null : outbox[previousIndex];
  const mergedPayload = previous ? mergeTelemetryPayloads(previous.payload, payload) : payload;
  if (previous && JSON.stringify(previous.payload) === JSON.stringify(mergedPayload)) return true;
  const entry = {
    // A revision gets a new delivery ID so an in-flight acknowledgement cannot
    // remove a newer terminal report or proof appended during its request.
    deliveryId: crypto.randomUUID(),
    payload: mergedPayload,
    queuedAt: previous?.queuedAt ?? Date.now(),
    ...(previous?.countRetryAt ? { countRetryAt: previous.countRetryAt } : {}),
    ...(previous?.countRetryFailures ? { countRetryFailures: previous.countRetryFailures } : {}),
    ...(TELEMETRY_DELIVERY_SCOPE ? { deliveryScope: TELEMETRY_DELIVERY_SCOPE } : {})
  };
  if (previousIndex === -1) outbox.push(entry);
  else outbox[previousIndex] = entry;
  // Validate/prune the new snapshot before its one durable commit. A worker
  // stopping after this write must never leave an oversized or unsanitized queue.
  const retained = await compactTelemetryOutbox(outbox);
  const updates = { [TELEMETRY_OUTBOX_STORAGE_KEY]: retained };
  // Commit the first candidate with its success, before any tab or worker can restart.
  if (mergedPayload.status === "succeeded" && !(await chrome.storage.local.get(FEEDBACK_KEY))[FEEDBACK_KEY]) {
    updates[FEEDBACK_KEY] = { attempt: payload.attempt_id, scope: TELEMETRY_DELIVERY_SCOPE };
  }
  if (payload.rating !== undefined) updates[FEEDBACK_KEY] = feedbackState;
  await chrome.storage.local.set(updates);
  return true;
}

async function flushTelemetryOutbox() {
  while (true) {
    const next = await enqueueTelemetryWork(async () => {
      // Another transfer may finish while this one is still pasting.
      const scoped = (await readTelemetryOutbox()).filter(telemetryEntryIsCurrent);
      // Back off a failed count on its own revision. A missing transfer or
      // unavailable count RPC must not hold receipts or other attempts.
      const wake = Math.min(...scoped.map(entry => entry.countRetryAt).filter(at => at > Date.now()));
      if (Number.isFinite(wake)) await chrome.alarms.create(FOLLOW_UP_RETRY_ALARM, { when: wake });
      const outbox = scoped.filter(entry => !(entry.countRetryAt > Date.now())
        && ((entry.payload.status !== "started" && entry.payload.follow_up_count === undefined) || !deferredReports.has(entry.payload.attempt_id)
          || (entry.payload.last_stage === "paste_started" && pendingPasteObserved(entry.payload.diagnostics))));
      const diagnostics = await readTelemetryDiagnostics();
      if (!outbox.length) return null;
      const retry = currentTelemetryRetry(diagnostics);
      if (retry?.nextAttemptAt > Date.now()) {
        await chrome.alarms.create(TELEMETRY_RETRY_ALARM, { when: retry.nextAttemptAt });
        return false;
      }
      if (retry?.lastAttemptId) {
        // Spend the already-due retry on the next transfer, not always the
        // same head. Counts/ratings must not jump ahead of their transfer.
        const transfers = outbox.filter(entry => telemetryDeliveryPriority(entry.payload) >= 0);
        const last = transfers.findIndex(entry => entry.payload.attempt_id === retry.lastAttemptId);
        if (last !== -1) return transfers[(last + 1) % transfers.length];
      }
      return outbox.reduce((selected, entry) => !selected || telemetryDeliveryPriority(entry.payload) > telemetryDeliveryPriority(selected.payload)
        ? entry : selected, null);
    });
    if (next === false) return;
    if (!next) {
      await chrome.alarms.clear(TELEMETRY_RETRY_ALARM);
      return;
    }

    const result = await deliverTelemetryPayload(next.payload);
    if (result.kind === "suppressed") {
      await enqueueTelemetryWork(clearUnconsentedTelemetry);
      return;
    }
    if (result.kind === "retry" || result.kind === "configuration") {
      if (next.payload.follow_up_count !== undefined || next.payload.rating !== undefined) {
        await enqueueTelemetryWork(async () => {
          const entries = await readTelemetryOutbox();
          let entry = entries.find(item => item.deliveryId === next.deliveryId && telemetryEntryIsCurrent(item));
          // A failed request can be superseded while it is in flight. Apply
          // its backoff to the newer numeric total for the SAME identity;
          // do not replay the old value or ignore a server Retry-After.
          if (!entry && next.payload.follow_up_count !== undefined) {
            entry = entries.find(item => telemetryEntryIsCurrent(item) && sameReport(item.payload, next.payload)
              && samePayloadIdentity(item.payload, next.payload) && item.payload.follow_up_count >= next.payload.follow_up_count);
          }
          if (!entry) return;
          if (next.payload.follow_up_count !== undefined) {
            // Legacy entries with a pending retry already failed at least once.
            const failures = Math.min(12, (entry.countRetryFailures ?? (Number.isFinite(entry.countRetryAt) ? 1 : 0)) + 1);
            const base = result.kind === "configuration" ? TELEMETRY_CONFIG_RETRY_BASE_MS : TELEMETRY_RETRY_BASE_MS;
            const exponential = Math.min(TELEMETRY_RETRY_MAX_MS, base * 2 ** (failures - 1));
            const delay = Math.min(TELEMETRY_RETRY_MAX_MS, Math.max(base,
              Math.round(exponential * (0.75 + Math.random() * 0.5)), result.retryAfterMs || 0));
            entry.countRetryAt = Math.max(entry.countRetryAt ?? 0, Date.now() + delay);
            entry.countRetryFailures = failures;
          } else {
            // Rating delivery and its existing rollback/configuration delay
            // are independent of the count retry policy.
            entry.countRetryAt = Date.now() + Math.max(TELEMETRY_CONFIG_RETRY_BASE_MS, result.retryAfterMs || 0);
          }
          await chrome.storage.local.set({ [TELEMETRY_OUTBOX_STORAGE_KEY]: entries });
          await chrome.alarms.create(FOLLOW_UP_RETRY_ALARM, { when: entry.countRetryAt });
          if (next.payload.follow_up_count !== undefined) {
            // Schedule the durable retry before optional, bounded diagnostics.
            await recordTelemetryDiagnostic("count_retry", next.payload, { ...result,
              countRetryAt: entry.countRetryAt, countRetryFailures: entry.countRetryFailures }).catch(() => {});
          }
        });
        continue;
      }
      await enqueueTelemetryWork(() => scheduleTelemetryRetry(result, next.payload.attempt_id));
      return;
    }

    await enqueueTelemetryWork(async () => {
      const currentOutbox = await readTelemetryOutbox();
      const updates = {
        [TELEMETRY_OUTBOX_STORAGE_KEY]: currentOutbox.filter(entry => !telemetryEntryIsCurrent(entry) || entry.deliveryId !== next.deliveryId)
      };
      if (next.payload.status === "succeeded") {
        const state = (await chrome.storage.local.get(FEEDBACK_KEY))[FEEDBACK_KEY];
        if (state?.attempt === next.payload.attempt_id && state.scope === TELEMETRY_DELIVERY_SCOPE
            && !state.ready && state.claimed === undefined) {
          if (typeof result.eligible === "boolean") {
            updates[FEEDBACK_KEY] = confirmedFeedbackState(state, result.eligible);
          } else if (result.kind === "delivered" && !Number.isInteger(state.retries)) {
            // A committed transfer can lack the optional eligibility response.
            // Do not erase its one-time feedback candidate on an unknown result.
            updates[FEEDBACK_KEY] = { ...state, retryInstall: next.payload.install_id,
              retries: 0, retryAt: Date.now() + TELEMETRY_RETRY_BASE_MS };
          } else if (result.kind === "quarantined") updates[FEEDBACK_KEY] = "done";
        }
      }
      if (result.kind === "quarantined") {
        // Preserve the bounded rejection evidence in the same commit that drops
        // the report, even if the worker stops immediately after the write.
        const diagnostics = await readTelemetryDiagnostics();
        appendTelemetryDiagnostic(diagnostics, "quarantined_remote", next.payload, result);
        if (currentTelemetryRetry(diagnostics)) delete diagnostics.retry;
        updates[TELEMETRY_DIAGNOSTICS_STORAGE_KEY] = diagnostics;
        await chrome.storage.local.set(updates);
        return;
      }
      await chrome.storage.local.set(updates);
      if (updates[FEEDBACK_KEY]?.retryAt) await chrome.alarms.create(FEEDBACK_RETRY_ALARM, { when: updates[FEEDBACK_KEY].retryAt });
      await recordTelemetryDiagnostic("delivered", next.payload, result);
      const diagnostics = await readTelemetryDiagnostics();
      if (currentTelemetryRetry(diagnostics)) delete diagnostics.retry;
      await chrome.storage.local.set({ [TELEMETRY_DIAGNOSTICS_STORAGE_KEY]: diagnostics });
    });
  }
}

// A count has its own revision. It must never replace a terminal report or
// receipt, and the transfer must reach the recorder before its count.
function sameReport(a, b) {
  return a.attempt_id === b.attempt_id && (a.rating === undefined) === (b.rating === undefined)
    && (a.follow_up_count === undefined) === (b.follow_up_count === undefined);
}

function telemetryDeliveryPriority(payload) {
  if (payload.follow_up_count !== undefined || payload.rating !== undefined) return -1;
  return payload.status !== "started" ? 2 : payload.summary_proof ? 1 : 0;
}

function samePayloadIdentity(first, second) {
  return first.attempt_id === second.attempt_id && first.install_id === second.install_id
    && first.attempted_at === second.attempted_at && first.source_platform === second.source_platform
    && first.destination_platform === second.destination_platform;
}

function mergeTelemetryPayloads(previous, next) {
  // Preserve an offline star click. Only a matching reasons submission may
  // enrich it, with a new delivery ID so an earlier response cannot erase it.
  if (next.rating !== undefined) return previous.rating === next.rating && !previous.reasons && next.reasons ? next : previous;
  if (next.follow_up_count !== undefined) return previous.follow_up_count > next.follow_up_count ? previous : next;
  const terminal = previous.status !== "started";
  const stages = [...TELEMETRY_STAGES];
  const previousProof = sanitizeSummaryConfirmation(previous);
  const nextProof = sanitizeSummaryConfirmation(next);
  // Upgrade legacy receipts, but retain the first attribution at the same
  // version so retries cannot switch the model of an already completed run.
  const proofVersion = proof => proof?.model ? 3 : proof?.summary_confirmed_at ? 2 : 1;
  const useNextProof = nextProof && (!previousProof || proofVersion(nextProof) > proofVersion(previousProof));
  const proof = useNextProof ? nextProof : previousProof;
  const merged = {
    ...next,
    status: terminal ? previous.status : next.status,
    last_stage: terminal ? previous.last_stage : next.status === "succeeded" ? "completed"
      : stages.indexOf(previous.last_stage) > stages.indexOf(next.last_stage) ? previous.last_stage : next.last_stage,
    failure_reason: terminal ? previous.failure_reason : next.failure_reason,
    ...((previous.diagnostics || next.diagnostics) ? { diagnostics: terminal
      ? (previous.diagnostics?.recovery_events || next.diagnostics?.recovery_events
        ? { ...(previous.diagnostics || { version: 1 }), ...mergeRecoveryDiagnostics(previous.diagnostics, next.diagnostics) }
        : previous.diagnostics || (next.status === previous.status && next.last_stage === previous.last_stage && next.failure_reason === previous.failure_reason ? next.diagnostics : undefined))
      : { ...(previous.diagnostics || {}), ...(next.status !== "started" || stages.indexOf(next.last_stage) >= stages.indexOf(previous.last_stage) ? next.diagnostics || {} : {}),
        ...mergePasteCheckpointEvents(previous.diagnostics?.paste_events, next.diagnostics?.paste_events),
        ...mergePasteCheckpointEvents(previous.diagnostics?.delivery_events, next.diagnostics?.delivery_events, "delivery_events"),
        ...mergeRecoveryDiagnostics(previous.diagnostics, next.diagnostics),
        ...((previous.diagnostics?.json_attempts || next.diagnostics?.json_attempts) ? { version: 1,
          json_attempts: globalThis.CapTransferDiagnostics.mergeJsonAttempts(previous.diagnostics?.json_attempts, next.diagnostics?.json_attempts) } : {}),
        ...((previous.diagnostics?.summary_response_failures || next.diagnostics?.summary_response_failures) ? {
          version: 1,
          summary_response_failures: globalThis.CapTransferDiagnostics.mergeSummaryResponseFailures(
            previous.diagnostics?.summary_response_failures, next.diagnostics?.summary_response_failures) } : {}) } } : {}),
    // Late incomplete progress cannot erase the known captured count or the
    // extension version authenticated by an already generated receipt.
    character_count: previous.summary_proof ? previous.character_count : next.character_count ?? previous.character_count,
    // Keep a proof paired with the version it authenticated, including an
    // in-flight backend response created across an extension update.
    extension_version: useNextProof ? next.extension_version : previous.extension_version,
    ...(terminal && previous.completed_at ? { completed_at: previous.completed_at } : {}),
    ...(proof || {})
  };
  if (proof && !proof.summary_confirmed_at) delete merged.summary_confirmed_at;
  if (!proof?.model) delete merged.model;
  // Later progress and restart compaction must preserve an observed model
  // independently of the signed proof/model pair.
  if (TELEMETRY_MODEL_STAGES.has(merged.last_stage) && (previous.reported_model || next.reported_model)) {
    merged.reported_model = previous.reported_model || next.reported_model;
  } else delete merged.reported_model;
  if (terminal && !previous.completed_at) delete merged.completed_at;
  return merged;
}

function sanitizeSummaryConfirmation(input) {
  if (typeof input?.summary_proof !== "string" || !/^[0-9a-f]{64}$/.test(input.summary_proof)) return null;
  if (input.summary_confirmed_at !== undefined && !Number.isFinite(Date.parse(input.summary_confirmed_at))) return null;
  if (input.model !== undefined && (!input.summary_confirmed_at || typeof input.model !== "string"
      || !/^[a-z0-9][a-z0-9._:/-]{0,159}$/.test(input.model))) return null;
  return {
    summary_proof: input.summary_proof,
    ...(input.summary_confirmed_at ? { summary_confirmed_at: new Date(input.summary_confirmed_at).toISOString() } : {}),
    ...(input.model !== undefined ? { model: input.model } : {})
  };
}

function sanitizeStoredTelemetryPayload(payload) {
  if (payload?.rating !== undefined) {
    const { attempt_id, install_id, rating, reasons } = payload;
    const hasReasons = Object.hasOwn(payload, "reasons");
    if (Object.keys(payload).length !== (hasReasons ? 4 : 3) || !isUuid(attempt_id) || !isUuid(install_id)
        || !Number.isInteger(rating) || rating < 1 || rating > 5) return null;
    if (!hasReasons) return { attempt_id, install_id, rating };
    const allowed = ["missing_details", "incorrect", "instructions", "progress", "other"];
    if (rating > 3 || !Array.isArray(reasons) || !reasons.length || reasons.length > allowed.length
        || new Set(reasons).size !== reasons.length || !Array.from(reasons).every(code => allowed.includes(code))) return null;
    return { attempt_id, install_id, rating, reasons: allowed.filter(code => reasons.includes(code)) };
  }
  if (payload?.follow_up_count !== undefined) {
    const { attempt_id, install_id, destination_platform, follow_up_count } = payload;
    return Object.keys(payload).length === 4 && isUuid(attempt_id) && isUuid(install_id)
      && TELEMETRY_PLATFORMS.has(destination_platform)
      && Number.isInteger(follow_up_count) && follow_up_count >= 0 && follow_up_count <= 2147483647
      ? { attempt_id, install_id, destination_platform, follow_up_count } : null;
  }
  const keys = new Set(["attempt_id", "install_id", "attempted_at", "source_platform", "destination_platform",
    "character_count", "status", "last_stage", "failure_reason", "extension_version", "summary_proof", "completed_at", "summary_confirmed_at", "model", "reported_model", "diagnostics"]);
  if (!payload || typeof payload !== "object" || Array.isArray(payload) || Object.keys(payload).some(key => !keys.has(key))) return null;
  if (!isUuid(payload.install_id) || typeof payload.extension_version !== "string"
    || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(payload.extension_version)) return null;
  const event = sanitizeTransferTelemetryEvent({
    attemptId: payload.attempt_id, attemptedAt: payload.attempted_at, sourcePlatform: payload.source_platform,
    destinationPlatform: payload.destination_platform, characterCount: payload.character_count,
    status: payload.status, lastStage: payload.last_stage, failureReason: payload.failure_reason, completedAt: payload.completed_at,
    reportedModel: payload.reported_model, diagnostics: payload.diagnostics
  }, false);
  if (!event || (payload.completed_at !== undefined && (payload.status === "started" || !Number.isFinite(Date.parse(payload.completed_at))))) return null;
  const confirmation = sanitizeSummaryConfirmation(payload);
  if ((payload.summary_proof !== undefined || payload.summary_confirmed_at !== undefined || payload.model !== undefined) && !confirmation) return null;
  return {
    attempt_id: event.attemptId, install_id: payload.install_id, attempted_at: event.attemptedAt,
    source_platform: event.sourcePlatform, destination_platform: event.destinationPlatform,
    character_count: event.characterCount, status: event.status, last_stage: event.lastStage,
    failure_reason: event.failureReason, extension_version: payload.extension_version,
    ...(event.diagnostics ? { diagnostics: event.diagnostics } : {}),
    ...(event.completedAt ? { completed_at: event.completedAt } : {}),
    ...(event.reportedModel ? { reported_model: event.reportedModel } : {}), ...(confirmation || {})
  };
}

async function readTelemetryDiagnostics() {
  const stored = await chrome.storage.local.get(TELEMETRY_DIAGNOSTICS_STORAGE_KEY);
  const diagnostics = stored?.[TELEMETRY_DIAGNOSTICS_STORAGE_KEY];
  return diagnostics && typeof diagnostics === "object" ? diagnostics : { counts: {}, recent: [] };
}

async function recordTelemetryDiagnostic(reason, payload, result = {}) {
  const diagnostics = await readTelemetryDiagnostics();
  appendTelemetryDiagnostic(diagnostics, reason, payload, result);
  await chrome.storage.local.set({ [TELEMETRY_DIAGNOSTICS_STORAGE_KEY]: diagnostics });
}

function appendTelemetryDiagnostic(diagnostics, reason, payload, result = {}) {
  diagnostics.counts = diagnostics.counts || {};
  diagnostics.counts[reason] = Math.min(Number.MAX_SAFE_INTEGER, (diagnostics.counts[reason] || 0) + 1);
  // Only fixed enums and bounded metadata enter diagnostics. Rejected arbitrary
  // payloads, server bodies, proofs and errors never get copied into this log.
  const event = {
    at: new Date().toISOString(), reason,
    ...(isUuid(payload?.attempt_id) ? { attemptId: payload.attempt_id } : {}),
    ...(TELEMETRY_STATUSES.has(payload?.status) ? { status: payload.status } : {}),
    ...(Number.isInteger(payload?.follow_up_count) && payload.follow_up_count >= 0
      && payload.follow_up_count <= TELEMETRY_MAX_CHARACTER_COUNT ? { followUpCount: payload.follow_up_count } : {}),
    ...(reason === "count_retry" && Number.isFinite(result.countRetryAt) &&
      Number.isInteger(result.countRetryFailures) && result.countRetryFailures >= 1 && result.countRetryFailures <= 12 ? {
      retryAt: new Date(result.countRetryAt).toISOString(), retryFailures: result.countRetryFailures,
      retryKind: result.kind === "configuration" ? "configuration" : "transient",
      failureKind: Number.isInteger(result.status) && result.status >= 100 && result.status <= 599
        ? "http" : result.failureKind === "timeout" ? "timeout" : "transport"
    } : {}),
    ...(TELEMETRY_STAGES.has(payload?.last_stage) ? { lastStage: payload.last_stage } : {}),
    ...(TELEMETRY_FAILURE_REASONS.has(payload?.failure_reason) ? { failureReason: payload.failure_reason } : {}),
    ...(typeof payload?.summary_proof === "string" && /^[0-9a-f]{64}$/.test(payload.summary_proof) ? { summaryConfirmed: true } : {}),
    ...(Number.isInteger(result.status) && result.status >= 100 && result.status <= 599 ? { httpStatus: result.status } : {}),
    ...(reason === "quarantined_remote" ? { rejectionCode: TELEMETRY_REJECTION_CODES.has(result.rejectionCode)
      ? result.rejectionCode : "unknown" } : {})
  };
  if (reason !== "delivered") diagnostics.recent = [...(diagnostics.recent || []), event].slice(-TELEMETRY_DIAGNOSTICS_MAX_ENTRIES);
  diagnostics.lastDelivery = reason === "delivered" ? event : diagnostics.lastDelivery;
}

function currentTelemetryRetry(diagnostics) {
  const retry = diagnostics.retry;
  return retry && (retry.deliveryScope ?? "production") === TELEMETRY_DELIVERY_SCOPE ? retry : null;
}

async function scheduleTelemetryRetry(result, lastAttemptId) {
  const diagnostics = await readTelemetryDiagnostics();
  const failures = Math.min(12, (currentTelemetryRetry(diagnostics)?.failures || 0) + 1);
  const base = result.kind === "configuration" ? TELEMETRY_CONFIG_RETRY_BASE_MS : TELEMETRY_RETRY_BASE_MS;
  const exponential = Math.min(TELEMETRY_RETRY_MAX_MS, base * 2 ** (failures - 1));
  const delayMs = Math.min(TELEMETRY_RETRY_MAX_MS, Math.max(result.retryAfterMs || 0, exponential * (0.75 + Math.random() * 0.5)));
  const nextAttemptAt = Date.now() + Math.max(TELEMETRY_RETRY_BASE_MS, Math.round(delayMs));
  diagnostics.retry = { failures, nextAttemptAt, lastAttemptId, kind: result.kind, ...(result.status ? { httpStatus: result.status } : {}),
    ...(TELEMETRY_DELIVERY_SCOPE ? { deliveryScope: TELEMETRY_DELIVERY_SCOPE } : {}) };
  await chrome.storage.local.set({ [TELEMETRY_DIAGNOSTICS_STORAGE_KEY]: diagnostics });
  await recordTelemetryDiagnostic(result.kind === "configuration" ? "configuration_retry" : "transient_retry", null, result);
  await chrome.alarms.create(TELEMETRY_RETRY_ALARM, { when: nextAttemptAt });
}

async function deliverTelemetryPayload(payload) {
  if (!await hasTelemetryConsent()) return { kind: "suppressed" };
  const controller = new AbortController();
  activeTelemetryRequests.add(controller);
  let timedOut = false;
  const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, TELEMETRY_REQUEST_TIMEOUT_MS);

  try {
    const candidate = payload.status === "succeeded" && (await chrome.storage.local.get(FEEDBACK_KEY))[FEEDBACK_KEY];
    const check = payload.kind === "summary_feedback_check" || (candidate?.attempt === payload.attempt_id
      && candidate.scope === TELEMETRY_DELIVERY_SCOPE && !candidate.ready && candidate.claimed === undefined);
    const response = await fetch(TELEMETRY_ENDPOINT_URL, {
      method: "POST",
      credentials: "omit",
      redirect: "error",
      headers: {
        ...localPreviewAuthHeaders(TELEMETRY_ENDPOINT_URL),
        ...(check ? { "X-Check-Feedback": "1" } : {}),
        "Content-Type": "application/json",
        "X-Cap-Context-Client": SUMMARY_CLIENT_HEADER
      },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    // Only the recorder's explicit acknowledgement permits removing a report.
    // A redirected HTML page or an accidental 200/202 cannot confirm a commit.
    if (response.status === 204) {
      const feedback = check && response.headers?.get?.("x-summary-feedback");
      return { kind: "delivered", status: response.status, ...(feedback === "0" || feedback === "1" ? { eligible: feedback === "1" } : {}) };
    }
    const status = response.status;
    let code = null;
    try {
      const body = await response.json();
      if (typeof body?.code === "string") code = body.code;
    } catch {}
    // A rolled-back relay or Edge does not recognize the locally validated
    // rating shape. Retry hourly within the normal consent and expiry limits.
    if (payload.rating !== undefined && status === 400 && ["invalid_schema", "invalid_payload"].includes(code)) {
      return { kind: "retry", status, retryAfterMs: TELEMETRY_RETRY_MAX_MS };
    }
    if ([400, 413, 415, 422].includes(status) || (status === 409 && code === "attempt_identity_mismatch")) {
      return { kind: "quarantined", status, rejectionCode: TELEMETRY_REJECTION_CODES.has(code) ? code : "unknown" };
    }
    const retryAfter = response.headers?.get?.("retry-after");
    const seconds = Number(retryAfter);
    const retryAfterMs = retryAfter && Number.isFinite(seconds) ? Math.max(0, seconds * 1000)
      : retryAfter && Number.isFinite(Date.parse(retryAfter)) ? Math.max(0, Date.parse(retryAfter) - Date.now()) : 0;
    return {
      kind: [401, 403, 404, 405].includes(status) || (status === 503 && code === "telemetry_unavailable") ? "configuration" : "retry",
      status, retryAfterMs: Math.min(TELEMETRY_RETRY_MAX_MS, retryAfterMs)
    };
  } catch {
    // Fixed category only: a network exception is not a server rejection,
    // and its raw text may contain sensitive request or browser details.
    return { kind: "retry", failureKind: timedOut ? "timeout" : "transport" };
  } finally {
    activeTelemetryRequests.delete(controller);
    clearTimeout(timeout);
  }
}

function confirmedFeedbackState(state, eligible) {
  return eligible ? { attempt: state.attempt, scope: state.scope, ready: true } : "done";
}

// Bounded, restart-safe approval lookup. Never hold transfer or count delivery
// behind an optional feedback check, and never replay the transfer payload itself.
function retryFeedbackEligibility() {
  if (feedbackRetryRunning) return feedbackRetryRunning;
  feedbackRetryRunning = (async () => {
    const pending = await enqueueTelemetryWork(async () => {
      const stored = await chrome.storage.local.get([FEEDBACK_KEY, TELEMETRY_INSTALL_ID_STORAGE_KEY]);
      const state = stored[FEEDBACK_KEY], install = stored[TELEMETRY_INSTALL_ID_STORAGE_KEY];
      if (!state || state.ready || state.claimed !== undefined || state.scope !== TELEMETRY_DELIVERY_SCOPE
          || !TELEMETRY_DELIVERY_SCOPE || !isUuid(state.attempt) || !isUuid(install) || install !== state.retryInstall
          || !Number.isInteger(state.retries) || state.retries < 0 || state.retries >= FEEDBACK_RETRY_LIMIT
          || !Number.isFinite(state.retryAt) || !await hasTelemetryConsent()) return null;
      if (state.retryAt > Date.now()) {
        await chrome.alarms.create(FEEDBACK_RETRY_ALARM, { when: state.retryAt });
        return null;
      }
      // Count this attempt before networking so suspension can't produce an
      // unbounded series. A subsequent wake also honors the persisted deadline.
      const next = { ...state, retries: state.retries + 1,
        retryAt: Date.now() + TELEMETRY_RETRY_BASE_MS * 2 ** (state.retries + 1) };
      await chrome.storage.local.set({ [FEEDBACK_KEY]: next });
      if (next.retries < FEEDBACK_RETRY_LIMIT) await chrome.alarms.create(FEEDBACK_RETRY_ALARM, { when: next.retryAt });
      return next;
    });
    if (!pending) return;
    const result = await deliverTelemetryPayload({ kind: "summary_feedback_check", attempt_id: pending.attempt, install_id: pending.retryInstall });
    await enqueueTelemetryWork(async () => {
      const stored = await chrome.storage.local.get([FEEDBACK_KEY, TELEMETRY_INSTALL_ID_STORAGE_KEY]);
      const state = stored[FEEDBACK_KEY];
      if (state?.attempt !== pending.attempt || state.scope !== pending.scope || state.ready || state.claimed !== undefined
          || state.retries !== pending.retries || stored[TELEMETRY_INSTALL_ID_STORAGE_KEY] !== pending.retryInstall
          || !await hasTelemetryConsent()) return;
      if (typeof result.eligible === "boolean") {
        await chrome.storage.local.set({ [FEEDBACK_KEY]: confirmedFeedbackState(state, result.eligible) });
        await chrome.alarms.clear(FEEDBACK_RETRY_ALARM);
      } else if (pending.retries < FEEDBACK_RETRY_LIMIT) {
        const retryAt = Math.max(pending.retryAt, Date.now() + (result.retryAfterMs || 0));
        await chrome.storage.local.set({ [FEEDBACK_KEY]: { ...state, retryAt } });
        await chrome.alarms.create(FEEDBACK_RETRY_ALARM, { when: retryAt });
      }
      // Exhaustion leaves the approval unknown, not claimed or rejected.
    });
  })().catch(() => {}).finally(() => { feedbackRetryRunning = null; });
  return feedbackRetryRunning;
}

function isUuid(value) {
  return typeof value === "string"
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

async function handleToolbarClick(tab) {
  try {
    clearBadge();
    setToolbarMessage(tab?.id);

    const platform = getPlatformFromUrl(tab.url);
    if (!tab.id || !platform) {
      throw new Error("Open a supported AI chat, then click the extension icon.");
    }

    const pickerResult = await sendMessageWhenReady(
      tab.id,
      { type: "OPEN_DESTINATION_PICKER" },
      SOURCE_MESSAGE_TIMEOUT_MS,
      "source AI tab"
    );

    if (!pickerResult?.ok) {
      throw new Error(pickerResult?.error || "Could not open the destination picker.");
    }
  } catch (error) {
    console.error("[Context Generator Relay]", error);
    setToolbarMessage(tab?.id, getPlatformFromUrl(tab?.url)
      ? "Cap Context couldn’t open here. Refresh this chat and try again."
      : "Open a Claude, ChatGPT, Gemini, Grok, or DeepSeek chat to use Cap Context.");
    await setBadge("ERR", "#b42318", 5000);
  }
}

async function setToolbarMessage(tabId, title = "Carry context to another AI") {
  if (!Number.isInteger(tabId)) return;
  try {
    // Per-tab tooltips can explain failure even where we cannot inject a notice.
    // The next click restores the ordinary title; decoration cannot block work.
    await chrome.action.setTitle?.({ tabId, title });
  } catch {
    console.debug("[Context Generator] Toolbar message unavailable.");
  }
}

chrome.action.onClicked.addListener(handleToolbarClick);

async function handleSummaryFeedback(message, sender) {
  if (sender?.id !== chrome.runtime.id || sender.frameId !== 0 || !Number.isInteger(sender.tab?.id)
      || !getPlatformFromUrl(sender.tab.url) || !TELEMETRY_DELIVERY_SCOPE) return false;
  return enqueueTelemetryWork(async () => {
    const stored = await chrome.storage.local.get([FEEDBACK_KEY, TELEMETRY_INSTALL_ID_STORAGE_KEY]);
    const state = stored[FEEDBACK_KEY], install_id = stored[TELEMETRY_INSTALL_ID_STORAGE_KEY];
    if (!state?.ready || state.scope !== TELEMETRY_DELIVERY_SCOPE || !isUuid(install_id)
        || state.attempt !== message.transferId || !await hasTelemetryConsent()) return false;
    if (message.type === "CLAIM_SUMMARY_FEEDBACK") {
      if (state.claimed !== undefined || message.tenth !== true) return false;
      // Consume before rendering. Dismiss, timeout and tab loss all mean never ask again.
      await chrome.storage.local.set({ [FEEDBACK_KEY]: {
        ready: true, scope: state.scope, attempt: state.attempt, claimed: sender.tab.id
      } });
      return true;
    }
    const addingReasons = message.type === "SUMMARY_REASONS";
    if (state.claimed !== sender.tab.id || (addingReasons
        ? state.rated !== message.rating || !state.rated || state.install !== install_id
        : state.rated !== undefined)) return false;
    const payload = sanitizeStoredTelemetryPayload({ attempt_id: state.attempt, install_id, rating: message.rating,
      ...(addingReasons ? { reasons: message.reasons } : {}) });
    if (!payload) return false;
    // Claim stays consumed across worker restarts. Never wait for reasons to save stars.
    const nextState = !addingReasons && payload.rating <= 3
      ? { ...state, rated: payload.rating, install: install_id } : "done";
    if (!await appendTelemetryOutbox(payload, nextState)) return false;
    initializeTelemetryDelivery();
    return true;
  });
}

async function reportFollowUps(message, sender) {
  const destination = getPlatformFromUrl(sender?.tab?.url);
  if (sender?.id !== chrome.runtime.id || sender.frameId !== 0 || !destination
      || destination !== message.destination || !isUuid(message.transferId)
      || TELEMETRY_DELIVERY_SCOPE === null || !await hasTelemetryConsent()) return false;
  if (message.type === "CHECK_FOLLOW_UP_CONSENT") return true;
  return enqueueTelemetryWork(async () => {
    if (!await hasTelemetryConsent()) return false;
    const payload = sanitizeStoredTelemetryPayload({ attempt_id: message.transferId,
      install_id: await getOrCreateTelemetryInstallId(), destination_platform: destination,
      follow_up_count: message.count });
    if (!payload || !await appendTelemetryOutbox(payload)) return false;
    // Persist now even if the tab closes. Keep the alarm as a durable
    // fallback, but normally flush the latest total within three seconds.
    if (!await chrome.alarms.get(FOLLOW_UP_ALARM)) {
      await chrome.alarms.create(FOLLOW_UP_ALARM, { delayInMinutes: 1 });
    }
    scheduleFollowUpFlush();
    return true;
  });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "CLAIM_SUMMARY_FEEDBACK" || message?.type === "RATE_SUMMARY" || message?.type === "SUMMARY_REASONS") {
    handleSummaryFeedback(message, sender).then(ok => sendResponse({ ok }), () => sendResponse({ ok: false }));
    return true;
  }
  if (message?.type === "CHECK_FOLLOW_UP_CONSENT" || message?.type === "REPORT_FOLLOW_UP_COUNT") {
    reportFollowUps(message, sender).then(ok => sendResponse({ ok }), () => sendResponse({ ok: false }));
    return true;
  }
  if (message?.type === "CLAIM_INCOMING_PICKER_WARMUP") {
    const tab = sender?.tab, landing = DESTINATIONS.chatgpt.url, now = Date.now();
    if (sender?.id === chrome.runtime.id && sender.frameId === 0 && typeof sender.documentId === "string" && sender.documentId.length > 0 && sender.url === landing
        && Number.isInteger(tab?.id) && tab.active === false && (!tab.url || tab.url === landing || tab.url === "about:blank")
        && (!tab.pendingUrl || tab.pendingUrl === landing)
        && Number.isFinite(message.startedAt) && message.startedAt <= now + 2) {
      for (const operation of transferOperations.values()) {
        const fresh = operation.incomingPickerWarmup;
        if (fresh?.tabId !== tab.id || !operation.tabIds.has(tab.id) || !operation.createdTabIds.has(tab.id)) continue;
        delete operation.incomingPickerWarmup; // One initial document; never a later reload/reuse.
        if (!operation.controller.signal.aborted && operation.sourceTabId === tab.openerTabId && fresh.until > now
            && message.startedAt >= fresh.openedAt - 2) {
          sendResponse({ defer: true, until: fresh.until }); return false;
        }
      }
    }
    sendResponse({ defer: false }); return false;
  }
  // A picker click wakes the worker before selection without fetching anything.
  if (message?.type === "WARM_TRANSFER_WORKER") { sendResponse({ ok: true }); return false; }
  if (message?.type === "CHECK_USER_FEEDBACK" || message?.type === "RESPOND_USER_FEEDBACK") {
    if (!globalThis.CapUserFeedback || !Number.isInteger(sender?.tab?.id) || sender.id !== chrome.runtime.id || sender.frameId !== 0
        || !getPlatformFromUrl(sender.url || sender.tab.url)) {
      sendResponse({ ok: false }); return false;
    }
    const delivery = getUserFeedbackDelivery();
    const work = message.type === "RESPOND_USER_FEEDBACK" ? delivery.respond(sender, message.reply || {}) : delivery.check(sender);
    work.then(result => sendResponse({ ok: true, ...result })).catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (message?.type === "CHECK_USER_NOTICES" || message?.type === "DISMISS_USER_NOTICE") {
    if (!Number.isInteger(sender?.tab?.id) || sender.id !== chrome.runtime.id || sender.frameId !== 0
        || !getPlatformFromUrl(sender.url || sender.tab.url)) {
      sendResponse({ ok: false }); return false;
    }
    const delivery = getUserNoticeDelivery();
    const work = message.type === "DISMISS_USER_NOTICE" ? delivery.dismiss(message.noticeId) : delivery.check(sender);
    work.then(result => sendResponse({ ok: true, ...result })).catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (message?.type === "CANCEL_TRANSFER") {
    const tabId = sender?.tab?.id;
    let operation = transferOperations.get(message.transferId);
    if (!Number.isInteger(tabId) || sender.frameId !== 0 || sender.id !== chrome.runtime.id
        || typeof message.transferId !== "string" || !message.transferId || message.transferId.length > 128
        || (operation && !operation.tabIds.has(tabId))) {
      sendResponse({ ok: false }); return false;
    }
    // Retain a cancelled token even if Escape beats the first preparation
    // message. Late requests for this attempt must never start new work.
    const knownOperation = Boolean(operation);
    if (!operation) operation = getTransferOperation(message.transferId, sender.tab);
    if (message.preserveDestination === true) {
      if (operation.sourceTabId !== tabId) { sendResponse({ ok: false }); return false; }
      // A restarted worker may have lost the destination inventory. Latch the
      // cancellation, but keep recovery cautious rather than claiming revocation.
      if (!operation.controller.signal.aborted) operation.keepLateCreatedTab = true;
      cancelTransferOperation(operation, { waitForDestinations: true }).then(ok => sendResponse({ ok: ok && knownOperation }));
      return true;
    }
    cancelTransferOperation(operation, { closeDestinations: true }).then(() => sendResponse({ ok: true }));
    return true;
  }
  if (message?.type === "PROTECT_HANDOFF_PALETTE") {
    // This private UI channel may style only the sending AI page's top document.
    // Document targeting prevents a delayed worker wakeup styling a new page.
    if (!sender?.tab?.id || !getPlatformFromUrl(sender.tab.url) || sender.frameId !== 0
        || sender.id !== chrome.runtime.id || !["apply", "remove"].includes(message.operation)
        || typeof message.css !== "string" || message.css.length > 65536
        || !message.css.startsWith("/* Cap Context handoff ") || !message.css.includes("#context-generator-overlay")) {
      sendResponse({ ok: false }); return false;
    }
    const target = sender.documentId
      ? { tabId: sender.tab.id, documentIds: [sender.documentId] }
      : { tabId: sender.tab.id, frameIds: [0] };
    const method = message.operation === "remove" ? "removeCSS" : "insertCSS";
    Promise.resolve().then(() => chrome.scripting[method]({ target, css: message.css, origin: "USER" }))
      .then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (message?.type === "CHECK_TRANSFER_ACTIVE") {
    // A navigation can begin after dispatch, while the departing editor mounts.
    // Use the browser's sender snapshot already attached to the pre-write check.
    const senderTab = sender?.tab;
    const op = transferOperations.get(message.transferId);
    const destinationId = op?.destinationId;
    if (destinationId && op.tabIds.has(senderTab?.id) && senderTab.pendingUrl
        && isDestinationLandingUrl(senderTab.url, destinationId)
        && !isDestinationLandingUrl(senderTab.pendingUrl, destinationId)
        && !isDestinationSignInUrl(senderTab.pendingUrl, destinationId)) {
      const error = destinationChatChangedError();
      sendResponse({ ok: false, error: error.message, code: error.code });
      return false;
    }
    checkDestinationTransfer(message.transferId, message.sourceTabId)
      .then(() => sendResponse({ ok: true }))
      .catch(error => sendResponse({ ok: false, error: error.message, code: "user_cancelled" }));
    return true;
  }
  if (message?.type === "ENSURE_NETWORK_JSON_HOOK") {
    if (!sender?.tab?.id || !["gemini", "grok", "deepseek"].includes(getPlatformFromUrl(sender.tab.url)) || sender.frameId !== 0) {
      sendResponse({ ok: false }); return false;
    }
    ensureNetworkJsonHook(sender.tab.id).then(ok => sendResponse({ ok }));
    return true;
  }

  if (message?.type === "ENSURE_CHATGPT_JSON_HOOK") {
    if (!sender?.tab?.id || getPlatformFromUrl(sender.tab.url) !== "chatgpt" || sender.frameId !== 0) {
      sendResponse({ ok: false }); return false;
    }
    ensureChatGptJsonHook(sender.tab.id).then(ok => sendResponse({ ok }));
    return true;
  }

  if (message?.type === "ENSURE_CLAUDE_JSON_HOOK") {
    if (!sender?.tab?.id || getPlatformFromUrl(sender.tab.url) !== "claude" || sender.frameId !== 0) {
      sendResponse({ ok: false }); return false;
    }
    ensureClaudeJsonHook(sender.tab.id).then(ok => sendResponse({ ok }));
    return true;
  }

  if (message?.type === "RECORD_TRANSFER_TELEMETRY") {
    recordTransferTelemetry(message.event, sender?.tab?.id)
      .then(accepted => sendResponse({ ok: accepted === true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (message?.type === "RELEASE_DEEPSEEK_PASTE_FOR_RELOAD") {
    sendResponse({ ok: recordDeepSeekReloadRelease(message, sender) });
    return false;
  }

  if (message?.type === "CLAIM_DEEPSEEK_RELOAD_COPY") {
    claimDeepSeekReloadCopy(message, sender).then(sendResponse).catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (message?.type === "RECORD_PASTE_CHECKPOINT") {
    Promise.resolve(recordPasteCheckpoint(message, sender))
      .then(accepted => sendResponse({ ok: accepted === true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (message?.type === "RECORD_RECOVERY_CHECKPOINT") {
    recordRecoveryCheckpoint(message, sender)
      .then(accepted => sendResponse({ ok: accepted === true })).catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (message?.type === "EXTEND_DOM_CAPTURE_DEADLINE") {
    const operation = transferOperations.get(message.transferId);
    const now = Date.now();
    if (sender?.id !== chrome.runtime.id || sender.frameId !== 0 || !Number.isInteger(sender.tab?.id) || !getPlatformFromUrl(sender.tab?.url)
        || typeof message.transferId !== "string" || !message.transferId || message.transferId.length > 128
        || !Number.isSafeInteger(message.deadlineAt) || message.deadlineAt <= now
        || message.deadlineAt > now + 126 * 60 * 1000
        || (operation && (operation.sourceTabId !== sender.tab.id || operation.controller.signal.aborted
          || operation.expiresAt <= now))) {
      sendResponse({ ok: false }); return false;
    }
    const owned = operation || getTransferOperation(message.transferId, sender.tab, message.deadlineAt);
    owned.deadlineAt = Math.max(owned.deadlineAt || 0, message.deadlineAt);
    owned.expiresAt = owned.deadlineAt;
    // Keep the accepted allowance durable even if scrolling sends no further
    // snapshot before browser sleep/restart. Reuse the storage queue without
    // manufacturing a new telemetry event or delaying capture acknowledgement.
    enqueueTelemetryWork(async () => {
      await restoreActiveTransferTelemetry();
      if (activeTransferSourceTabs.get(message.transferId) !== sender.tab.id
          || activeTransferTelemetry.get(message.transferId)?.status !== "started") return;
      await persistActiveTransferTelemetry(message.transferId);
      const prepared = preparedSummaryTelemetry.get(message.transferId);
      if (prepared) prepared.expiresAt = Math.max(prepared.expiresAt, owned.expiresAt);
    }).catch(() => {});
    sendResponse({ ok: true }); return false;
  }

  if (message?.type === "SUMMARIZE_WITH_BACKEND") {
    summarizeWithBackend(message.conversation, message.transferId, message.deadlineAt, sender?.tab, message.messages, message.platform)
      .then((result) => sendResponse({ ok: true, summary: result.summary, timing: result.timing,
        ...(result.diagnostics ? { diagnostics: result.diagnostics } : {}) }))
      .catch((error) => {
        // The source recovers summary-service failures with a verified local
        // carry. Only terminal errors should advertise a failed transfer here.
        const terminal = ["request_too_large", "transfer_timeout", "extension_reloaded"].includes(error.code);
        if (terminal) {
          console.error("[Context Generator Relay]", error);
          setBadge("ERR", "#b42318", 5000);
        } else if (error.code !== "user_cancelled") {
          console.info?.("[Cap Context] Summary unavailable; local carry recovery is available.", {
            code: error.diagnostics?.error_code || error.code || "summary_failed"
          });
        }
        sendResponse({
          ok: false,
          error: error.message,
          code: error.code || null,
          status: error.status || null,
          diagnostics: getBackgroundFailureDiagnostics(error, "summary_request")
        });
      });

    return true;
  }

  if (message?.type === "TRANSFER_TO_DESTINATION") {
    transferToDestination(
      message.destination,
      message.text,
      message.preparedTabId,
      message.transferId,
      message.deferFinalActivation === true,
      message.deadlineAt,
      sender?.tab,
      message.localDirect === true
    )
      .then((result) => sendResponse({ ok: true, timing: result?.timing || null, marks: result?.marks || [], diagnostics: result?.diagnostics || null,
        ...(result?.userSent === true ? { userSent: true } : {}) }))
      .catch((error) => {
        const draftPresent = [error?.code, error?.diagnosticCode, error?.diagnostics?.error_code].includes("editor_has_draft");
        if (!["user_cancelled", "destination_has_history", "destination_chat_changed"].includes(error.code) && !draftPresent && !isSignInRecovery(error.diagnostics)) {
          console.error("[Context Generator Relay]", error);
          setBadge("ERR", "#b42318", 5000);
        }
        sendResponse({ ok: false, error: error.message, code: error.code || "paste_failed", diagnostics: error.diagnostics || null });
      });

    return true;
  }

  // Already-open pages can still send this request after an extension update.
  // Only a real paste may activate its destination; preview timing has no authority.
  if (message?.type === "REVEAL_DESTINATION_PROGRESS" || message?.type === "END_DESTINATION_PROGRESS") {
    sendResponse({ ok: true, revealed: false });
    return false;
  }

  if (message?.type === "ACTIVATE_DESTINATION_TAB") {
    activateVerifiedDestinationTab(message.tabId, message.destination, message.deadlineAt, message.transferId, sender?.tab)
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: error.message, code: error.code || "destination_open_failed",
        diagnostics: getBackgroundFailureDiagnostics(error, "destination_activate") }));
    return true;
  }

  if (message?.type === "PREPARE_DESTINATION") {
    const source = sender?.tab;
    const pickerClickedAt = Number.isSafeInteger(message.pickerClickedAt) && typeof message.pickerUrl === "string"
      && sender?.id === chrome.runtime.id
      && sender.frameId === 0 && typeof sender.url === "string" && getPlatformFromUrl(sender.url)
      ? message.pickerClickedAt : null;
    // On a pushState chat switch Brave can retain the original document URL
    // in sender.url. Compare the selected chat with the browser's tab instead.
    if (pickerClickedAt && (getPlatformFromUrl(sender.url) !== getPlatformFromUrl(source?.url)
        || !sameSourceChat(message.pickerUrl, source?.url)
        || (source.pendingUrl && !sameSourceChat(message.pickerUrl, source.pendingUrl)))) {
      sendResponse({ ok: false, code: "user_cancelled", error: "Transfer cancelled." });
      return false;
    }
    const preparation = { version: 1 };
    prepareDestination(message.destination, message.deadlineAt, source, message.transferId, pickerClickedAt, preparation)
      .then((result) => sendResponse({ ok: true, tabId: result.tabId, timing: result.timing }))
      .catch((error) => {
        if (error.code !== "user_cancelled") console.error("[Context Generator Relay]", error);
        sendResponse({ ok: false, error: error.message, code: error.code || "destination_open_failed",
          diagnostics: { ...getBackgroundFailureDiagnostics(error, "destination_prepare"),
            ...(preparation.events ? { events: preparation.events } : {}) } });
      });

    return true;
  }

  if (message?.type === "CONTEXT_TRANSFER_ERROR") {
    console.error("[Context Generator Relay]", message.error);
    setBadge("ERR", "#b42318", 5000);
  }

  return false;
});

async function readSummaryResponse(response, checkDeadline, debug = {}) {
  // Older deployments return ordinary JSON. The new stream still has exactly
  // one authoritative final result; previews never become pasted context.
  debug.phase = "response_body";
  debug.format = response.headers?.get("content-type")?.includes("application/x-ndjson") ? "ndjson" : "json";
  debug.final_result = false;
  if (debug.format === "json") return response.json().catch(markInterruptedSummaryResponse).then(data => {
    debug.eof = true;
    debug.final_result = Boolean(data && typeof data === "object");
    if (typeof data?.summary === "string" && data.summary.trim()) debug.summaryOutputStarted = true;
    return data;
  });
  debug.bytes = 0; debug.chunks = 0; debug.events = 0;
  debug.eof = false;
  const responseStartedAt = Date.parse(debug.started_at);
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "", result, eof = false;
  const consume = () => {
    let newline;
    while ((newline = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      debug.phase = "stream_json_parse";
      const event = JSON.parse(line);
      debug.events++;
      debug.phase = "stream_event_validation";
      if (result || !["reset", "delta", "result"].includes(event.type)) throw new Error("Invalid summary stream");
      if (event.type === "delta" && typeof event.text === "string") {
        // A capacity refusal cannot start a second route after actual output,
        // even if a later reset discarded its preview.
        if (event.text.trim()) debug.summaryOutputStarted = true;
      }
      if (event.type === "result") {
        if (!event.data || typeof event.data !== "object") throw new Error("Invalid summary stream result");
        result = event.data;
        if (typeof result.summary === "string" && result.summary.trim()) debug.summaryOutputStarted = true;
        debug.final_result = true;
      }
    }
  };
  try {
    while (!eof) {
      checkDeadline();
      debug.phase = "stream_read";
      const chunk = await reader.read().catch(markInterruptedSummaryResponse);
      checkDeadline();
      eof = chunk.done;
      debug.eof = eof;
      if (!eof) {
        debug.bytes += chunk.value.byteLength;
        debug.chunks++;
        debug.last_chunk_at = new Date().toISOString();
        debug.last_chunk_ms = Date.now() - responseStartedAt;
      }
      debug.phase = "stream_utf8_decode";
      buffer += eof ? decoder.decode() : decoder.decode(chunk.value, { stream: true });
      consume();
    }
    debug.phase = "stream_completion_validation";
    if (buffer.trim() || !result) throw new Error("Summary stream ended before completion");
    return result;
  } finally {
    if (!eof) { try { reader.cancel().catch(() => {}); } catch {} }
    reader.releaseLock();
  }
}

function logSummaryResponseFailure(debug, error) {
  // Retain the existing local copy. Remote reports use a separate closed
  // schema below, never this debug object or its local-only Vercel request ID.
  const message = String(error?.message || "");
  const entry = { ...debug, failed_at: new Date().toISOString(),
    error_name: ["TypeError", "SyntaxError", "AbortError", "TimeoutError", "Error"].includes(error?.name) ? error.name : "Other",
    error_kind: /network|fetch|connection|terminated|aborted/i.test(message) ? "network_or_abort"
      : /utf|encoded|encoding/i.test(message) ? "encoding"
      : /json/i.test(message) ? "json"
      : /stream ended before completion/i.test(message) ? "stream_incomplete" : "other" };
  console.info?.("[Cap Context] Summary response failure (local diagnostic)", entry);
  // Keep only the latest failure; logging must never delay or replace fallback.
  try { Promise.resolve(chrome.storage.local.set({ "context-generator-summary-response-debug-v1": entry })).catch(() => {}); } catch {}
}

function makeSummaryResponseFailure(debug, error, attempt, requestSignal, requestDeadlineAt, deadlineAt) {
  const contract = globalThis.CapTransferDiagnostics;
  if (!contract) return null;
  const phase = contract.summaryResponseFailureSchema.phase.values.includes(debug.phase) ? debug.phase : "unknown";
  const reason = debug.aborted ? "aborted" : debug.http_status >= 400 ? "http_rejected"
    : phase === "request" ? "fetch_failed"
    : error?.summaryServiceFailure ? "service_rejected"
    : phase === "stream_utf8_decode" ? "utf8_decode_failed"
    : phase === "stream_json_parse" || (phase === "response_body" && error?.name === "SyntaxError") ? "json_parse_failed"
    : phase === "stream_event_validation" ? "stream_event_invalid"
    : phase === "stream_completion_validation" ? "stream_completion_invalid"
    : phase === "summary_validation" ? "summary_invalid"
    : phase === "stream_read" || (phase === "response_body" && error?.summaryResponseInterrupted) ? "body_read_failed" : "unexpected_exception";
  const record = { attempt, phase, reason,
    error_type: contract.summaryResponseFailureSchema.error_type.values.includes(error?.name) ? error.name : "other",
    format: ["json", "ndjson"].includes(debug.format) ? debug.format : "unknown",
    aborted: debug.aborted === true, caller_aborted: requestSignal?.aborted === true,
    deadline_elapsed: Date.now() >= requestDeadlineAt,
    transfer_deadline_elapsed: Number.isFinite(deadlineAt) && Date.now() >= deadlineAt };
  for (const [key, value] of Object.entries({ http_status: debug.http_status, bytes_received: debug.bytes,
    chunks_received: debug.chunks, events_received: debug.events, elapsed_ms: debug.elapsed_ms,
    headers_ms: debug.headers_ms, last_chunk_ms: debug.last_chunk_ms, deadline_remaining_ms: debug.deadline_remaining_ms })) {
    if (Number.isFinite(value)) record[key] = Math.max(0, Math.min(2147483647, Math.round(value)));
  }
  for (const key of ["eof", "final_result"]) if (typeof debug[key] === "boolean") record[key] = debug[key];
  if (["part","final"].includes(debug.large_phase)) Object.assign(record, { part_index: debug.part_index,
    part_total: debug.part_count, request_attempt: debug.attempt, summary_phase: debug.large_phase });
  if (error?.summaryServiceFailure) {
    record.service_code = contract.summaryResponseFailureSchema.service_code.values.includes(error.code) ? error.code : "other";
    if (Number.isInteger(error.status) && error.status >= 100 && error.status <= 599) record.service_status = error.status;
  }
  if (typeof globalThis.navigator?.onLine === "boolean") record.online = globalThis.navigator.onLine;
  return contract.validateSummaryResponseFailure(record);
}

function recordKnownSummaryResponseFailures(transferId, failures) {
  const active = activeTransferTelemetry.get(transferId);
  if (!active || active.status !== "started") return;
  // Independent of the source reply: a reload or successful retry must not
  // erase an observed failure. Persist through the normal outbox, without
  // awaiting storage/network or changing the transfer's outcome/stage.
  recordTransferTelemetry({ ...active, diagnostics: { ...(active.diagnostics || {}),
    version: 1, summary_response_failures: failures.map(record => ({ ...record })) } }).catch(() => {});
}

function markInterruptedSummaryResponse(error) {
  // Tag only rejected body reads, not malformed JSON, UTF-8 or summary content.
  if (error?.name === "TypeError") error.summaryResponseInterrupted = true;
  throw error;
}

async function summarizeWithBackend(conversation, transferId = null, deadlineAt = null, sourceTab = null, messages = null, platform = null) {
  const operation = getTransferOperation(transferId, sourceTab, deadlineAt);
  checkTransferDeadline(deadlineAt);
  await checkTransferSource(operation);
  const inputChars = typeof conversation === "string" ? conversation.length : 0;
  if (inputChars > SUMMARY_SINGLE_MAX_CHARS)
    return summarizeLargeWithBackend(conversation, transferId, deadlineAt, operation);
  // The source still uses its existing large-chat handoff above 2M. Send
  // exactly that verified flattened transcript, which also feeds recovery.
  const expandedSingle = inputChars > SUMMARY_LEGACY_MAX_CHARS;
  const byteHeavy = inputChars > 1000000 && new TextEncoder().encode(conversation).length > SUMMARY_MAX_CONVERSATION_BYTES;
  // Legacy flat requests normally trim. Escaping alone can push one over
  // the wire limit. Keep its boundary whitespace in the gzip path as well.
  const preserveFlat = expandedSingle || byteHeavy || (!messages && inputChars > 1000000
    && new TextEncoder().encode(JSON.stringify({ conversation })).length > SUMMARY_MAX_REQUEST_BYTES);
  const trimmed = preserveFlat ? conversation : conversation?.trim();
  // Ordinarily retain the legacy trimming behavior. At the routing boundary,
  // do not let whitespace alone change which key policy owns the verified chat.
  const crossesRoutingBoundary = inputChars >= 1_000_000 && trimmed?.length < 1_000_000;
  const conversationText = crossesRoutingBoundary || (inputChars > SUMMARY_LARGE_CONVERSATION_THRESHOLD
    && trimmed?.length <= SUMMARY_LARGE_CONVERSATION_THRESHOLD) ? conversation : trimmed;
  if (!trimmed || !conversationText || (preserveFlat && !conversationText.trim())) {
    throw Object.assign(new Error("AI conversation text could not be captured."), { diagnosticCode: "capture_dom_failed" });
  }
  // Byte-heavy transfers previously went straight to parts. Use that same
  // verified flat transcript, even below 2M, without trimming or relabelling.
  const payload = messages && !preserveFlat ? { platform, messages } : { conversation: conversationText };
  // Identical flattened text can represent different native message boundaries.
  // Cache and share only requests with the same complete model input.
  const cacheKey = JSON.stringify(payload);
  const cachedEntry = getCachedSummaryEntry(cacheKey);
  if (cachedEntry) {
    const cachedResult = createCacheHitSummaryResult(cachedEntry);
    if (cachedResult) {
      recordKnownTransferTelemetryStage(transferId, "summary_response_started");
      return cachedResult;
    }
    summaryCache.delete(cacheKey);
  }

  let entry = summaryInflight.get(cacheKey);
  if (!entry) {
    entry = { controller: new AbortController(), waiters: 0, settled: false };
    const ownedEntry = entry;
    entry.promise = fetchSummaryFromBackend(conversationText, transferId, deadlineAt, entry.controller.signal, payload)
      .then(result => {
        ownedEntry.controller.signal.throwIfAborted();
        cacheSummaryResult(cacheKey, result);
        return result;
      }).finally(() => {
        ownedEntry.settled = true;
        if (summaryInflight.get(cacheKey) === ownedEntry) summaryInflight.delete(cacheKey);
      });
    summaryInflight.set(cacheKey, entry);
  }
  entry.waiters += 1;
  let timeout;
  try {
    // A closed/expired waiter leaves independently; shared work stops only
    // when nobody still needs it. Preserve the first request's own deadline.
    const work = deadlineAt ? Promise.race([entry.promise, new Promise((_, reject) => {
      timeout = setTimeout(() => reject(createTransferTimeoutError()), Math.max(0, deadlineAt - Date.now()));
    })]) : entry.promise;
    const result = await waitForTransferWork(work, operation);
    checkTransferDeadline(deadlineAt);
    await checkTransferSource(operation);
    recordKnownTransferTelemetryStage(transferId, "summary_response_started");
    if (result.diagnostics?.summary_response_failures) recordKnownSummaryResponseFailures(transferId, result.diagnostics.summary_response_failures);
    return result;
  } catch (error) {
    checkTransferOperation(operation);
    checkTransferDeadline(deadlineAt);
    // Each live waiter needs its own signed part chain under its own deadline.
    const capacity = preserveFlat || error?.compressedUpload
      ? isExpandedSummaryCapacityRefusal(error) : error?.code === "request_too_large";
    const network = error?.retryAsParts && (!deadlineAt || deadlineAt - Date.now() > MULTIPART_RESERVED_MS);
    const needsParts = !error?.summaryOutputStarted && (capacity || network);
    if (inputChars > 1000000 && needsParts) {
      await checkTransferSource(operation);
      return summarizeLargeWithBackend(conversation, transferId, deadlineAt, operation, error.routeTicket);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    entry.waiters -= 1;
    if (!entry.waiters && !entry.settled) {
      entry.controller.abort(createTransferCancelledError());
      if (summaryInflight.get(cacheKey) === entry) summaryInflight.delete(cacheKey);
    }
  }
}

function isExpandedSummaryCapacityRefusal(error) {
  if (error?.summaryOutputStarted) return false;
  if (error?.requestBodyTooLarge) return true; // Rejected locally, before fetch.
  // Only explicit format rejections are safe to replay against an older endpoint.
  if (error?.compressedUpload && (error.status === 415 || (error.status === 400 && error.code === "invalid_gzip"))) return true;
  return error?.summaryServiceFailure === true && error.status === 413
    && (error.code === "conversation_too_large" || error.code === "request_too_large" || error.contextLengthExceeded === true);
}

async function summarizeLargeWithBackend(conversation, transferId, deadlineAt, operation, routeTicket) {
  if (!globalThis.CapLargeTransfer || !isUuid(transferId))
    throw Object.assign(new Error("Large-chat summarization is unavailable."), { code: "summary_failed" });
  const started = nowMs(), stopKeepAlive = startSummaryServiceWorkerKeepAlive();
  const signal = operation?.controller.signal;
  let failureRecorded = false;
  let fetchMs = 0, parseMs = 0, requestCount = 0;
  const responseFailures = [];
  let requestLog = [];
  const checkpoint = (entry, changes = {}) => {
    const contract = globalThis.CapTransferDiagnostics;
    if (!contract) return;
    for (const [key, value] of Object.entries(changes)) {
      const rule = contract.largeSummaryRequestSchema[key];
      if (rule?.type === "number" && Number.isFinite(value)) entry[key] = Math.max(rule.min || 0, Math.min(rule.max, Math.round(value)));
      else if (rule?.values?.includes(value)) entry[key] = value;
    }
    requestLog = contract.mergeLargeSummaryRequests(requestLog, [entry]);
    const active = activeTransferTelemetry.get(transferId);
    if (!active || active.status !== "started") return;
    // Queue independently of the long source reply. Do not delay model work on
    // optional storage/network, and never promote part logs to summary proof.
    const diagnostics = contract.snapshot({ ...(active.diagnostics || {}), version: 1,
      large_summary_requests: requestLog.map(record => ({ ...record })) });
    if (diagnostics) recordTransferTelemetry({ ...active, diagnostics }).catch(() => {});
  };
  try {
    const preparedTelemetry = getPreparedSummaryTelemetry(transferId) || await waitForSummaryTelemetry(enqueueTelemetryWork(async () => {
      await restoreActiveTransferTelemetry();
      const active = activeTransferTelemetry.get(transferId);
      if (!active || active.status !== "started") return null;
      const installId = await getOrCreateTelemetryInstallId();
      updatePreparedSummaryTelemetry(active, installId);
      return getPreparedSummaryTelemetry(transferId);
    }), signal || new AbortController().signal);
    // Optional diagnostics may still describe pre-capture progress. Bind every
    // part/final receipt to the verified input, not that earlier nullable count;
    // the large endpoint rejects a telemetry/totalChars mismatch before routing.
    const telemetry = preparedTelemetry ? { ...preparedTelemetry, character_count: conversation.length } : null;
    checkTransferOperation(operation);
    checkTransferDeadline(deadlineAt);
    if (conversation.length > 1_000_000 && conversation.length <= 4_000_000 && routeTicket === undefined) {
      await checkTransferSource(operation);
      routeTicket = await requestMultipartRoute(conversation, signal, deadlineAt);
      checkTransferOperation(operation);
      checkTransferDeadline(deadlineAt);
    }
    const result = await globalThis.CapLargeTransfer.summarize({ conversation, transferId, signal,
      deadlineAt: deadlineAt || Infinity,
      onProgress(progress) {
        if (signal?.aborted || !Number.isInteger(operation?.sourceTabId)) return;
        try { chrome.tabs.sendMessage(operation.sourceTabId, { type: "LARGE_SUMMARY_PROGRESS", transferId,
          ...progress }).catch(() => {}); } catch {}
      },
      post: async function post(payload, { signal: requestSignal, deadlineAt: requestDeadline, recovery }) {
        const requestStarted = recovery?.requestStarted ?? nowMs();
        // A failed part/final request gets one normal retry. The orchestrator
        // may grant one extra pre-header transport recovery to a specific part.
        // The recovery keeps its original checkpoint and cannot retry itself.
        let expiresAt = Math.min(requestDeadline, Date.now() + 110000);
        const logEntry = recovery?.logEntry ?? { phase: payload.large.phase, index: payload.large.index ?? payload.large.total,
          total: payload.large.total, stage: "request", started_ms: Math.max(0, Math.round(requestStarted - started)) };
        let preHeaderFailures = 0;
        checkpoint(logEntry, { deadline_remaining_ms: expiresAt - Date.now() });
        for (let attempt = recovery ? 3 : 1; attempt <= (recovery ? 3 : 2); attempt++) {
          const attemptStarted = nowMs();
          const controller = new AbortController();
          const diagnostics = { version: 1, last_operation: "summary_request" };
          const debug = { attempt_id: transferId, started_at: new Date().toISOString(), phase: "request",
            large_phase: payload.large.phase, part_index: payload.large.index ?? payload.large.total, part_count: payload.large.total, attempt };
          let requestSent = false, responseReceived = false, retryAfterMs = 60000;
          const onAbort = () => controller.abort(requestSignal.reason);
          requestSignal.addEventListener("abort", onAbort, { once: true });
          if (requestSignal.aborted) onAbort();
          // Include upload/response transit around the server's 75s model budget;
          // a live slow-part timeout arrived after 94s with intact NDJSON framing.
          const timer = setTimeout(() => controller.abort(), Math.max(0, expiresAt - Date.now()));
          const check = () => {
            checkTransferOperation(operation);
            checkTransferDeadline(deadlineAt);
            if (Date.now() >= expiresAt) controller.abort();
            controller.signal.throwIfAborted();
          };
          try {
            checkTransferOperation(operation);
            await checkTransferSource(operation);
            check();
            // Recheck each part: consent may change during a long transfer.
            const requestTelemetry = await hasTelemetryConsent() ? telemetry : null;
            check();
            const body = JSON.stringify({ ...payload, ...(requestTelemetry ? { telemetry: requestTelemetry } : {}) });
            if (new TextEncoder().encode(body).length > 3000000)
              throw Object.assign(new Error("Large-chat part exceeds the request bound."), { code: "request_too_large" });
            // Source checks and wire preparation can themselves consume the
            // reserved time. If recovery can no longer fit, keep the original
            // failed outcome without dispatching a shortened provider race.
            if (recovery && Date.now() >= recovery.notAfter) {
              checkpoint(logEntry, recovery.terminalChanges);
              return { partError: recovery.originalFailure };
            }
            const fetchedAt = nowMs();
            requestCount++;
            requestSent = true;
            const target = SUMMARY_BACKEND_URL.replace(/\/summarize$/, "/large-summary");
            const response = await fetch(requestTelemetry ? target + "?cc_try=" + attempt : target, {
              method: "POST", credentials: "omit", redirect: "error", signal: controller.signal,
              headers: { ...localPreviewAuthHeaders(SUMMARY_BACKEND_URL.replace(/\/summarize$/, "/large-summary")), "Content-Type": "application/json", "Accept": "application/x-ndjson" + (routeTicket ? "; cap-route=" + routeTicket : ""),
                "X-Cap-Context-Client": SUMMARY_CLIENT_HEADER }, body
            });
            responseReceived = true;
            if (response.status === 429) {
              // The large endpoint asks for 60s; honor seconds or an HTTP date
              // without shortening the server's wait to the usual 2s backoff.
              const retryAfter = response.headers?.get("retry-after")?.trim();
              const seconds = Number(retryAfter), retryAt = Date.parse(retryAfter);
              if (retryAfter && seconds >= 0) retryAfterMs = seconds * 1000;
              else if (Number.isNaN(seconds) && Number.isFinite(retryAt)) retryAfterMs = Math.max(0, retryAt - Date.now());
            }
            checkpoint(logEntry, { stage: "headers", http_status: response.status, headers_ms: nowMs() - requestStarted });
            Object.assign(debug, { phase: "response_headers", http_status: response.status,
              headers_ms: Math.round(nowMs() - attemptStarted) });
            const vercelId = response.headers?.get("x-vercel-id");
            if (typeof vercelId === "string" && /^[a-zA-Z0-9:;._=-]{1,160}$/.test(vercelId)) debug.vercel_request_id = vercelId;
            globalThis.CapTransferDiagnostics?.update(diagnostics, { summary_http_status: response.status,
              summary_fetch_ms: Math.round(nowMs() - fetchedAt), last_operation: "summary_response" });
            fetchMs += nowMs() - fetchedAt;
            check();
            recordKnownTransferTelemetryStage(transferId, "summary_response_started");
            if (!response.ok) throw await createSummaryBackendError(response);
            const parsedAt = nowMs();
            const data = await readSummaryResponse(response, check, debug);
            parseMs += nowMs() - parsedAt;
            check();
            debug.phase = "summary_validation";
            if (data?.status === 429 && Number.isSafeInteger(data.retryAfterMs) && data.retryAfterMs >= 0)
              retryAfterMs = data.retryAfterMs;
            if (data?.ok === false || data?.code && !data?.summary?.trim())
              throw createSummaryBackendPayloadError(data, data.status || response.status);
            // Validate here as well as in the orchestrator so a malformed part
            // retains the HTTP/body evidence before sibling requests are stopped.
            if (typeof data?.summary !== "string" || !data.summary.trim() || data.summary.length > 60000
                || (payload.large.phase === "part" && (typeof data.receipt !== "string" || !data.receipt || data.receipt.length > 4000)))
              throw Object.assign(new Error("Invalid large summary result."), { code: "summary_invalid_response" });
            await checkTransferSource(operation);
            checkpoint(logEntry, { stage: "completed", elapsed_ms: nowMs() - requestStarted,
              provider: data.timing?.provider, provider_ms: data.timing?.totalMs,
              openrouter_ms: data.timing?.openrouterMs, tokenharbor_ms: data.timing?.tokenharborMs });
            return payload.large.phase === "part" ? { summary: data.summary, receipt: data.receipt } : data;
          } catch (error) {
            const interruptedBody = error.summaryResponseInterrupted === true && !controller.signal.aborted;
            const transientFailure = (error.summaryServiceFailure && (error.status === 429 || error.status >= 500))
              || (requestSent && (controller.signal.aborted || (!responseReceived && error.name === "TypeError")));
            const retryDelayMs = error.status === 429 ? retryAfterMs : 2000;
            const retry = attempt === 1 && !failureRecorded && !requestSignal.aborted
              && (interruptedBody ? Date.now() < expiresAt : transientFailure && Date.now() + retryDelayMs < requestDeadline);
            // Only two actual fetch rejections before headers qualify. A lost
            // response does not prove the server did no work. Never grant an
            // extra attempt for a timeout, HTTP/provider error or body read.
            if (requestSent && !responseReceived && error.name === "TypeError" && !error.summaryServiceFailure
                && !controller.signal.aborted && Date.now() < expiresAt) preHeaderFailures++;
            const deferTransport = !recovery && attempt === 2 && preHeaderFailures === 2
              && payload.large.phase === "part" && payload.large.totalChars <= 4000000
              && !failureRecorded && !requestSignal.aborted;
            // The initiating request owns the diagnosis. Do not close the
            // original checkpoint while the orchestrator can still recover it.
            const terminalChanges = { stage: failureRecorded || requestSignal.aborted ? "cancelled" : "failed",
              elapsed_ms: nowMs() - requestStarted, deadline_remaining_ms: expiresAt - Date.now(),
              error_code: globalThis.CapTransferDiagnostics?.errorCode(error, controller.signal.aborted ? "summary_timeout"
                : responseReceived ? "summary_invalid_response" : "summary_transport_failed") };
            if (!retry && !deferTransport) checkpoint(logEntry, terminalChanges);
            if (failureRecorded || requestSignal.aborted) throw error;
            Object.assign(debug, { elapsed_ms: Math.round(nowMs() - attemptStarted),
              deadline_remaining_ms: Math.max(0, expiresAt - Date.now()), aborted: controller.signal.aborted });
            const fallback = controller.signal.aborted ? "summary_timeout" : error.summaryServiceFailure ? "summary_failed"
              : responseReceived ? "summary_invalid_response" : "summary_transport_failed";
            globalThis.CapTransferDiagnostics?.update(diagnostics, {
              ...globalThis.CapTransferDiagnostics?.errorDetails(error, responseReceived ? "summary_response" : "summary_request"),
              error_code: globalThis.CapTransferDiagnostics?.errorCode(error, fallback),
              error_origin: responseReceived && (debug.http_status >= 400 || error.summaryServiceFailure) ? "summary_service" : "background",
              summary_ms: debug.elapsed_ms });
            if (requestSent) {
              // Reuse the deployed two-record bound across the whole transfer.
              // Successful retries retain evidence without persisting any content.
              try { logSummaryResponseFailure(debug, error); } catch {}
              try {
                const record = responseFailures.length < 2
                  ? makeSummaryResponseFailure(debug, error, responseFailures.length + 1, requestSignal, expiresAt, deadlineAt) : null;
                if (record) {
                  responseFailures.push(record);
                  recordKnownSummaryResponseFailures(transferId, responseFailures);
                }
              } catch {}
            }
            if (retry) {
              if (!interruptedBody) {
                // The phase's abort signal also cancels the delay if a sibling or user stops work.
                await new Promise((resolve, reject) => {
                  const onCancel = () => { clearTimeout(delay); reject(requestSignal.reason); };
                  const delay = setTimeout(() => { requestSignal.removeEventListener("abort", onCancel); resolve(); }, retryDelayMs);
                  requestSignal.addEventListener("abort", onCancel, { once: true });
                  if (requestSignal.aborted) onCancel();
                });
                expiresAt = Math.min(requestDeadline, Date.now() + 110000);
              }
              continue;
            }
            if (responseFailures.length) diagnostics.summary_response_failures = responseFailures.map(record => ({ ...record }));
            error.diagnostics = globalThis.CapTransferDiagnostics?.validate(diagnostics) || null;
            if (deferTransport) return {
              partError: error,
              retryTransport: notAfter => post(payload, { signal: requestSignal, deadlineAt: requestDeadline,
                recovery: { requestStarted, logEntry, notAfter, terminalChanges, originalFailure: error } }),
              abandonTransport: () => checkpoint(logEntry, terminalChanges)
            };
            // Never substitute raw text for cancellation, access denial or invalid receipts.
            if (payload.large.phase === "part" && (transientFailure || interruptedBody
                || (error.contextLengthExceeded && payload.large.totalChars > 4000000)))
              return { partError: error };
            failureRecorded = true;
            throw error;
          } finally {
            clearTimeout(timer);
            requestSignal.removeEventListener("abort", onAbort);
          }
        }
      }
    });
    checkTransferOperation(operation);
    await checkTransferSource(operation);
    checkTransferDeadline(deadlineAt);
    if (result.rawParts) {
      // A local mix has no final model or signed completion receipt.
      return { summary: result.summary, timing: { source: "local", summaryMs: Math.round(nowMs() - started),
        backend: { fallback: { used: true }, largeChat: { parts: result.partCount, rawParts: result.rawParts, requests: requestCount } } } };
    }
    // Parts never touch summaryProofs. Only the server-verified final receipt
    // authenticates the completed handoff and may advance summary accounting.
    const confirmation = sanitizeSummaryConfirmation({
      summary_proof: result.summaryProofV3 || result.summaryProofV2 || result.summaryProof,
      ...(result.summaryProofV3 || result.summaryProofV2 ? { summary_confirmed_at: result.summaryConfirmedAt } : {}),
      ...(result.summaryProofV3 ? { model: result.summaryModel } : {})
    });
    if (telemetry && confirmation) {
      await persistSummaryReceipt(transferId, telemetry, confirmation, signal || new AbortController().signal);
    }
    return { summary: result.summary, timing: { source: "backend", status: 200,
      summaryMs: Math.round(nowMs() - started), fetchMs: Math.round(fetchMs), parseMs: Math.round(parseMs),
      chars: result.summary.length, requestChars: conversation.length, backendInputChars: conversation.length,
      backend: { ...result.timing, largeChat: { parts: result.partCount, requests: requestCount } } } };
  } catch (error) {
    // Preparation/splitting can fail before any HTTP request exists.
    error.diagnostics ||= getBackgroundFailureDiagnostics(error, "summary_request");
    throw error;
  } finally { stopKeepAlive(); }
}

// Keep this opaque server decision in the current transfer only. A failure must
// not reclassify each part or consume any of the provider retry allowance.
async function requestMultipartRoute(conversation, signal, deadlineAt) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(cancel, Math.min(2000, (deadlineAt || Infinity) - Date.now()));
  try {
    signal?.throwIfAborted();
    const url = SUMMARY_BACKEND_URL.replace(/\/summarize$/, "/large-summary");
    const sample = globalThis.CapSummaryRequestLimits.decisionSample(conversation);
    const response = await fetch(url + "?cc_route=1", {
      method: "POST", credentials: "omit", redirect: "error", signal: controller.signal,
      headers: { ...localPreviewAuthHeaders(url), "Content-Type": "application/json", "X-Cap-Context-Client": SUMMARY_CLIENT_HEADER },
      body: JSON.stringify({ totalChars: conversation.length, sample })
    });
    const ticket = response.ok && (await response.json()).ticket;
    return validRouteTicket(ticket) || "mixed";
  } catch {
    signal?.throwIfAborted();
    return "mixed";
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}

function validRouteTicket(value) {
  return typeof value === "string" && /^[\w-]{1,512}\.[a-f0-9]{64}$/.test(value) ? value : null;
}

function persistSummaryReceipt(transferId, telemetry, confirmation, signal) {
  // Serialize the receipt before the final report without holding up paste.
  const receiptWrite = enqueueTelemetryWork(async () => {
    const active = activeTransferTelemetry.get(transferId);
    if (active) {
      summaryProofs.set(transferId, confirmation);
      activeTransferTelemetry.set(transferId, mergeTransferTelemetryEvents(active, { ...active, lastStage: "summary_completed" }));
    }
    await queueActiveTransferTelemetry({ ...telemetry, last_stage: "summary_completed", ...confirmation }, transferId, true);
  });
  if (deferredReports.has(transferId)) receiptWrite.catch(() => {});
  else return waitForSummaryTelemetry(receiptWrite, signal);
}

async function fetchSummaryFromBackend(conversationText, transferId = null, deadlineAt = null, requestSignal = null, payload = { conversation: conversationText }) {
  const startedAt = nowMs();
  const retryDeadlineAt = Math.min(Date.now() + SUMMARY_BACKEND_TIMEOUT_MS, deadlineAt || Infinity);
  const responseFailures = [];
  // Do not send the new, most expensive ordinary input again after a lost
  // stream. Existing <=2M callers retain their interrupted-body retry.
  let routeTicket;
  const maxAttempts = conversationText.length > SUMMARY_LEGACY_MAX_CHARS ? 1 : 2;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    requestSignal?.throwIfAborted();
    checkTransferDeadline(deadlineAt);
    try {
      const result = await fetchSummaryFromBackendOnce(conversationText, transferId, deadlineAt, requestSignal, payload, retryDeadlineAt, attempt, responseFailures, routeTicket);
      result.timing.attempt = attempt;
      result.timing.summaryMs = Math.round(nowMs() - startedAt);
      return result;
    } catch (error) {
      if (attempt === maxAttempts || error.compressedUpload || conversationText.length > 1000000 || !error.summaryResponseInterrupted) throw error;
      routeTicket = error.routeTicket;
      // Restart the whole response once, with the same identity and total time
      // budget. Partial output never becomes the completed summary.
    }
  }
}

async function encodeSummaryUpload(json, conversation, payload, signal) {
  const encoder = new TextEncoder();
  const bytes = encoder.encode(json);
  const oversized = bytes.length > SUMMARY_MAX_REQUEST_BYTES
    || (conversation.length > 1000000 && encoder.encode(conversation).length > SUMMARY_MAX_CONVERSATION_BYTES);
  if (!oversized) {
    if (conversation.length > SUMMARY_LEGACY_MAX_CHARS && !fitsSingleProviderRequest(conversation)) return null;
    return json;
  }
  if (conversation.length <= 1000000 || bytes.length > MAX_INFLATED_REQUEST_BYTES
    || typeof CompressionStream !== "function"
    || (!payload.messages && wrappedProviderBytes(conversation) > COMPRESSED_PROVIDER_MAX_BYTES)) return null;
  try {
    // Serialize first: JSON escapes lone surrogates before UTF-8 encoding.
    // A raw string Blob would replace them with U+FFFD. Gzip carries a CRC.
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"), { signal });
    const body = await new Response(stream).arrayBuffer();
    return body.byteLength <= SUMMARY_MAX_REQUEST_BYTES ? body : null;
  } catch {
    signal.throwIfAborted();
    return null; // Unsupported codec or local failure: keep the original for parts.
  }
}

async function fetchSummaryFromBackendOnce(conversationText, transferId = null, deadlineAt = null, requestSignal = null, payload = { conversation: conversationText }, retryDeadlineAt = Infinity, attempt = 1, responseFailures = [], routeTicket) {
  checkTransferDeadline(deadlineAt);
  const summaryStartedAt = nowMs();
  const diagnostics = { version: 1, diagnostics_revision: 3, last_operation: "summary_request" };
  let responseReceived = false, requestSent = false, compressed = false;
  const responseDebug = { attempt_id: transferId, started_at: new Date().toISOString(), phase: "request" };
  const controller = new AbortController();
  const onCancel = () => controller.abort(requestSignal.reason);
  requestSignal?.addEventListener("abort", onCancel, { once: true });
  if (requestSignal?.aborted) onCancel();
  const requestDeadlineAt = Math.min(Date.now() + SUMMARY_BACKEND_TIMEOUT_MS, deadlineAt || Infinity, retryDeadlineAt);
  const timeout = setTimeout(() => controller.abort(), Math.max(0, requestDeadlineAt - Date.now()));
  const canSplit = conversationText.length > 1000000;
  const silentDeadline = canSplit ? Date.now() + SINGLE_FIRST_ANSWER_MS : Infinity;
  const stillWaiting = () => requestSent && !responseDebug.summaryOutputStarted && !responseDebug.final_result
    && (!responseReceived || responseDebug.http_status === 200);
  const abortSilentRequest = () => {
    if (stillWaiting()) controller.abort();
  };
  const silentTimer = canSplit ? setTimeout(abortSilentRequest, SINGLE_FIRST_ANSWER_MS) : null;
  const stopServiceWorkerKeepAlive = startSummaryServiceWorkerKeepAlive();
  const checkSummaryDeadline = () => {
    checkTransferDeadline(deadlineAt);
    // Response/storage microtasks may run before an overdue abort timer.
    if (Date.now() >= requestDeadlineAt) controller.abort();
    if (Date.now() >= silentDeadline) abortSilentRequest();
    controller.signal.throwIfAborted();
  };

  try {
    // Capture normally prepares this identity before the AI request. A cold
    // worker/legacy attempt still gets the bounded storage recovery path.
    let telemetry = getPreparedSummaryTelemetry(transferId) || await waitForSummaryTelemetry(enqueueTelemetryWork(async () => {
      await restoreActiveTransferTelemetry();
      const active = activeTransferTelemetry.get(transferId);
      if (!active || active.status !== "started") return null;
      // Older workers persisted active events without a version. An existing
      // outbox envelope is the best available identity across an update.
      const queuedIdentity = (await readTelemetryOutbox()).find(entry => telemetryEntryIsCurrent(entry) && entry.payload.attempt_id === transferId)?.payload;
      active.extensionVersion = queuedIdentity?.extension_version || active.extensionVersion || chrome.runtime.getManifest?.().version || null;
      await persistActiveTransferTelemetry(transferId);
      const installId = await getOrCreateTelemetryInstallId();
      updatePreparedSummaryTelemetry(active, installId);
      return getPreparedSummaryTelemetry(transferId);
    }), controller.signal);
    if (!await hasTelemetryConsent()) telemetry = null;
    checkSummaryDeadline();
    const json = JSON.stringify({ ...payload, ...(telemetry ? { telemetry } : {}) });
    let requestBody = await encodeSummaryUpload(json, conversationText, payload, controller.signal);
    // Gzip yields to the event loop. A consent change during compression
    // must take effect before we dispatch any telemetry.
    if (requestBody && typeof requestBody !== "string" && telemetry && !await hasTelemetryConsent()) {
      requestBody = await encodeSummaryUpload(JSON.stringify(payload), conversationText, payload, controller.signal);
    }
    checkSummaryDeadline();
    if (!requestBody) {
      throw Object.assign(new Error("This chat is too large to send for an AI summary. Our request limit is 4.4 MB."), {
        code: "request_too_large", diagnosticCode: "request_too_large", requestBodyTooLarge: true
      });
    }
    compressed = typeof requestBody !== "string";
    const fetchStartedAt = nowMs();
    requestSent = true;
    const response = await fetch(SUMMARY_BACKEND_URL, {
      method: "POST",
      credentials: "omit",
      redirect: "error", // Never forward conversation text to another origin on a redirect.
      headers: {
        ...localPreviewAuthHeaders(SUMMARY_BACKEND_URL),
        "Content-Type": compressed ? GZIP_CONTENT_TYPE : "application/json",
        // Existing backends still recognize NDJSON; newer ones can return
        // model metadata once this worker can bind its receipt to the issuer.
        "Accept": "application/x-ndjson; cap-bound-models=1" + (canSplit ? "; cap-network-parts=1" : "") + (routeTicket ? "; cap-route=" + routeTicket : ""),
        "X-Cap-Context-Client": SUMMARY_CLIENT_HEADER
      },
      body: requestBody,
      signal: controller.signal
    });
    responseReceived = true;
    if (conversationText.length >= 1_000_000) {
      routeTicket = validRouteTicket(response.headers?.get("x-cap-summary-route")) || routeTicket;
    }
    responseDebug.phase = "response_headers";
    responseDebug.headers_at = new Date().toISOString();
    responseDebug.http_status = response.status;
    responseDebug.headers_ms = Math.round(nowMs() - summaryStartedAt);
    responseDebug.format = response.headers?.get("content-type")?.includes("application/x-ndjson") ? "ndjson" : "json";
    const vercelId = response.headers?.get("x-vercel-id");
    if (typeof vercelId === "string" && /^[a-zA-Z0-9:;._=-]{1,160}$/.test(vercelId)) responseDebug.vercel_request_id = vercelId;
    globalThis.CapTransferDiagnostics?.update(diagnostics, { summary_http_status: response.status,
      summary_fetch_ms: Math.round(nowMs() - fetchStartedAt), last_operation: "summary_response" });
    checkSummaryDeadline();
    recordKnownTransferTelemetryStage(transferId, "summary_response_started");
    const fetchMs = Math.round(nowMs() - fetchStartedAt);

    if (!response.ok) {
      throw await createSummaryBackendError(response);
    }

    const parseStartedAt = nowMs();
    const data = await readSummaryResponse(response, checkSummaryDeadline, responseDebug);
    responseDebug.phase = "summary_validation";
    const parseMs = Math.round(nowMs() - parseStartedAt);
    if (data?.ok === false || (data?.code && !data?.summary?.trim())) {
      const error = createSummaryBackendPayloadError(data, data?.status || response.status);
      if (responseDebug.summaryOutputStarted) error.summaryOutputStarted = true;
      throw error;
    }
    if (!data.summary?.trim()) throw Object.assign(new Error("Backup summarizer returned no summary."), { diagnosticCode: "summary_empty" });
    responseDebug.phase = "summary_confirmation";
    const confirmation = sanitizeSummaryConfirmation({
      summary_proof: data.summaryProofV3 || data.summaryProofV2 || data.summaryProof,
      ...(data.summaryProofV3 || data.summaryProofV2 ? { summary_confirmed_at: data.summaryConfirmedAt } : {}),
      ...(data.summaryProofV3 ? { model: data.summaryModel } : {})
    });
    if (telemetry && confirmation) {
      await persistSummaryReceipt(transferId, telemetry, confirmation, controller.signal);
    }

    checkSummaryDeadline();
    const summary = data.summary.trim();
    const timing = {
      source: "backend",
      status: response.status,
      attempt: 1,
      summaryMs: Math.round(nowMs() - summaryStartedAt),
      fetchMs,
      parseMs,
      chars: summary.length,
      requestChars: conversationText.length,
      backendInputChars: data.timing?.inputChars || null,
      backend: data.timing || null
    };
    return { summary, timing, ...(responseFailures.length ? { diagnostics: { version: 1,
      summary_response_failures: responseFailures.map(record => ({ ...record })) } } : {}) };
  } catch (error) {
    responseDebug.elapsed_ms = Math.round(nowMs() - summaryStartedAt);
    responseDebug.deadline_remaining_ms = Math.max(0, requestDeadlineAt - Date.now());
    let failure = error;
    try { checkSummaryDeadline(); } catch (deadlineError) { failure = deadlineError; }
    responseDebug.aborted = controller.signal.aborted;
    if (compressed && !controller.signal.aborted) failure.compressedUpload = true;
    // A reset never erases prior output. Only transport failures qualify,
    // never malformed data, receipt errors, or cancellation by the caller.
    if (responseDebug.summaryOutputStarted) failure.summaryOutputStarted = true;
    const timedOut = controller.signal.aborted || error?.name === "TimeoutError";
    const interrupted = !responseReceived ? error?.name === "TypeError" : error?.summaryResponseInterrupted;
    const gatewayTimeout = [408, 504].includes(responseDebug.http_status) && error?.code === "summary_failed";
    if (canSplit && !requestSignal?.aborted && !failure.summaryOutputStarted
        && ((stillWaiting() && (timedOut || interrupted)) || gatewayTimeout)) failure.retryAsParts = true;
    if (responseReceived || requestSent) {
      // Reporting is optional. Even broken storage/console hooks must not
      // suppress the original error, retry, local carry or deadline handling.
      try { logSummaryResponseFailure(responseDebug, error); } catch {}
      try {
        const record = makeSummaryResponseFailure(responseDebug, error, attempt, requestSignal, requestDeadlineAt, deadlineAt);
        if (record && responseFailures.length < 2) responseFailures.push(record);
        if (responseFailures.length) {
          diagnostics.summary_response_failures = responseFailures.map(entry => ({ ...entry }));
          recordKnownSummaryResponseFailures(transferId, responseFailures);
        }
      } catch {}
    }
    const fallback = controller.signal.aborted ? "summary_timeout" : responseReceived ? "summary_invalid_response" : "summary_transport_failed";
    globalThis.CapTransferDiagnostics?.update(diagnostics, { summary_ms: Math.round(nowMs() - summaryStartedAt),
      ...globalThis.CapTransferDiagnostics?.errorDetails(failure, responseReceived ? "summary_response" : "summary_request"),
      error_code: globalThis.CapTransferDiagnostics?.errorCode(failure, fallback),
      error_origin: responseReceived && (diagnostics.summary_http_status >= 400 || failure.summaryServiceFailure) ? "summary_service" : "background" });
    failure.diagnostics = globalThis.CapTransferDiagnostics?.validate(diagnostics) || null;
    if (requestSent && conversationText.length >= 1_000_000) failure.routeTicket = routeTicket || "mixed";
    throw failure;
  } finally {
    clearTimeout(timeout);
    clearTimeout(silentTimer);
    requestSignal?.removeEventListener("abort", onCancel);
    stopServiceWorkerKeepAlive();
  }
}

async function waitForSummaryTelemetry(work, signal) {
  let timeout, onAbort;
  try {
    return await Promise.race([
      work.catch(() => null),
      new Promise(resolve => {
        onAbort = () => resolve(null);
        if (signal.aborted) return onAbort();
        signal.addEventListener("abort", onAbort, { once: true });
        timeout = setTimeout(onAbort, SUMMARY_TELEMETRY_WAIT_MS);
      })
    ]);
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", onAbort);
  }
}

function startSummaryServiceWorkerKeepAlive() {
  let stopped = false;
  let keepAliveTimer = null;

  const pingRuntime = () => {
    if (stopped) return;
    try {
      // Chromium resets the MV3 worker idle timer when an extension API call begins.
      chrome.runtime.getPlatformInfo?.(() => void chrome.runtime.lastError);
    } catch {
      // Firefox and test shims may not expose this optional API; the streamed response still remains valid.
    }
    keepAliveTimer = setTimeout(pingRuntime, SUMMARY_SERVICE_WORKER_KEEPALIVE_MS);
  };

  keepAliveTimer = setTimeout(pingRuntime, SUMMARY_SERVICE_WORKER_KEEPALIVE_MS);
  return () => {
    stopped = true;
    if (keepAliveTimer) clearTimeout(keepAliveTimer);
  };
}

async function createSummaryBackendError(response) {
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    // Error bodies are optional; never expose an unparsed provider or platform response.
  }

  return createSummaryBackendPayloadError(payload, response.status);
}

function createSummaryBackendPayloadError(payload, status) {
  const code = typeof payload?.code === "string" ? payload.code : "summary_failed";
  const safeBackendMessage = typeof payload?.error === "string" && payload.error.length <= 240
    ? payload.error
    : "";
  const publicMessages = {
    conversation_too_large: safeBackendMessage || "This conversation is too large for Cap Context to transfer.",
    request_too_large: "This conversation is too large for Cap Context to transfer.",
    rate_limited: Number.isSafeInteger(payload?.retryAfterMs)
      ? "The summary provider is busy. Please try again later."
      : "Too many transfers were started from this network. Wait a moment, then try again.",
    service_busy: "Cap Context is busy right now. Wait a moment, then try again.",
    client_not_allowed: "This Cap Context extension version could not access the summary service."
  };
  const error = new Error(publicMessages[code] || "Cap Context could not create the summary. Please try again.");
  error.diagnostics = globalThis.CapTransferDiagnostics?.validate(payload?.diagnostics) || undefined;
  error.code = code;
  error.summaryServiceFailure = true;
  error.status = Number(status) || 500;
  if (error.status === 502 && code === "summary_failed" && payload?.retryAsParts === true) error.retryAsParts = true;
  if (error.status === 413 && code === "summary_failed" && payload?.contextLengthExceeded === true)
    error.contextLengthExceeded = true;
  return error;
}

function getCachedSummaryEntry(conversationText) {
  const cached = summaryCache.get(conversationText);
  if (!cached) return null;

  if (Date.now() > cached.expiresAt) {
    summaryCache.delete(conversationText);
    return null;
  }

  return cached;
}

function createCacheHitSummaryResult(cachedEntry) {
  const summary = cachedEntry?.result?.summary?.trim();
  if (!summary) return null;

  const originalTiming = cachedEntry.result.timing && typeof cachedEntry.result.timing === "object"
    ? cachedEntry.result.timing
    : {};
  return {
    summary,
    timing: {
      ...originalTiming,
      source: "cache",
      cacheHit: true,
      cacheAgeMs: Math.max(0, Date.now() - cachedEntry.cachedAt),
      originalSource: originalTiming.source || null,
      originalSummaryMs: originalTiming.summaryMs ?? null,
      summaryMs: 0,
      fetchMs: 0,
      parseMs: 0,
      chars: summary.length
    }
  };
}

function cacheSummaryResult(conversationText, result) {
  const summary = result?.summary?.trim();
  if (!summary) return;

  const cachedAt = Date.now();
  summaryCache.set(conversationText, {
    result: {
      summary,
      timing: result.timing && typeof result.timing === "object" ? result.timing : null
    },
    cachedAt,
    expiresAt: cachedAt + SUMMARY_CACHE_TTL_MS
  });

  while (summaryCache.size > SUMMARY_CACHE_MAX_ENTRIES) {
    const oldestKey = summaryCache.keys().next().value;
    summaryCache.delete(oldestKey);
  }
}

function checkTransferDeadline(deadlineAt) {
  if (deadlineAt && Date.now() >= deadlineAt) throw createTransferTimeoutError();
}

function createTransferTimeoutError() {
  const error = new Error("Transfer timed out. Please try again.");
  error.code = "transfer_timeout";
  return error;
}

async function transferToDestination(destinationId, text, preparedTabId = null, transferId = null,
  deferFinalActivation = false, deadlineAt = null, sourceTab = null, localDirect = false) {
  const trace = createBackgroundTrace();
  trace.localDirect = localDirect;
  trace.diagnostics = { version: 1, diagnostics_revision: 3 };
  globalThis.CapTransferDiagnostics?.event(trace.diagnostics, "paste_start", 0, "delivery_events");
  recordDeliveryDiagnostics(transferId, destinationId, sourceTab, trace.diagnostics);
  try {
    const result = await transferToDestinationObserved(destinationId, text, preparedTabId, transferId,
      deferFinalActivation, deadlineAt, sourceTab, trace);
    saveFirstDestinationInjectionFailure(trace);
    globalThis.CapTransferDiagnostics?.update(trace.diagnostics, { delivery_ms: Math.round(nowMs() - trace.startedAt) });
    recordDeliveryDiagnostics(transferId, destinationId, sourceTab, trace.diagnostics);
    return { ...result, diagnostics: globalThis.CapTransferDiagnostics?.snapshot(trace.diagnostics) || null };
  } catch (error) {
    if (error.code === "paste_unconfirmed" && trace.operation?.pasteCheckpoint) {
      trace.operation.unconfirmedPasteTabId = trace.operation.pasteCheckpoint.tabId;
      if (isLostPasteReply(trace, error)) {
        // A lost reply may leave the receiver running. Revoke its automatic
        // write guard without touching any existing draft or its Copy Summary.
        const tabId = trace.operation.unconfirmedPasteTabId;
        if (trace.operation.tabIds.has(tabId) && trace.operation.createdTabIds.has(tabId)) {
          try { chrome.tabs.sendMessage(tabId, { type: "CANCEL_TRANSFER", transferId, preservePasteBackup: true },
            { frameId: 0 }).catch(() => {}); } catch {}
        }
        await revealUnconfirmedBackgroundDestination(trace);
      }
    }
    globalThis.CapTransferDiagnostics?.update(trace.diagnostics, { delivery_ms: Math.round(nowMs() - trace.startedAt) });
    if (!trace.diagnostics.error_code) globalThis.CapTransferDiagnostics?.failure(trace.diagnostics, error, "background", nowMs() - trace.startedAt);
    saveFirstDestinationInjectionFailure(trace);
    error.diagnostics = globalThis.CapTransferDiagnostics?.snapshot(trace.diagnostics) || null;
    recordDeliveryDiagnostics(transferId, destinationId, sourceTab, trace.diagnostics);
    throw error;
  }
}

function isLostPasteReply(trace, error) {
  return ["message_reply_missing", "message_reply_invalid", "message_transport_failed", "message_timeout"].includes(error.diagnosticCode)
    && ["missing", "invalid", "transport_failed", "timeout"].includes(trace.diagnostics.message_reply);
}

async function revealUnconfirmedBackgroundDestination(trace) {
  const operation = trace.operation;
  const checkpoint = operation?.pasteCheckpoint;
  const reveal = checkpoint?.failureReveal;
  // A native lost/invalid reply is not permission to re-paste. If the
  // destination was already revealed (e.g. ChatGPT), leave it alone.
  if (!reveal?.armed || reveal.departed || checkpoint.reloadRelease) return;
  const deadline = Math.min(trace.deadlineAt || Infinity, Date.now() + 1000);
  const eligible = () => transferOperations.get(operation.transferId) === operation
    && operation.pasteCheckpoint === checkpoint && !reveal.departed
    && operation.tabIds.has(reveal.tabId) && operation.createdTabIds.has(reveal.tabId)
    && Date.now() < deadline && !operation.controller.signal.aborted;
  const matches = (source, target, window) => eligible() && source?.active === true
    && !sourceChatDeparted(operation, source) && source.windowId === reveal.windowId
    && window?.focused === true && target?.active === false && target.windowId === reveal.windowId
    && !target.pendingUrl && sameDestinationLanding(reveal.url, target.url);
  const readTabs = () => Promise.all([chrome.tabs.get(operation.sourceTabId), chrome.tabs.get(reveal.tabId),
    chrome.windows.get(reveal.windowId)]);
  let timer;
  try {
    await Promise.race([(async () => {
      if (!matches(...await readTabs())) return;
      const reply = await sendMessageBeforeDeadline(operation.sourceTabId, {
        type: "CHECK_SOURCE_CHAT_OWNER", transferId: operation.transferId, forUnconfirmedReveal: true
      }, deadline, "source copy recovery", operation, { frameId: 0 });
      if (reply?.ownsSourceChat !== true || !matches(...await readTabs())) return;
      checkTransferOperation(operation);
      // Do not focus a window or open another tab. Visibility reveals the
      // existing destination's Copy Summary if its original receiver survived;
      // otherwise the source error still leaves its own copy available.
      await chrome.tabs.update(reveal.tabId, { active: true });
    })(), new Promise(resolve => { timer = setTimeout(resolve, Math.max(0, deadline - Date.now())); })]);
  } catch { /* Optional presentation must not replace the original failure. */ }
  finally { clearTimeout(timer); }
}

async function transferToDestinationObserved(
  destinationId,
  text,
  preparedTabId = null,
  transferId = null,
  deferFinalActivation = false,
  deadlineAt = null,
  sourceTab = null,
  trace = createBackgroundTrace()
) {
  const operation = getTransferOperation(transferId, sourceTab, deadlineAt);
  if (operation) {
    operation.destinationId = destinationId;
    operation.deliveryStarted = true;
    operation.pasteProgress = { diagnostics: trace.diagnostics, nativeSends: 0 };
  }
  checkTransferOperation(operation);
  if (!text?.trim()) {
    const error = new Error("Context summary text was not available.");
    error.code = "paste_failed";
    error.diagnosticCode = "paste_empty";
    throw error;
  }

  checkTransferDeadline(deadlineAt);
  if (trace.localDirect) checkTransferOperation(operation);
  else await checkTransferSource(operation);
  trace.deadlineAt = deadlineAt;
  trace.operation = operation;
  const destination = DESTINATIONS[destinationId];
  if (!destination) {
    const error = new Error("Unknown AI destination.");
    error.code = "destination_open_failed";
    error.diagnosticCode = "destination_unsupported";
    throw error;
  }

  const trimmedText = text.trim();
  let pasteResult = null;
  let destinationTabId = null;
  let preparedAttempted = false;

  if (preparedTabId) {
    operation?.tabIds.add(preparedTabId);
    globalThis.CapTransferDiagnostics?.event(trace.diagnostics, "destination_prepare", nowMs() - trace.startedAt, "delivery_events");
  }
  if (preparedTabId && await isPreparedDestinationTabUsable(preparedTabId, destinationId, operation, trace.diagnostics, true)) {
    if (trace.localDirect) checkTransferOperation(operation);
    else await checkTransferSource(operation);
    checkTransferDeadline(deadlineAt);
    preparedAttempted = true;
    destinationTabId = preparedTabId;
    markBackgroundTrace(trace, "prepared tab reused", { tabId: destinationTabId, destination: destinationId });
    try {
      pasteResult = await pasteIntoDestinationWithActivation(
        destinationTabId,
        destinationId,
        destination,
        trimmedText,
        transferId,
        trace
      );
    } catch (error) {
      checkTransferOperation(operation);
      // Sign-in recovery already owns the notice. Rebuilding it would refocus
      // the tab and invalidate a copy click still awaiting its clipboard result.
      if (error?.skipFreshDestination || ["user_cancelled", "paste_unconfirmed", "destination_chat_changed"].includes(error?.code)
          || isSignInRecovery(error?.diagnostics)) throw error;
      pasteResult = { ok: false, error: error?.message || "Prepared destination paste failed.",
        code: error.code, diagnosticCode: error.diagnosticCode, diagnostics: error.diagnostics };
    }
  } else if (preparedTabId) {
    if (trace.diagnostics.destination_auth_prompt === true) {
      await checkTransferSource(operation);
      checkTransferDeadline(deadlineAt);
      throw await createSignInRecoveryError(preparedTabId, destinationId, trimmedText, transferId, trace);
    }
    // These checks describe the rejected prepared tab, not its replacement.
    if (typeof trace.diagnostics.destination_platform_match === "boolean") {
      trace.diagnostics.prepared_diagnostics = { version: 1, diagnostics_revision: 3, claude_page: trace.diagnostics.claude_page,
        destination_auth_prompt: trace.diagnostics.destination_auth_prompt,
        destination_platform_match: trace.diagnostics.destination_platform_match,
        destination_route_allowed: trace.diagnostics.destination_route_allowed };
      delete trace.diagnostics.claude_page;
      delete trace.diagnostics.destination_platform_match;
      delete trace.diagnostics.destination_route_allowed;
      delete trace.diagnostics.destination_auth_prompt;
    }
    markBackgroundTrace(trace, "prepared tab rejected", {
      tabId: preparedTabId,
      destination: destinationId,
      reason: "missing_or_navigated"
    });
  }

  // A draft or authored history is intentional user state. Keep the existing
  // destination copy dialog rather than retrying in a fresh tab.
  const pasteErrorCode = pasteResult?.diagnostics?.error_code || globalThis.CapTransferDiagnostics?.errorCode(pasteResult);
  if (!pasteResult?.ok && isSignInRecovery(pasteResult?.diagnostics)) {
    throw await createSignInRecoveryError(destinationTabId, destinationId, trimmedText, transferId, trace);
  }
  if (!pasteResult?.ok && pasteErrorCode !== "editor_has_draft" && pasteResult?.code !== "destination_has_history") {
    if (pasteResult?.code === "user_cancelled") throw createTransferCancelledError();
    await checkTransferSource(operation);
    checkTransferDeadline(deadlineAt);
    const recoveringPreparedTab = Boolean(preparedTabId);
    if (preparedAttempted) {
      const previous = globalThis.CapTransferDiagnostics?.validate(pasteResult?.diagnostics);
      if (previous) {
        // These observations belong to the first editor. A fresh destination's
        // missing fields mean unobserved, not a carry-over draft or editor state.
        for (const key of Object.keys(previous)) {
          if (key !== "version" && key !== "last_operation") delete trace.diagnostics[key];
        }
        trace.diagnostics.prepared_diagnostics = previous;
      }
      globalThis.CapTransferDiagnostics?.update(trace.diagnostics, { recovery_error_code: previous?.error_code || globalThis.CapTransferDiagnostics?.errorCode(pasteResult) });
      delete trace.diagnostics.error_code;
      delete trace.diagnostics.error_origin;
      for (const key of ["claude_page", "destination_platform_match", "destination_route_allowed", "destination_message_count", "destination_auth_prompt"]) delete trace.diagnostics[key];
    }
    if (recoveringPreparedTab) markBackgroundTrace(trace, "fresh recovery");
    if (preparedAttempted) {
      console.debug(
        "[Context Generator Relay] Prepared destination paste failed; retrying in one fresh tab:",
        pasteResult?.error || "No paste response."
      );
    }
    const openLabel = recoveringPreparedTab ? "fresh fallback tab" : "tab";
    // Keep all creation inactive; the platform's explicit activation point
    // decides when to reveal it, including fresh recovery.
    const activateFreshTab = false;
    markBackgroundTrace(trace, `${openLabel} open start`, {
      destination: destinationId,
      active: activateFreshTab,
      previousError: preparedAttempted ? pasteResult?.error || "No paste response." : null
    });
    destinationTabId = await createDestinationTab(destination, {
      active: activateFreshTab,
      sourceTab,
      deadlineAt,
      operation
    });
    markBackgroundTrace(trace, `${openLabel} open done`, { tabId: destinationTabId });
    pasteResult = await pasteIntoDestinationWithActivation(
      destinationTabId,
      destinationId,
      destination,
      trimmedText,
      transferId,
      trace
    );
  }

  if (!pasteResult?.ok) {
    if (pasteResult?.code === "user_cancelled") throw createTransferCancelledError();
    if (isSignInRecovery(pasteResult?.diagnostics)) {
      throw await createSignInRecoveryError(destinationTabId, destinationId, trimmedText, transferId, trace);
    }
    const error = new Error(pasteResult?.error || `Could not paste into ${destination.name}.`);
    const destinationHasHistory = pasteResult?.code === "destination_has_history";
    error.code = destinationHasHistory ? pasteResult.code : "paste_failed";
    error.diagnosticCode = pasteResult?.diagnostics?.error_code || globalThis.CapTransferDiagnostics?.errorCode(pasteResult) || "unknown_error";
    // Offer manual copy only after automatic recovery is exhausted. Never put
    // a failure box in the first tab while a fresh-tab retry may still succeed.
    if (!destinationHasHistory && !["editor_has_draft", "conversation_changed", "transfer_timeout", "user_cancelled"].includes(error.diagnosticCode)) {
      chrome.tabs.sendMessage(destinationTabId, { type: "SHOW_PASTE_RECOVERY", destination: destinationId,
        text: trimmedText, transferId, deadlineAt }).catch(() => {});
    }
    throw error;
  }

  // The destination has acknowledged verified delivery. Focused destinations
  // need no further source-tab API round trip before returning that success.
  checkTransferOperation(operation);
  if (operation) {
    operation.verifiedPaste = { tabId: destinationTabId, destination: destinationId };
    clearPendingPasteTimer(operation.transferId);
  }
  if (!deferFinalActivation && !destination.focusBeforePaste && !trace.localDirect && operation?.pasteRevealedTabId !== destinationTabId) {
    markBackgroundTrace(trace, "final tab activate start", { tabId: destinationTabId });
    await activateDestinationTab(destinationTabId, deadlineAt, operation);
    markBackgroundTrace(trace, "final tab activate done", { tabId: destinationTabId });
  } else if (deferFinalActivation) {
    markBackgroundTrace(trace, "final tab activation deferred", { tabId: destinationTabId });
  } else {
    // Focused delivery already revealed this tab. A second activation both
    // wastes an API round-trip and yanks the user back if they switched away.
    markBackgroundTrace(trace, "destination already revealed", { tabId: destinationTabId });
  }
  checkTransferOperation(operation);
  // A badge is optional presentation, not an acknowledgement prerequisite.
  setBadge("OK", "#1f8f4d", 2500).catch(() => {});
  return {
    // Local UI signal only. A verified Send action doesn't need another copy
    // prompt in the source, and isn't part of the persisted timing data.
    ...(destinationId === "chatgpt" && pasteResult?.userSent === true ? { userSent: true } : {}),
    timing: {
      totalMs: Math.round(nowMs() - trace.startedAt),
      tabId: destinationTabId,
      paste: pasteResult?.timing || null
    },
    marks: trace.marks
  };
}

function isDestinationLandingUrl(url, destinationId) {
  if (getPlatformFromUrl(url) !== destinationId) return false;
  return DESTINATION_LANDING_PATHS[destinationId]?.includes(new URL(url).pathname.replace(/\/+$/, "") || "/") === true;
}

function destinationChatChangedError() {
  return Object.assign(new Error("The destination chat changed before pasting."), {
    code: "destination_chat_changed", diagnosticCode: "destination_not_new_chat"
  });
}

async function isPreparedDestinationTabUsable(tabId, destinationId, operation = null, diagnostics = null, forDelivery = false, forActivation = false) {
  try {
    const tab = await chrome.tabs.get(tabId);
    globalThis.CapTransferDiagnostics?.update(diagnostics, { destination_tab_status: tab?.status });
    const currentOrPendingUrl = tab?.pendingUrl || tab?.url || "";
    if (destinationId === "claude" && currentOrPendingUrl) {
      globalThis.CapTransferDiagnostics?.update(diagnostics, {
        claude_page: globalThis.CapTransferDiagnostics.claudePage(currentOrPendingUrl)
      });
    }
    const platformMatches = getPlatformFromUrl(currentOrPendingUrl) === destinationId;
    let routeAllowed = false;
    try { routeAllowed = Boolean(DESTINATION_LANDING_PATHS[destinationId]?.includes(new URL(currentOrPendingUrl).pathname.replace(/\/+$/, "") || "/")); }
    catch { /* An invalid URL is unusable; observing it must not cancel a live tab. */ }
    globalThis.CapTransferDiagnostics?.update(diagnostics, {
      destination_platform_match: platformMatches, destination_route_allowed: routeAllowed,
      destination_auth_prompt: isDestinationSignInUrl(currentOrPendingUrl, destinationId)
    });
    if (forDelivery && tab?.pendingUrl && !isDestinationSignInUrl(currentOrPendingUrl, destinationId)
        && isDestinationLandingUrl(tab.url, destinationId) && !(platformMatches && routeAllowed)) {
      throw destinationChatChangedError();
    }
    return platformMatches && routeAllowed;
  } catch (error) {
    if (error?.code === "destination_chat_changed") throw error;
    // Missing destinations are recoverable even if the removal event was lost.
    checkTransferOperation(operation);
    if (forActivation && isMissingDestinationTabError(error)
        && !(operation?.verifiedPaste?.tabId === tabId && operation.verifiedPaste.destination === destinationId)) {
      throw Object.assign(new Error("The destination tab was closed."), { diagnosticCode: "destination_tab_closed" });
    }
    return false;
  }
}

function isDestinationSignInUrl(url, destinationId) {
  if (getPlatformFromUrl(url) === destinationId
      && globalThis.CapTransferDiagnostics?.authPromptFromUrl(url) === true) return true;
  try {
    // External identity pages cannot receive our content script. Observe only
    // the selected platform's known auth host; no new host permission is needed.
    const parsed = new URL(url);
    const hosts = { chatgpt: ["auth.openai.com", "auth0.openai.com"], gemini: ["accounts.google.com"], grok: ["accounts.x.ai"] };
    return parsed.protocol === "https:" && Boolean(hosts[destinationId]?.includes(parsed.hostname));
  } catch { return false; }
}

function isSignInRecovery(diagnostics) {
  return diagnostics?.destination_auth_prompt === true
    && ["destination_not_new_chat", "editor_missing", "conversation_changed"].includes(diagnostics.error_code);
}

async function createSignInRecoveryError(tabId, destinationId, text, transferId, trace) {
  globalThis.CapTransferDiagnostics?.update(trace.diagnostics, { destination_auth_prompt: true,
    error_code: "destination_not_new_chat", error_origin: "destination" });
  // This message can only open our copy UI. Never dispatch PASTE_CONTEXT to a
  // known sign-in page or open another tab that would repeat the same redirect.
  try {
    // This recovery intentionally allows the already-open login tab. The normal
    // destination activation guard requires a new chat and cannot serve it.
    const tab = await activateDestinationTab(tabId, trace.deadlineAt, trace.operation);
    const url = tab?.pendingUrl || tab?.url;
    if (getPlatformFromUrl(url) === destinationId) {
      // Existing host access covers native login pages. External identity pages
      // keep source recovery; never inject into them or request broader access.
      const deadlineAt = Math.min(Date.now() + 3000, trace.deadlineAt || Infinity);
      await sendMessageWhenReady(tabId, { type: "SHOW_SIGN_IN_RECOVERY", destination: destinationId,
        text, transferId, deadlineAt }, 3000, DESTINATIONS[destinationId].name, trace);
    }
  } catch (error) {
    checkTransferOperation(trace.operation);
    if (["user_cancelled", "transfer_timeout"].includes(error?.code)) throw error;
    // Source copy recovery remains available if the tab closes or its UI is inaccessible.
  }
  return Object.assign(new Error(`Sign in to ${DESTINATIONS[destinationId].name} before pasting your transfer.`),
    { code: "paste_failed", diagnosticCode: "destination_not_new_chat",
      diagnostics: globalThis.CapTransferDiagnostics?.snapshot(trace.diagnostics) || null });
}

async function pasteIntoDestinationWithActivation(
  tabId,
  destinationId,
  destination,
  text,
  transferId,
  trace
) {
  if (trace?.localDirect) checkTransferOperation(trace?.operation);
  else await checkTransferSource(trace?.operation);
  checkTransferDeadline(trace?.deadlineAt);
  // Focus is a paste prerequisite on these destinations, independent of whether
  // final activation is deferred. The source sends this request only after
  // it has the complete carry and starts paste presentation.
  let localSettle = null;
  if ((destination.focusBeforePaste || trace?.localDirect) && trace?.operation?.pasteRevealedTabId !== tabId) {
    markBackgroundTrace(trace, "tab activate before paste start", { tabId });
    const activatedTab = await activateDestinationTab(tabId, trace?.deadlineAt, trace?.operation, trace?.operation,
      destinationId === "claude" ? trace?.diagnostics : null);
    if (isDestinationSignInUrl(activatedTab?.pendingUrl || activatedTab?.url, destinationId)) {
      throw await createSignInRecoveryError(tabId, destinationId, text, transferId, trace);
    }
    markBackgroundTrace(trace, "tab activate before paste done", { tabId });
    if (destination.activationSettleMs) {
      markBackgroundTrace(trace, "tab activation settle start", { tabId, settleMs: destination.activationSettleMs });
      if (trace?.localDirect) localSettle = delay(destination.activationSettleMs);
      else {
        await delay(destination.activationSettleMs);
        markBackgroundTrace(trace, "tab activation settle done", { tabId });
      }
    }
  }

  await checkTransferSource(trace?.operation);
  if (localSettle) {
    // Let the live source lookup overlap draft restoration. sendMessageWhenReady
    // still checks the source again immediately before dispatch.
    await localSettle;
    checkTransferOperation(trace.operation);
    markBackgroundTrace(trace, "tab activation settle done", { tabId });
  }
  checkTransferDeadline(trace?.deadlineAt);
  markBackgroundTrace(trace, "paste message start", { tabId, destination: destinationId });
  const pasteResult = await pasteIntoDestinationTab(
    tabId,
    destinationId,
    destination,
    text,
    transferId,
    trace
  );
  const pasteDiagnostics = globalThis.CapTransferDiagnostics?.validate(pasteResult?.diagnostics);
  if (pasteDiagnostics) Object.assign(trace.diagnostics ||= { version: 1 }, pasteDiagnostics);
  globalThis.CapTransferDiagnostics?.update(trace?.diagnostics, { message_reply: pasteResult?.ok ? "ack_success" : "ack_failed" });
  markBackgroundTrace(trace, "paste message done", { tabId, ok: pasteResult?.ok === true, responseTiming: pasteResult?.timing || null });
  if (pasteResult?.ok === false && pasteResult.code === "destination_chat_changed") throw destinationChatChangedError();
  // A page can change routes while its first composer still holds the carry.
  // Only an explicit pre-editor stop permits the ordinary fresh-tab recovery.
  if (pasteResult?.ok === false && pasteResult.code === "conversation_changed"
      && !(pasteDiagnostics?.editor_seen === false && pasteDiagnostics.editor_insert_attempted === false)) {
    throw Object.assign(createUnconfirmedPasteError(), { diagnosticCode: "conversation_changed" });
  }
  if (pasteResult?.ok === false && pasteResult.code === "paste_unconfirmed") {
    // The destination could not verify authority to write. Keep the same
    // no-replay/source-copy path as an unconfirmed delivery acknowledgement.
    throw Object.assign(createUnconfirmedPasteError(), { diagnosticCode: pasteDiagnostics?.error_code });
  }
  return pasteResult;
}

function recordDestinationObservation(operation, event, changes = {}, { destination = null, tabId = null, error = null, site = event } = {}) {
  try {
    if (!operation || (Number.isInteger(tabId) && !operation.tabIds.has(tabId))) return;
    const observedAt = Date.now();
    const contract = globalThis.CapTransferDiagnostics;
    if (!contract) return;
    const observed = operation.destinationDiagnostics ||= { version: 1 };
    const seen = operation.destinationDiagnosticSteps ||= new Set();
    const key = `${site}:${event}:${tabId ?? "new"}`;
    if (seen.has(key) || seen.size >= 12) return;
    seen.add(key);
    contract.update(observed, changes);
    if (error) {
      const details = contract.errorDetails(error, site);
      for (const field of ["error_type", "error_file", "error_line", "error_column", "failure_site"]) {
        contract.update(observed, { [field]: details[field] });
      }
      contract.update(observed, { recovery_error_code: contract.errorCode(error,
        site === "destination_activate" ? "destination_activation_failed" : "destination_open_failed"), error_origin: "background" });
    }
    const snapshot = contract.snapshot(observed);
    // Queue behind the initial identity even on a cold/stalled worker. Commit
    // within this queue slot so a later terminal report cannot overtake it.
    enqueueTelemetryWork(async () => {
      await restoreActiveTransferTelemetry();
      const active = activeTransferTelemetry.get(operation.transferId);
      if (active?.status !== "started" || activeTransferSourceTabs.get(operation.transferId) !== operation.sourceTabId
          || (destination && DESTINATIONS[active.destinationPlatform] !== destination)) return;
      const diagnostics = { ...(active.diagnostics || { version: 1 }), ...snapshot };
      contract.event(diagnostics, event, Math.max(0, observedAt - Date.parse(active.attemptedAt)), "delivery_events",
        error ? snapshot.recovery_error_code : null);
      const merged = mergeTransferTelemetryEvents(active, { ...active, diagnostics });
      activeTransferTelemetry.set(active.attemptId, merged);
      const installId = await getOrCreateTelemetryInstallId();
      updatePreparedSummaryTelemetry(merged, installId);
      await queueActiveTransferTelemetry(makeTelemetryPayload(merged, installId), active.attemptId);
    }).catch(() => {});
  } catch { /* Optional diagnosis must not alter native tab operations. */ }
}

async function prepareDestination(destinationId, deadlineAt = null, sourceTab = null, transferId = null, pickerClickedAt = null, preparation = { version: 1 }) {
  const receivedAt = Date.now();
  // A picker click supplies the shared origin. Other callers start at worker receipt.
  const origin = pickerClickedAt || receivedAt;
  const checkpoint = event => globalThis.CapTransferDiagnostics?.event(preparation, event, Date.now() - origin);
  checkpoint("admission");
  const operation = getTransferOperation(transferId, sourceTab, deadlineAt);
  if (operation) {
    operation.destinationId = destinationId;
    operation.preparingSourceUrl = operation.sourceUrl;
  }
  try {
    checkTransferOperation(operation);
    checkTransferDeadline(deadlineAt);
    const startedAt = nowMs();
    const destination = DESTINATIONS[destinationId];
    if (!destination) {
      throw Object.assign(new Error("Unknown AI destination."), { diagnosticCode: "destination_unsupported" });
    }

    const openedAt = Date.now();
    // Only reuse the browser's top-frame sender for this initial inactive tab.
    // Count worker wake-up time too. Recovery and paste still re-read live tabs.
    const age = Date.now() - pickerClickedAt;
    const pickerSource = operation && pickerClickedAt && age >= 0 && age < 150
      && sourceTab.active === true && sourceTab.status === "complete" && sourceTab.url && !sourceTab.pendingUrl
      && Number.isInteger(sourceTab.windowId) && Number.isInteger(sourceTab.index) && sourceTab.index >= 0
      ? sourceTab : null;
    const timing = { placementMs: 0, createMs: 0, createAttempts: 0 };
    if (pickerClickedAt) timing.clickToWorkerMs = Math.max(0, receivedAt - pickerClickedAt);
    const destinationTabId = await createDestinationTab(destination, { active: false, sourceTab, deadlineAt, operation, pickerSource, timing,
      checkpoint, retryRejectedCreate: Boolean(operation && pickerClickedAt) });
    if (destinationId === "chatgpt" && operation?.createdTabIds.has(destinationTabId)
        && !operation.controller.signal.aborted) {
      operation.incomingPickerWarmup = { tabId: destinationTabId, openedAt, until: Math.min(operation.expiresAt, openedAt + 15000) };
    }
    const openMs = Math.round(nowMs() - startedAt);
    warmDestinationTab(destinationTabId, destination, operation);
    return {
      tabId: destinationTabId,
      timing: { ...timing, openMs, tabId: destinationTabId, preparation }
    };
  } catch (error) {
    checkpoint("failure");
    throw error;
  } finally {
    if (operation) delete operation.preparingSourceUrl;
  }
}

async function createDestinationTab(destination, options = {}) {
  const openedAt = nowMs();
  options.checkpoint?.("destination_prepare");
  recordDestinationObservation(options.operation, "destination_prepare", {}, { destination });
  try {
    const checkedSource = options.pickerSource || await checkTransferSource(options.operation);
    let placement = {};
    if (Number.isInteger(options.sourceTab?.id)) {
      // The user can focus a different window while capture runs. Resolve the
      // source's current position rather than opening in Chrome's current window.
      const source = checkedSource?.id === options.sourceTab.id ? checkedSource : await chrome.tabs.get(options.sourceTab.id);
      const expected = options.operation?.preparingSourceUrl;
      if (expected && (!sameSourceChat(expected, source.url)
          || (source.pendingUrl && !sameSourceChat(expected, source.pendingUrl)))) {
        // Reuse the placement read; cancel the whole attempt, not just this
        // prepare, so a delayed fallback cannot open a tab for the old chat.
        cancelTransferOperation(options.operation, { sourceTabLost: true });
        throw createTransferCancelledError();
      }
      placement = { windowId: source.windowId, index: source.index + 1, openerTabId: source.id };
    }
    checkTransferOperation(options.operation);
    checkTransferDeadline(options.deadlineAt);
    let destinationTab;
    const requestedAt = nowMs();
    if (options.timing) {
      options.timing.placementMs += Math.round(requestedAt - openedAt);
      options.timing.createAttempts++;
    }
    try {
      options.checkpoint?.("destination_open");
      destinationTab = await chrome.tabs.create({
        url: destination.url,
        active: options.active !== false,
        ...placement
      });
      options.checkpoint?.("completed");
    } catch (error) {
      // Only a rejected native create can be retried. A slow or missing worker
      // reply may already own a tab. Refresh placement and all guards once.
      if (!options.retryRejectedCreate) throw error;
      options.checkpoint?.("failure");
      return createDestinationTab(destination, { ...options, pickerSource: null, retryRejectedCreate: false });
    } finally {
      if (options.timing) options.timing.createMs += Math.round(nowMs() - requestedAt);
    }
    if (options.operation?.controller.signal.aborted) {
      // Creation cannot be withdrawn once submitted. The user may already have
      // taken over the resulting tab; never remove a focused or repurposed tab.
      // Manual copy stops future work without closing even an already-submitted
      // recovery tab. The native create itself can no longer be withdrawn.
      if (options.operation.keepLateCreatedTab) checkTransferOperation(options.operation);
      const current = await chrome.tabs.get(destinationTab.id).catch(() => null);
      if (current?.active === false && (current.pendingUrl || current.url) === destination.url
          && (!current.url || current.url === "about:blank" || current.url === destination.url)) {
        await chrome.tabs.remove(destinationTab.id).catch(() => {});
      }
      checkTransferOperation(options.operation);
    }
    options.operation?.tabIds.add(destinationTab.id);
    options.operation?.createdTabIds.add(destinationTab.id);
    options.operation?.closeOnEscape.set(destinationTab.id, { url: destination.url, loaded: destinationTab.status === "complete" });
    recordDestinationObservation(options.operation, "destination_open", {
      destination_prepared: true, destination_open_ms: Math.round(nowMs() - openedAt), destination_tab_status: destinationTab.status
    }, { destination, tabId: destinationTab.id });
    return destinationTab.id;
  } catch (error) {
    error.code = error.code || "destination_open_failed";
    error.diagnosticCode ||= "destination_open_failed";
    recordDestinationObservation(options.operation, "failure", { destination_prepared: false,
      destination_open_ms: Math.round(nowMs() - openedAt) }, { destination, error, site: "destination_open" });
    throw error;
  }
}

async function activateDestinationTab(tabId, deadlineAt = null, operation = null, completionOperation = operation, diagnostics = null) {
  const source = await checkTransferSource(operation);
  checkTransferDeadline(deadlineAt);
  // An acknowledged write is still a success after the source leaves, but
  // the old attempt no longer owns optional destination presentation.
  if (operation?.verifiedPaste?.tabId === tabId && sourceChatDeparted(operation, source)) return;
  const activatedAt = nowMs();
  recordDestinationObservation(completionOperation, "destination_activate", {}, { tabId });
  let tabUpdated = false;
  try {
    const tab = await chrome.tabs.update(tabId, { active: true });
    tabUpdated = true;
    if (tab?.url) globalThis.CapTransferDiagnostics?.update(diagnostics, {
      claude_page: globalThis.CapTransferDiagnostics.claudePage(tab.url)
    });
    // Revalidate the original transfer before finishing the native window focus.
    const currentSource = await checkTransferSource(completionOperation);
    checkTransferDeadline(deadlineAt);
    // Native tab activation may already have begun. Avoid a second focus
    // action if the source changes while that API call is still pending.
    if (completionOperation?.verifiedPaste?.tabId === tabId && sourceChatDeparted(completionOperation, currentSource)) return tab;
    if (tab?.windowId) {
      await chrome.windows.update(tab.windowId, { focused: true });
    }
    checkTransferOperation(completionOperation);
    recordDestinationObservation(completionOperation, "destination_activate", { activation_ms: Math.round(nowMs() - activatedAt) },
      { tabId, site: "destination_activated" });
    return tab;
  } catch (error) {
    checkTransferOperation(completionOperation);
    if (["transfer_timeout", "user_cancelled"].includes(error?.code)) throw error;
    // Focus is required for several composers to restore their native drafts.
    // Never report a successful switch or paste into a hidden tab after failure.
    const activationError = new Error("Could not switch to the destination tab. Return to your original tab and try again.");
    activationError.code = "destination_open_failed";
    activationError.diagnosticCode = !tabUpdated && isMissingDestinationTabError(error) ? "destination_tab_closed" : "destination_activation_failed";
    recordDestinationObservation(completionOperation, "failure", { activation_ms: Math.round(nowMs() - activatedAt) },
      { tabId, error: activationError, site: "destination_activate" });
    throw activationError;
  }
}

async function activateVerifiedDestinationTab(tabId, destinationId, deadlineAt = null, transferId = null, sourceTab = null) {
  const operation = getTransferOperation(transferId, sourceTab, deadlineAt);
  const source = await checkTransferSource(operation);
  if (Number.isInteger(tabId)) operation?.tabIds.add(tabId);
  checkTransferDeadline(deadlineAt);
  if (!Number.isInteger(tabId) || !DESTINATIONS[destinationId]) {
    throw Object.assign(new Error("Destination tab was not available."), { diagnosticCode: "destination_tab_unavailable" });
  }
  if (operation?.verifiedPaste?.tabId === tabId && operation.verifiedPaste.destination === destinationId
      && sourceChatDeparted(operation, source)) return;
  const usable = await isPreparedDestinationTabUsable(tabId, destinationId, operation, null, false, true);
  checkTransferOperation(operation);
  checkTransferDeadline(deadlineAt);
  if (!usable) {
    // DeepSeek can be sent before deferred focus runs. Delivery is already
    // acknowledged for this exact attempt/tab; skip presentation after a route
    // change, without refocusing, repasting or relaxing any pre-write guard.
    if (operation?.verifiedPaste?.tabId === tabId && operation.verifiedPaste.destination === destinationId) return;
    throw Object.assign(new Error("Destination tab changed before activation."), { diagnosticCode: "destination_not_new_chat" });
  }
  if (operation?.pasteRevealedTabId !== tabId) await activateDestinationTab(tabId, deadlineAt, operation);
}

function deepSeekReloadLandingUrl(tab, expectedUrl = tab?.url) {
  if (!expectedUrl || tab?.url !== expectedUrl || (tab.pendingUrl && tab.pendingUrl !== expectedUrl)) return null;
  try {
    const url = new URL(expectedUrl);
    return url.origin === "https://chat.deepseek.com" && DESTINATION_LANDING_PATHS.deepseek.includes(url.pathname.replace(/\/+$/, "") || "/")
      ? expectedUrl : null;
  } catch { return null; }
}

function recordDeepSeekReloadRelease(message, sender) {
  const operation = transferOperations.get(message.transferId);
  const attempt = operation?.pasteCheckpoint;
  if (message.copyAllowed !== true || !attempt?.reloadUrl || attempt.tabId !== sender?.tab?.id || sender.id !== chrome.runtime.id
      || sender.frameId !== 0 || sender.url !== attempt.reloadUrl || !operation.tabIds.has(attempt.tabId)
      || operation.controller.signal.aborted || operation.expiresAt <= Date.now()
      || !Number.isFinite(message.timeOrigin) || message.timeOrigin <= 0) return false;
  // The departing document synchronously revoked a writer that never found an
  // editor. This is in-memory control flow, not an inference from telemetry.
  attempt.reloadRelease ||= message.timeOrigin;
  return true;
}

async function claimDeepSeekReloadCopy(message, sender) {
  const operation = transferOperations.get(message.transferId);
  const recovery = operation?.deepSeekReloadCopy;
  const allowed = () => recovery && transferOperations.get(message.transferId) === operation
    && operation.deepSeekReloadCopy === recovery && !recovery.claimed
    && operation.pasteCheckpoint === recovery.attempt && operation.tabIds.has(recovery.attempt.tabId)
    && Date.now() < recovery.deadlineAt && !operation.controller.signal.aborted;
  if (!allowed() || sender?.id !== chrome.runtime.id || sender.frameId !== 0
      || (sender.documentLifecycle && sender.documentLifecycle !== "active")
      || sender.tab?.id !== recovery.attempt.tabId || sender.url !== recovery.attempt.reloadUrl) return { ok: false };
  const source = await checkTransferSource(operation);
  const target = await chrome.tabs.get(recovery.attempt.tabId);
  if (!allowed() || !sourceStillOwnsDeepSeekReload(operation, source)
      || !deepSeekReloadLandingUrl(target, recovery.attempt.reloadUrl)) return { ok: false };
  checkTransferOperation(operation);
  recovery.claimed = true;
  // Reply on the requesting document's own channel. A navigation between
  // checking the tab and replying cannot deliver this payload to its replacement.
  return { ok: true, text: recovery.text };
}

function sourceStillOwnsDeepSeekReload(operation, source) {
  return operation.sourceUrl && source?.url === operation.sourceUrl
    && (!source.pendingUrl || source.pendingUrl === operation.sourceUrl);
}

async function offerDeepSeekReloadCopy(attempt, timeOrigin, text, transferId, deadline, trace) {
  const operation = trace.operation;
  const deadlineAt = Math.min(deadline, Date.now() + 5000);
  const recovery = { attempt, deadlineAt, text, claimed: false };
  operation.deepSeekReloadCopy = recovery;
  try {
    while (Date.now() < deadlineAt && operation.pasteCheckpoint === attempt && operation.tabIds.has(attempt.tabId)) {
      const source = await checkTransferSource(operation);
      if (!sourceStillOwnsDeepSeekReload(operation, source)
          || !deepSeekReloadLandingUrl(await chrome.tabs.get(attempt.tabId), attempt.reloadUrl)) return;
      let reply;
      try {
        reply = await sendMessageBeforeDeadline(attempt.tabId, { type: "OFFER_DEEPSEEK_RELOAD_COPY", transferId,
          url: attempt.reloadUrl, previousTimeOrigin: timeOrigin, deadlineAt }, deadlineAt, "DeepSeek copy recovery", operation);
      } catch (error) {
        checkTransferOperation(operation);
        if (!isRetryableMessageError(error)) return;
      }
      if (recovery.claimed || (reply && reply.retry !== true)) return;
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0) return;
      await waitForTransferWork(delay(Math.min(MESSAGE_RETRY_INTERVAL_MS, remaining)), operation);
    }
  } catch {
    checkTransferOperation(operation);
    // A closed or repurposed tab, deadline or missing receiver leaves source copy.
  } finally {
    if (operation.deepSeekReloadCopy === recovery) delete operation.deepSeekReloadCopy;
  }
}

async function pasteIntoDestinationTab(
  tabId,
  destinationId,
  destination,
  text,
  transferId = null,
  trace = null
) {
  const operation = trace?.operation;
  const deadline = Math.min(trace?.deadlineAt || Infinity, Date.now() + (destination.messageTimeoutMs || DESTINATION_MESSAGE_TIMEOUT_MS));
  let reportedPendingNavigation = false;
  async function getDispatchTab() {
    // Never send a carry to a document the browser already knows is leaving.
    // Reuse the normal final tab read; only an actual pending navigation waits.
    for (;;) {
      const tab = await chrome.tabs.get(tabId);
      checkTransferOperation(operation);
      checkTransferDeadline(trace?.deadlineAt);
      const target = tab.pendingUrl || tab.url;
      if (isDestinationSignInUrl(target, destinationId)) {
        await checkTransferSource(operation);
        throw await createSignInRecoveryError(tabId, destinationId, text, transferId, trace);
      }
      if (target && target !== "about:blank" && !isDestinationLandingUrl(target, destinationId)) throw destinationChatChangedError();
      if (!tab.pendingUrl) return tab;
      if (isDestinationLandingUrl(tab.url, destinationId) && isDestinationLandingUrl(target, destinationId)
          && new URL(tab.url).search !== new URL(target).search) throw destinationChatChangedError();
      if (!reportedPendingNavigation) {
        reportedPendingNavigation = true;
        globalThis.CapTransferDiagnostics?.event(trace?.diagnostics, "destination_settle", nowMs() - (trace?.startedAt ?? nowMs()), "delivery_events");
      }
      const left = deadline - Date.now();
      if (left <= 0) throw createUnconfirmedPasteError();
      await waitForTransferWork(delay(Math.min(MESSAGE_RETRY_INTERVAL_MS, left)), operation);
    }
  }
  let currentTab = await getDispatchTab();
  // The owned DeepSeek tab normally receives its draft in the background. A
  // browser-discarded/frozen document cannot run the receiver until selected.
  if (destinationId === "deepseek" && operation?.createdTabIds.has(tabId)
      && (currentTab.discarded === true || currentTab.frozen === true)) {
    const landing = deepSeekReloadLandingUrl(currentTab);
    if (!landing) throw destinationChatChangedError();
    globalThis.CapTransferDiagnostics?.update(trace.diagnostics, { last_operation: "destination_activate" });
    try {
      await activateDestinationTab(tabId, deadline, operation);
      // This wake already showed the destination. Do not take focus a second time after paste.
      operation.pasteRevealedTabId = tabId;
      const wakeDeadline = Math.min(deadline, Date.now() + DESTINATION_WARMUP_TIMEOUT_MS);
      for (;;) {
        await checkTransferSource(operation);
        currentTab = await getDispatchTab();
        if (!deepSeekReloadLandingUrl(currentTab, landing)) throw destinationChatChangedError();
        if (!currentTab.discarded && !currentTab.frozen) break;
        const remaining = wakeDeadline - Date.now();
        if (remaining <= 0) throw new Error("The destination tab did not wake.");
        await waitForTransferWork(delay(Math.min(MESSAGE_RETRY_INTERVAL_MS, remaining)), operation);
      }
    } catch (error) {
      if (["user_cancelled", "transfer_timeout", "destination_chat_changed"].includes(error?.code) || isSignInRecovery(error?.diagnostics))
        throw Object.assign(error, { skipFreshDestination: true });
      globalThis.CapTransferDiagnostics?.update(trace.diagnostics, { editor_insert_attempted: false });
      // This wake stopped before dispatch. Preserve activation errors and
      // distinguish an unavailable tab from a lost reply. The worker-only flag
      // keeps the existing manual-copy/no-fresh-tab policy.
      if (!error?.code || error.code === "paste_unconfirmed") {
        error = Object.assign(new Error("The destination tab could not wake."), {
          code: "destination_open_failed",
          diagnosticCode: isMissingDestinationTabError(error) ? "destination_tab_closed" : "destination_tab_unavailable"
        });
      }
      throw Object.assign(error, { skipFreshDestination: true });
    }
  }
  const reloadUrl = destinationId === "deepseek" && operation?.createdTabIds.has(tabId) ? deepSeekReloadLandingUrl(currentTab) : null;
  const checkpoint = operation ? (operation.pasteCheckpoint = {
    tabId, destinationId, trace, textChars: text.length, startedAt: Date.now(), seen: new Set(), lastIndex: -1, events: [],
    reloadUrl,
    // DeepSeek normally pastes inactive; a lost reply used to leave its
    // existing destination (and pending visibility-bound backup) hidden.
    failureReveal: !destination.focusBeforePaste && !trace?.localDirect
      && operation.createdTabIds.has(tabId) && currentTab.active === false
      && Number.isInteger(currentTab.windowId) && isDestinationLandingUrl(currentTab.url, destinationId)
      && chrome.tabs.onActivated && chrome.windows?.onFocusChanged && chrome.windows.get
      ? { tabId, url: currentTab.url, windowId: currentTab.windowId, departed: false } : null
  }) : null;
  try {
    const dispatch = () => sendMessageWhenReady(
      tabId,
      {
        type: "PASTE_CONTEXT",
        destination: destinationId,
        text,
        transferId,
        sourceTabId: operation?.sourceTabId ?? null,
        deadlineAt: trace?.deadlineAt,
        ...(reloadUrl ? { restoreCopyOnReload: true } : {})
      },
      deadline - Date.now(),
      destination.name,
      trace,
      getDispatchTab
    );
    let result;
    try { result = await dispatch(); }
    catch (error) {
      if (checkpoint?.reloadRelease && error.code === "paste_unconfirmed") {
        await offerDeepSeekReloadCopy(checkpoint, checkpoint.reloadRelease, text, transferId, deadline, trace);
      }
      throw error;
    }
    if (destinationId === "deepseek" && result?.ok === false && result.code === "deepseek_reload_before_editor") {
      if (result.copyAllowed === true && reloadUrl && Number.isFinite(result.timeOrigin) && result.timeOrigin > 0) {
        await offerDeepSeekReloadCopy(checkpoint, result.timeOrigin, text, transferId, deadline, trace);
      }
      // Even with a confirmed pre-editor stop, this path is manual copy only.
      throw Object.assign(createUnconfirmedPasteError(), { diagnosticCode: "message_transport_failed" });
    }
    if (destinationId !== "chatgpt" || !transferId || result?.ok !== false || result.code !== "chatgpt_reload_before_editor") return result;

    // Only the departing page can confirm it never reached an editor. A
    // missing acknowledgement must never be treated as permission to retry.
    await waitForTransferWork(delay(MESSAGE_RETRY_INTERVAL_MS), trace?.operation);
    await checkTransferSource(trace?.operation);
    const next = await chrome.tabs.get(tabId);
    const url = currentTab.pendingUrl || currentTab.url;
    if (!url || next.url !== url || (next.pendingUrl && next.pendingUrl !== url)
        || !await isPreparedDestinationTabUsable(tabId, destinationId, trace?.operation)
        || Date.now() >= deadline) throw createUnconfirmedPasteError();
    const retried = await dispatch();
    if (retried?.code === "chatgpt_reload_before_editor") throw createUnconfirmedPasteError();
    return retried;
  } catch (error) {
    error.code = error.code || "paste_failed";
    throw error;
  }
}

async function warmDestinationTab(tabId, destination, operation = null) {
  try {
    const startedAt = Date.now();
    const timeoutMs = destination.warmupTimeoutMs || DESTINATION_WARMUP_TIMEOUT_MS;
    let injected = false;
    while (Date.now() - startedAt <= timeoutMs) {
      await checkTransferSource(operation);
      if (await pingTab(tabId)) {
        return;
      }
      if (!injected) {
        checkTransferOperation(operation);
        injected = await ensureContentScript(tabId);
        checkTransferOperation(operation);
        if (injected && await pingTab(tabId)) return;
      }
      await delay(MESSAGE_RETRY_INTERVAL_MS);
    }
  } catch (error) {
    console.debug("[Context Generator Relay] Destination warmup skipped:", error?.message || error);
  }
}

async function pingTab(tabId) {
  try {
    const response = await sendMessage(tabId, { type: "CONTEXT_GENERATOR_PING" });
    return response?.ok === true;
  } catch {
    return false;
  }
}

function destinationInjectionFailureCode(message) {
  // Use existing diagnostic codes so older relays and database validators can
  // accept this event. Raw browser messages may contain private URLs or IDs.
  if (/^No tab with id\b/i.test(message)) return "destination_tab_closed";
  if (/^(?:Invalid tab ID\b|No frame with id\b|The frame was removed\b|The document was unloaded\b)/i.test(message)) return "destination_tab_unavailable";
  if (/^(?:Cannot access (?:contents of|a chrome|a (?:browser|restricted) page)|Missing host permission\b)/i.test(message)) return "client_not_allowed";
  if (/^Extension context invalidated\b/i.test(message)) return "extension_reloaded";
  return "unknown_error";
}

function saveFirstDestinationInjectionFailure(trace) {
  const observed = trace.firstDestinationInjectionFailure;
  if (!observed) return;
  const diagnostics = trace.diagnostics;
  globalThis.CapTransferDiagnostics?.event(diagnostics, "script_inject", observed.at, "delivery_events", observed.code);
  diagnostics.delivery_events?.sort((a, b) => a.at_ms - b.at_ms);
}

async function ensureContentScript(tabId, file = PLATFORM_CONTENT_SCRIPT, onFailure = null) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: file === PLATFORM_CONTENT_SCRIPT ? ["transfer-diagnostics.js", "user-feedback.js", file] : ["transfer-diagnostics.js", "json-capture-metrics.js", file] });
    return true;
  } catch (error) {
    const message = String(error?.message || error);
    if (onFailure) {
      onFailure(destinationInjectionFailureCode(message));
    } else if (!message.includes("Cannot access") && !message.includes("No tab with id")) {
      console.debug("[Context Generator Relay] Content script injection skipped:", message);
    }
    return false;
  }
}

async function ensureClaudeJsonHook(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", files: ["json-capture-metrics-main.js", "claude-fetch-main.js"] });
    return true;
  } catch { return false; }
}

async function ensureChatGptJsonHook(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", files: ["json-capture-metrics-main.js", "chatgpt-fetch-main.js"] });
    return true;
  } catch { return false; }
}

async function ensureNetworkJsonHook(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", files: ["json-capture-metrics-main.js", "network-json-data.js", "network-fetch-main.js"] });
    return true;
  } catch { return false; }
}

async function ensureSourceContentScripts(tabId, platform, verifyAll = false) {
  let hookReady, captureScript;
  if (platform === "claude") {
    hookReady = await ensureClaudeJsonHook(tabId); captureScript = "claude-json-capture.js";
  } else if (platform === "chatgpt") {
    hookReady = await ensureChatGptJsonHook(tabId); captureScript = "chatgpt-json-capture.js";
  } else if (["gemini", "grok", "deepseek"].includes(platform)) {
    hookReady = await ensureNetworkJsonHook(tabId); captureScript = "network-json-capture.js";
  } else return false;
  const captureReady = await ensureContentScript(tabId, captureScript);
  const pageReady = await ensureContentScript(tabId, PLATFORM_CONTENT_SCRIPT);
  return verifyAll ? hookReady && captureReady && pageReady : pageReady;
}

function repairOpenSourceTab(tab) {
  const platform = getPlatformFromUrl(tab.url), previous = openSourceRepairs.get(tab.id);
  // The worker boots to deliver install/startup. Both enumerate tabs; only share
  // an actual in-flight repair of the very same URL, not a stale "ping succeeded".
  if (previous?.url === tab.url && Date.now() - previous.at < SOURCE_MESSAGE_TIMEOUT_MS) {
    previous.requestedAgain = true;
    return previous.promise;
  }
  const job = { url: tab.url, at: Date.now(), requestedAgain: false };
  openSourceRepairs.set(tab.id, job);
  job.promise = (async () => {
    if (await ensureSourceContentScripts(tab.id, platform, true)) return true;
    if (!job.requestedAgain || openSourceRepairs.get(tab.id) !== job) return false;
    // A failed first stage still gets the independent lifecycle repair it would
    // have had before, provided this is still the same supported page.
    const here = await chrome.tabs.get(tab.id);
    if (openSourceRepairs.get(tab.id) === job && here.url === job.url && (!here.pendingUrl || here.pendingUrl === job.url)) {
      return ensureSourceContentScripts(tab.id, platform, true);
    }
  })().catch(() => {}).finally(() => {
    if (openSourceRepairs.get(tab.id) === job) openSourceRepairs.delete(tab.id);
  });
  return job.promise;
}

async function injectIntoOpenSupportedTabs(workerWake) {
  // An idle worker can restart on the picker click itself. Existing content
  // scripts outlive it. Only skip successful repairs in this browser session.
  const key = "capContextOpenTabsRepaired";
  const session = chrome.storage?.session;
  if (workerWake && session) {
    try { if ((await session.get(key))?.[key] === true) return; } catch { /* Repair on cache failure. */ }
  }
  try {
    const tabs = await chrome.tabs.query({});
    const results = await Promise.all(
      tabs
        .filter((tab) => tab.id && getPlatformFromUrl(tab.url))
        .map(repairOpenSourceTab)
    );
    if (session) await session.set({ [key]: results.every(Boolean) });
  } catch (error) {
    console.debug("[Context Generator Relay] Startup content script injection skipped:", error?.message || error);
  }
}

function sendMessage(tabId, message) {
  return chrome.tabs.sendMessage(tabId, message);
}

async function sendMessageWhenReady(tabId, message, timeoutMs, name, trace = null, beforeRetry = null) {
  const startedAt = Date.now();
  const deadline = Math.min(startedAt + timeoutMs, message.deadlineAt || Infinity);
  let lastError = null;
  let attempts = 0;
  let injected = false;

  // Retain one observation across delivery retries and fresh-tab recovery.
  const onInjectionFailure = message.type === "PASTE_CONTEXT" && trace
    ? code => { trace.firstDestinationInjectionFailure ||= { code, at: nowMs() - trace.startedAt }; }
    : null;

  // Both attempts use the same deadline and error policy; injection stays between them.
  let alreadyTried = false;
  async function tryMessage(label) {
    // A missing receiver can outlive the original landing in this same tab.
    if (alreadyTried && beforeRetry) await beforeRetry();
    alreadyTried = true;
    try {
      const source = await checkTransferSource(trace?.operation);
      const reveal = message.type === "PASTE_CONTEXT" && trace?.operation?.pasteCheckpoint?.failureReveal;
      if (reveal && reveal.armed === undefined)
        reveal.armed = source?.active === true && source.windowId === reveal.windowId && !reveal.departed;
      const response = await sendMessageBeforeDeadline(tabId, message, deadline, name, trace?.operation, null, trace);
      checkTransferOperation(trace?.operation);
      if (message.type === "PASTE_CONTEXT" && typeof response?.ok !== "boolean") {
        globalThis.CapTransferDiagnostics?.update(trace?.diagnostics, { message_reply: response === undefined ? "missing" : "invalid" });
        throw Object.assign(createUnconfirmedPasteError(), { diagnosticCode: response === undefined ? "message_reply_missing" : "message_reply_invalid" });
      }
      if (response !== undefined) {
        const readyMs = Date.now() - startedAt;
        markBackgroundTrace(trace, label, { tabId, readyMs, attempts });
        return response;
      }
      lastError = new Error(`No response from ${name}.`);
    } catch (error) {
      lastError = error;
      if (error.code === "user_cancelled") throw error;
      checkTransferOperation(trace?.operation);
      checkTransferDeadline(message.deadlineAt);
      if (message.type === "PASTE_CONTEXT") {
        const reloadReleased = trace?.operation?.pasteCheckpoint?.reloadRelease;
        const missingReceiver = /^(?:Could not establish connection\. )?Receiving end does not exist\.?$/.test(String(error?.message || ""));
        let destinationClosed = false;
        if (trace?.operation && !reloadReleased) {
          try { await chrome.tabs.get(tabId); }
          catch (tabError) { destinationClosed = isMissingDestinationTabError(tabError); }
          checkTransferOperation(trace.operation);
          checkTransferDeadline(message.deadlineAt);
        }
        // A closed tab confirms absence now, not what its old receiver did.
        // Recover automatically only on a native rejection before delivery.
        if (destinationClosed && (missingReceiver || isMissingDestinationTabError(error))) {
          throw Object.assign(new Error("The destination tab was closed."), {
            code: "destination_open_failed", diagnosticCode: "destination_tab_closed"
          });
        }
        if (destinationClosed || reloadReleased || !missingReceiver) {
          // A native rejection explicitly reporting a closed reply channel differs
          // from an arbitrary transport error or an undefined response. Keep the
          // existing safe code/reply pair; neither proves whether insertion ran.
          const replyChannelClosed = /^(?:The message port closed before a response was received|A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received)\.?$/.test(String(error?.message || ""));
          globalThis.CapTransferDiagnostics?.update(trace?.diagnostics, { message_attempts: attempts, message_ms: Date.now() - startedAt,
            message_reply: error.code === "message_timeout" ? "timeout" : replyChannelClosed ? "transport_failed" : trace?.diagnostics?.message_reply || "transport_failed" });
          throw Object.assign(createUnconfirmedPasteError(), { diagnosticCode: destinationClosed ? "destination_tab_closed"
            : error.diagnosticCode || (error.code === "message_timeout" ? "message_timeout" : replyChannelClosed ? "message_reply_missing" : "message_transport_failed") });
        }
      }
      if (!isRetryableMessageError(error)) {
        throw error;
      }
    }
    return undefined;
  }

  while (Date.now() <= deadline) {
    attempts += 1;
    globalThis.CapTransferDiagnostics?.update(trace?.diagnostics, { message_attempts: attempts, message_ms: Date.now() - startedAt, last_operation: "message_send" });
    let response = await tryMessage("tab ready/message response");
    if (response !== undefined) return response;

    if (Date.now() > deadline) break;
    // A successful injection need not be repeated every 120 ms while the page
    // hydrates. Native navigation installs the manifest script in its new document.
    if (!injected) {
      checkTransferOperation(trace?.operation);
      markBackgroundTrace(trace, "content script inject attempt", { tabId, attempts });
      // A toolbar source needs its JSON bridge as well as the picker receiver.
      injected = message.type === "OPEN_DESTINATION_PICKER"
        ? await ensureSourceContentScripts(tabId, getPlatformFromUrl((await chrome.tabs.get(tabId)).url))
        : await ensureContentScript(tabId, PLATFORM_CONTENT_SCRIPT, onInjectionFailure);
      globalThis.CapTransferDiagnostics?.update(trace?.diagnostics, { script_injected: injected });
      response = await tryMessage("tab ready/message response after inject");
      if (response !== undefined) return response;
    }

    await delay(MESSAGE_RETRY_INTERVAL_MS);
  }

  const detail = lastError?.message ? ` Last error: ${lastError.message}` : "";
  throw Object.assign(new Error(`Timed out connecting to ${name}.${detail}`), { diagnosticCode: "message_receiver_missing" });
}

async function sendMessageBeforeDeadline(tabId, message, deadline, name, operation = null, target = null, trace = null) {
  checkTransferOperation(operation);
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) throw createMessageTimeoutError(name);

  let timeout = null;
  try {
    if (message.type === "PASTE_CONTEXT" && trace?.diagnostics) {
      if (operation?.pasteProgress) operation.pasteProgress.nativeSends++;
      globalThis.CapTransferDiagnostics?.event(trace.diagnostics, "message_send", nowMs() - trace.startedAt, "delivery_events");
    }
    return await waitForTransferWork(Promise.race([
      target ? chrome.tabs.sendMessage(tabId, message, target) : sendMessage(tabId, message),
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(createMessageTimeoutError(name)), remainingMs);
      })
    ]), operation);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function createMessageTimeoutError(name) {
  const error = new Error(`Timed out connecting to ${name}.`);
  error.code = "message_timeout";
  return error;
}

function createUnconfirmedPasteError() {
  const error = new Error("The paste was not confirmed. Check the destination tab before copying your context.");
  error.code = "paste_unconfirmed";
  return error;
}

function isMissingDestinationTabError(error) {
  return /^(?:No tab with id(?:: *\d+)?|Invalid tab ID: *\d+)[.!]?$/i.test(String(error?.message || ""));
}

function isRetryableMessageError(error) {
  const message = String(error?.message || error || "");
  return (
    message.includes("Receiving end does not exist") ||
    message.includes("Could not establish connection") ||
    message.includes("The message port closed before a response was received") ||
    message.includes("Extension context invalidated")
  );
}

function getPlatformFromUrl(url) {
  if (!url) return null;

  try {
    const hostname = new URL(url).hostname;
    return Object.entries(DESTINATION_HOST_RULES).find(([, rules]) => {
      if ((rules.exact || []).includes(hostname)) return true;
      return (rules.domains || []).some((host) => hostname === host || hostname.endsWith(`.${host}`));
    })?.[0] || null;
  } catch {
    return null;
  }
}

async function setBadge(text, color, timeoutMs) {
  // Toolbar decoration is optional, including in error handlers. A worker
  // teardown must not turn a badge failure into another uncaught error.
  try {
    await chrome.action.setBadgeBackgroundColor({ color });
    await chrome.action.setBadgeText({ text });

    if (timeoutMs) setTimeout(clearBadge, timeoutMs);
  } catch {
    console.debug("[Context Generator] Toolbar badge unavailable.");
  }
}

async function clearBadge() {
  try {
    await chrome.action.setBadgeText({ text: "" });
  } catch {
    console.debug("[Context Generator] Toolbar badge unavailable.");
  }
}

function createBackgroundTrace() {
  return {
    startedAt: nowMs(),
    lastAt: null,
    marks: []
  };
}

function markBackgroundTrace(trace, label, detail = null) {
  if (!trace) return;
  const at = nowMs();
  const previous = trace.lastAt || trace.startedAt;
  const mark = {
    label,
    deltaMs: Math.round(at - previous),
    totalMs: Math.round(at - trace.startedAt),
    detail: detail || null
  };
  trace.lastAt = at;
  trace.marks.push(mark);
  const operations = { "prepared tab reused": "prepared_reused", "prepared tab rejected": "prepared_rejected",
    "fresh recovery": "fresh_recovery", "tab open start": "destination_open", "fresh fallback tab open start": "destination_open",
    "tab open done": "destination_open", "fresh fallback tab open done": "destination_open",
    "tab activate before paste start": "destination_activate", "tab activate before paste done": "destination_activate",
    "final tab activate start": "destination_activate", "final tab activate done": "destination_activate",
    "tab activation settle start": "destination_settle", "tab activation settle done": "destination_settle",
    "paste message start": "message_send", "paste message done": "paste_complete",
    "content script inject attempt": "script_inject", "tab ready/message response": "message_send", "tab ready/message response after inject": "message_send" };
  const failedReply = label === "paste message done" && detail?.ok === false;
  // A reply ended the wait, not necessarily the paste. Preserve the failing
  // destination operation; a sparse negative reply is only a message result.
  const operation = failedReply ? trace.diagnostics?.failure_site || trace.diagnostics?.last_operation || "message_send" : operations[label];
  if (!operation) return;
  trace.diagnostics ||= { version: 1 };
  globalThis.CapTransferDiagnostics?.update(trace.diagnostics, { last_operation: operation,
    ...(label === "prepared tab reused" ? { prepared_reused: true } : {}),
    ...(label === "prepared tab rejected" ? { prepared_rejected: true } : {}),
    ...(label === "fresh recovery" ? { fresh_recovery: true } : {}),
    ...(label === "content script inject attempt" ? { script_injections: (trace.diagnostics.script_injections || 0) + 1 } : {}),
    ...(label.includes("message response") ? { message_ms: detail?.readyMs, message_attempts: detail?.attempts } : {}),
    ...(label === "tab activation settle start" ? { activation_settle_ms: detail?.settleMs } : {}) });
  // Entering delivery and receiving its reply are not native sends. The dispatch
  // call records message_send itself; retain these local timing marks and counters.
  if (operation !== "message_send" || failedReply) globalThis.CapTransferDiagnostics?.event(trace.diagnostics,
    failedReply ? "failure" : operation, mark.totalMs, "delivery_events", failedReply ? trace.diagnostics.error_code || "paste_failed" : null);
  if (label.endsWith("open start")) trace.diagnosticOpenAt = at;
  if (label.endsWith("open done")) globalThis.CapTransferDiagnostics?.update(trace.diagnostics, { destination_open_ms: Math.round(at - trace.diagnosticOpenAt) });
  if (label.endsWith("activate before paste start") || label === "final tab activate start") trace.diagnosticActivateAt = at;
  if (label.endsWith("activate before paste done") || label === "final tab activate done") globalThis.CapTransferDiagnostics?.update(trace.diagnostics, { activation_ms: Math.round(at - trace.diagnosticActivateAt) });
}

function getBackgroundFailureDiagnostics(error, operation) {
  return globalThis.CapTransferDiagnostics?.validate(error?.diagnostics) || {
    version: 1, ...globalThis.CapTransferDiagnostics?.errorDetails(error, operation),
    error_code: globalThis.CapTransferDiagnostics?.errorCode(error, globalThis.CapTransferDiagnostics.operationErrorCode(operation)) || "unknown_error",
    error_origin: "background", last_operation: operation
  };
}

function nowMs() {
  return globalThis.performance?.now?.() || Date.now();
}

function delay(timeoutMs) {
  return new Promise((resolve) => setTimeout(resolve, timeoutMs));
}
