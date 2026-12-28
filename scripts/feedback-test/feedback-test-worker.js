// Only the generated unpacked feedback-test build uses this worker. The
// release manifest still points straight to background.js.
importScripts("background.js");

const DEV_FEEDBACK_TEST_NAME = "CapContext Feedback Test (unpacked)";
const DEV_FEEDBACK_TEST_PAGE = "feedback-test.html";
const DEV_FEEDBACK_TEST_PREVIEW = "DEV_FEEDBACK_TEST_PREVIEW";
const DEV_FEEDBACK_TEST_RESET = "DEV_FEEDBACK_TEST_RESET";

async function isDevFeedbackTestPage(sender) {
  if (sender?.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL(DEV_FEEDBACK_TEST_PAGE)
      || chrome.runtime.getManifest().name !== DEV_FEEDBACK_TEST_NAME
      || chrome.runtime.getManifest().options_ui?.page !== DEV_FEEDBACK_TEST_PAGE
      || TELEMETRY_DELIVERY_SCOPE !== "production") return false;
  try {
    const self = await chrome.management.getSelf();
    return self.id === chrome.runtime.id && self.installType === "development";
  } catch { return false; }
}

function unsafeDevFeedbackActiveSnapshot(value) {
  if (value === undefined) return false;
  if (!value || typeof value !== "object" || Array.isArray(value)) return true;
  return Object.values(value).some(entry => !entry || typeof entry !== "object"
    || (entry.outboxPending !== undefined && entry.outboxPending !== false)
    || !["succeeded", "failed"].includes(entry.event?.status));
}

async function checkDevFeedbackTestReset() {
  // Do not let old tabs report an old attempt against a fresh installation.
  // Never close any tab, discard the outbox or cancel a transfer for testing.
  const tabs = await chrome.tabs.query({});
  const openChats = tabs.filter(tab => getPlatformFromUrl(tab.url) || getPlatformFromUrl(tab.pendingUrl)).length;
  if (openChats) return { allowed: true, ready: false, reason: "close_ai_tabs", openChats };
  if (!await hasTelemetryConsent()) return { allowed: true, ready: false, reason: "consent_disabled" };
  const local = await chrome.storage.local.get([
    TELEMETRY_INSTALL_ID_STORAGE_KEY, FEEDBACK_KEY, TELEMETRY_OUTBOX_STORAGE_KEY, TELEMETRY_ACTIVE_STORAGE_KEY
  ]);
  const session = chrome.storage.session ? await chrome.storage.session.get(TELEMETRY_ACTIVE_STORAGE_KEY) : {};
  const feedback = local[FEEDBACK_KEY];
  const pendingFeedback = feedback && feedback.retryInstall === local[TELEMETRY_INSTALL_ID_STORAGE_KEY]
    && feedback.scope === TELEMETRY_DELIVERY_SCOPE && !feedback.ready && feedback.claimed === undefined
    && isUuid(feedback.attempt) && isUuid(feedback.retryInstall)
    && Number.isInteger(feedback.retries) && feedback.retries >= 0 && feedback.retries < FEEDBACK_RETRY_LIMIT
    && Number.isFinite(feedback.retryAt);
  if (feedbackRetryRunning || pendingFeedback)
    return { allowed: true, ready: false, reason: "pending_feedback" };
  const outbox = local[TELEMETRY_OUTBOX_STORAGE_KEY];
  if (outbox !== undefined && (!Array.isArray(outbox) || outbox.length))
    return { allowed: true, ready: false, reason: "pending_outbox", pending: Array.isArray(outbox) ? outbox.length : null };
  if (telemetryDeliveryRunning || activeTelemetryRequests.size || summaryInflight.size || deferredReports.size
      || pendingPasteTimers.size || [...activeTransferTelemetry.values()].some(event => event.status === "started")
      || unsafeDevFeedbackActiveSnapshot(local[TELEMETRY_ACTIVE_STORAGE_KEY])
      || unsafeDevFeedbackActiveSnapshot(session[TELEMETRY_ACTIVE_STORAGE_KEY]))
    return { allowed: true, ready: false, reason: "pending_transfer" };
  return { allowed: true, ready: true };
}

async function handleDevFeedbackTest(message, sender) {
  if (Object.keys(message).length !== 1 || !await isDevFeedbackTestPage(sender))
    return { allowed: false, ready: false, reason: "not_test_build" };
  // Serialize with exactly the same storage queue used for real telemetry.
  // A preview makes no writes. Reset rechecks every guard inside the queue.
  return enqueueTelemetryWork(async () => {
    const state = await checkDevFeedbackTestReset();
    if (!state.ready || message.type !== DEV_FEEDBACK_TEST_RESET) return state;
    const installId = crypto.randomUUID();
    // One durable write, only these two keys. null is the unclaimed state;
    // the normal worker still asks the server to approve the first success.
    await chrome.storage.local.set({ [TELEMETRY_INSTALL_ID_STORAGE_KEY]: installId, [FEEDBACK_KEY]: null });
    telemetryInstallIdPromise = Promise.resolve(installId);
    // An exhausted/obsolete retry alarm may remain. The reset write already
    // fences old approval responses by install and attempt even if clear fails.
    try { await chrome.alarms.clear(FEEDBACK_RETRY_ALARM); } catch {}
    return { allowed: true, ready: true, reset: true };
  });
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (![DEV_FEEDBACK_TEST_PREVIEW, DEV_FEEDBACK_TEST_RESET].includes(message?.type)) return;
  handleDevFeedbackTest(message, sender).then(reply, () => reply({
    allowed: false, ready: false, reason: "storage_unavailable"
  }));
  return true;
});
