const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../../extension/platform-content.js"), "utf8");
function sliceBetween(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `Transfer fixture boundary changed: ${startMarker}`);
  return source.slice(start, end);
}
const code = new vm.Script(
  source.match(/  const MAX_TRANSFER_CONVERSATION_CHARS = .+;/)[0] + "\n"
  + source.match(/  const OVERSIZED_CONVERSATION_ERROR_MESSAGE = .+;/)[0] + "\n"
  + source.match(/  const SOURCE_JSON_RETRY_DELAY_MS = .+;/)[0] + "\n"
  + source.match(/  const DOM_CAPTURE_MIN_ALLOWANCE_MS = .+;/)[0] + "\n"
  + source.match(/  const DOM_CAPTURE_MAX_ALLOWANCE_MS = .+;/)[0] + "\n"
  + source.match(/  const MAX_PICKER_PREFETCH_CANDIDATES = .+;/)[0] + "\n"
  + source.match(/  const PASTE_STABILITY_MS = .+;/)[0] + "\n"
  + source.match(/  const CHATGPT_PASTE_RETRY_TIMEOUT_MS = .+;/)[0] + "\n"
  + source.match(/  const CHATGPT_PASTE_VERIFY_TIMEOUT_MS = .+;/)[0] + "\n"
  + source.match(/  const DEEPSEEK_USER_TURN = .+;/)[0] + "\n"
  + source.match(/  const DEEPSEEK_ASSISTANT_TURN = .+;/)[0] + "\n"
  + sliceBetween("  const AUTHORED_TURN_ROLE_SELECTOR = ", "  const PROMPT_SUGGESTION_SELECTOR = ")
  + sliceBetween("  const PLATFORMS = {", "  const currentPlatform = getCurrentPlatform();")
  + "\nObject.assign(currentPlatform, PLATFORMS[currentPlatform.id], { ...currentPlatform });\n"
  + sliceBetween("  const userTurnRoleSelectors = ", "  const authoredTurnBoundarySelector = ")
  + sliceBetween("  const GENERIC_CONVERSATION_SELECTORS = [", "  const FALLBACK_CONVERSATION_ROOT_SELECTORS = [")
  + sliceBetween("  function getConversationCandidateSelector(", "  function getConversationTurns(")
  + sliceBetween("  function remoteFeatureDisabled(", "  function removeRemoteDisabledOrb(")
  + sliceBetween("  function updateTransferDiagnostics(", "  function markCaptureDone(")
  + sliceBetween("  function ensureLiveExtensionInstance(", "  function setTimeout(")
  + sliceBetween("  function checkTransferDeadline(", "  function createTransferTrace(")
  + sliceBetween("  function hasSavedSourceConversation()", "  function showFastCaptureFallbackMessage(")
  + "\nglobalThis.start = startDestinationTransfer;",
  { filename: "platform-transfer-flow.js" }
);

// Share browser/lifecycle plumbing between picker fixtures. Keep capture, draft,
// navigation and transfer assertions real; do not silently stub unknown helpers.
function loadTransferFlow({ document, currentPlatform, ...overrides } = {}) {
  const context = vm.createContext({
    CapTransferDiagnostics: require("../../extension/transfer-diagnostics.js"),
    CapRemoteControls: require("../../extension/remote-controls.js"),
    remoteControlConfig: require("../../extension/remote-controls.js").defaults(),
    remoteControlsReady: Promise.resolve(), refreshRemoteControls: async () => {},
    getNow: () => Date.now(), isNoConversationError: error => error?.message === "No conversation",
    isExtensionContextInvalidated: error => /extension context invalidated/i.test(error?.message || ""),
    URL, AbortController, INLINE_PATHNAME_POLL_MS: 80, RUNNING_AUTO_RESET_MS: 360000,
    DESTINATION_SHEET_EXIT_MS: 0, NO_CONVERSATION_ERROR_MESSAGE: "No conversation",
    activeTransferTrace: null, activeCopyNotice: null, isRunning: false, runningResetTimer: null,
    pickerJsonCapture: null, pendingJsonCapture: Promise.resolve(), instanceActive: true,
    extensionRuntime: { id: "fixture" }, teardownContextGeneratorInstance() { context.instanceActive = false; },
    chatGptDebugSequence: 0,
    document: { getElementById: () => null, querySelectorAll: () => [], ...document },
    currentPlatform: { id: "chatgpt", ...currentPlatform },
    startHandoffCapturePresentation() {},
    getConversationTurns: () => [],
    isSourceReplyInProgress: () => false,
    isHandoffOverlayVisible: () => false,
    // Motion belongs to the full-page/browser fixtures. These extracted flows
    // retain real capture/retry ownership while stubbing their UI boundaries.
    closeUserFeedback() {},
    startHandoffActivityProgress() {}, stopHandoffActivityProgress() {},
    setTimeout: () => 1, setInterval: () => 1, clearTimeout() {}, clearInterval() {},
    notifyBackground: async () => ({ ok: true }), showDomCaptureEstimate() {},
    addOwnedEventListener: (target, type, listener) => target?.addEventListener?.(type, listener),
    removeOwnedEventListener: (target, type, listener) => target?.removeEventListener?.(type, listener),
    ...overrides
  });
  code.runInContext(context);
  return context;
}
module.exports = { loadTransferFlow };
