// The recorder code is PostHog's actual bundled RRWeb implementation. It has no
// PostHog project token and no analytics/network SDK in this AI document.
import "posthog-js/dist/posthog-recorder";
import { PRIVATE, textAllowed, makeSanitizer } from "./rrweb-safe.cjs";

globalThis.CapContextDevRecorder = {
  start(nonce, expectedUrl, expiry, allowHidden = false) {
    if (window.top !== window || location.href.split("#", 1)[0] !== expectedUrl ||
        (!allowHidden && document.visibilityState !== "visible") || Date.now() >= expiry) return false;
    if (globalThis.__capDevReplaySession?.nonce === nonce) return true;
    globalThis.__capDevReplaySession?.stop?.();
    const record = globalThis.__PosthogExtensions__?.rrweb?.record;
    if (typeof record !== "function" || !record.mirror?.getNode) return false;
    const redact = makeSanitizer(record.mirror);
    let off, timer, navigationCheck;
    const state = { nonce, stop() { clearTimeout(timer); clearInterval(navigationCheck); try { off?.(); } catch {} if (globalThis.__capDevReplaySession === state) delete globalThis.__capDevReplaySession; } };
    globalThis.__capDevReplaySession = state;
    function current() {
      return globalThis.__capDevReplaySession === state && Date.now() < expiry &&
        (allowHidden || document.visibilityState === "visible") && location.href.split("#", 1)[0] === expectedUrl;
    }
    try {
      off = record({
        blockSelector: PRIVATE, maskAllInputs: true, maskTextSelector: "*",
        maskTextFn: (text, element) => textAllowed(element, text),
        inlineStylesheet: false, collectFonts: false, recordCanvas: false,
        recordCrossOriginIframes: false, checkoutEveryNms: 3500, plugins: [],
        emit(event) {
          if (location.href.split("#", 1)[0] !== expectedUrl) { queueMicrotask(state.stop); return; }
          if (!current()) return;
          const sanitized = redact(event);
          if (!sanitized) return;
          // The only data that leaves this isolated content script is the
          // reconstructed allowlisted replay event, never original rrweb data.
          chrome.runtime.sendMessage({ type: "CC_LOCAL_REPLAY_EVENT", nonce, event: sanitized }).catch(() => {});
        },
      });
      if (typeof off !== "function") { state.stop(); return false; }
      timer = setTimeout(state.stop, Math.max(0, expiry - Date.now()));
      navigationCheck = setInterval(() => { if (location.href.split("#", 1)[0] !== expectedUrl) state.stop(); }, 250);
      return true;
    } catch { state.stop(); return false; }
  },
  stop(nonce) { const s = globalThis.__capDevReplaySession; if (s?.nonce === nonce) s.stop(); }
};
