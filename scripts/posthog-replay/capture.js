// Actual bundled PostHog RRWeb recorder, isolated in one authorized destination.
// This code has no project token, network SDK, or access to unrelated tabs.
import "posthog-js/dist/posthog-recorder";
import { PRIVATE, textAllowed, makeSanitizer } from "./rrweb-safe.cjs";

let active = null;
const exact = () => location.href.split("#", 1)[0];
const runtime = chrome.runtime;
globalThis.CapContextDevRecorder = {
  start(nonce, expectedUrl, expiry, transferId) {
    if (window.top !== window || exact() !== expectedUrl || document.visibilityState !== "visible" || Date.now() >= expiry) return false;
    if (active) return false;
    const record = globalThis.__PosthogExtensions__?.rrweb?.record;
    if (typeof record !== "function" || !record.mirror?.getNode) return false;
    const redact = makeSanitizer(record.mirror, code => {
      try { void send({ type: "CC_LOCAL_REPLAY_DIAGNOSTIC", code }).catch(() => {}); } catch {}
    });
    let off, timer, navigationTimer, routeSince = 0, routePending = false, approving = false;
    let allowedUrl = expectedUrl;
    const badge = document.createElement("button");
    badge.textContent = "● Local replay · Stop";
    badge.type = "button";
    badge.setAttribute("data-capcontext-owner-replay", "");
    badge.style.cssText = "position:fixed!important;top:8px!important;right:8px!important;z-index:2147483647!important;background:#a62632!important;color:white!important;border:0!important;border-radius:8px!important;padding:6px 10px!important;font:12px system-ui!important;cursor:pointer!important";
    const send = message => runtime.sendMessage({ ...message, nonce });
    const isLive = () => active === state && Date.now() < expiry && document.visibilityState === "visible";
    const pause = () => {
      if (!routeSince) routeSince = Date.now();
      routePending = true;
      badge.textContent = "◌ Replay paused · Stop";
      // Never preserve raw history while the existing chat observer verifies
      // the same-document first saved-chat promotion.
      const old = off; off = null;
      // The native emit callback may be on rrweb's serialization stack.
      if (old) queueMicrotask(() => { try { old(); } catch {} });
    };
    function stop(notify = true, code = "recording_ended") {
      if (active !== state) return;
      active = null;
      clearTimeout(timer); clearInterval(navigationTimer);
      try { off?.(); } catch {} off = null;
      window.navigation?.removeEventListener("navigate", onNavigate);
      window.removeEventListener("pagehide", stopOnLeave);
      window.removeEventListener("popstate", onPopState);
      document.removeEventListener("visibilitychange", onVisibility);
      badge.remove();
      if (notify) { try { send({ type: "CC_LOCAL_REPLAY_STOP", code }).catch(() => {}); } catch {} }
    }
    function onNavigate(event) {
      const next = event.destination?.url?.split("#", 1)[0];
      if (!next || next === allowedUrl) return;
      if (event.navigationType === "traverse" || event.sourceElement?.closest?.("a[href],[role=link]")) stop(true, "route_left");
      else pause();
    }
    function onPopState(event) { if (exact() !== allowedUrl) { if (event.isTrusted) stop(true, "route_left"); else pause(); } }
    function stopOnLeave() { stop(true, "document_left"); }
    function onVisibility() { if (document.visibilityState !== "visible") stop(true, "hidden"); }
    function recordCurrent() {
      if (!isLive() || exact() !== allowedUrl || routePending) return false;
      let created;
      try {
        created = record({ blockSelector: PRIVATE, maskAllInputs: true, maskTextSelector: "*",
          maskTextFn: (text, element) => textAllowed(element, text),
          inlineStylesheet: false, collectFonts: false, recordCanvas: false, recordCrossOriginIframes: false,
          checkoutEveryNms: 3500, plugins: [],
          emit(event) {
            if (!isLive()) { queueMicrotask(() => stop()); return; }
            if (exact() !== allowedUrl || routePending) { pause(); return; }
            const sanitized = redact(event);
            if (sanitized) {
              try { send({ type: "CC_LOCAL_REPLAY_EVENT", event: sanitized }).catch(() => stop(false)); }
              catch { stop(false); }
            }
          }
        });
        if (typeof created !== "function" || active !== state || routePending) {
          try { created?.(); } catch {} return false;
        }
        off = created; return true;
      } catch { try { created?.(); } catch {} return false; }
    }
    const state = {
      nonce, transferId, stop,
      async observe(id, url, count, verifiedPromotion) {
        if (id !== transferId || !isLive()) return;
        const nextUrl = url.split("#", 1)[0];
        if (count >= 10) { stop(true, "ten_followups"); return; }
        if (nextUrl === allowedUrl) return;
        if (!verifiedPromotion || exact() !== nextUrl) { stop(true, "route_unverified"); return; }
        pause();
        if (approving) return;
        approving = true;
        try {
          const reply = await send({ type: "CC_LOCAL_REPLAY_ROUTE", transferId });
          if (!reply?.ok || !isLive() || exact() !== nextUrl) { stop(true, "route_unverified"); return; }
          allowedUrl = nextUrl; routePending = false; routeSince = 0;
          badge.textContent = "● Local replay · Stop";
          if (!recordCurrent()) stop();
        } catch { stop(); } finally { approving = false; }
      },
    };
    active = state;
    badge.addEventListener("click", event => { if (event.isTrusted) stop(true, "manual"); });
    document.documentElement.append(badge);
    window.addEventListener("pagehide", stopOnLeave);
    window.navigation?.addEventListener("navigate", onNavigate);
    window.addEventListener("popstate", onPopState);
    document.addEventListener("visibilitychange", onVisibility);
    if (!recordCurrent()) { stop(); return false; }
    timer = setTimeout(() => stop(true, "time_limit"), Math.max(0, expiry - Date.now()));
    navigationTimer = setInterval(() => {
      if (!isLive()) return stop();
      if (exact() !== allowedUrl && !routePending) pause();
      if (routeSince && Date.now() - routeSince >= 12000) stop(true, "route_unverified");
    }, 150);
    return true;
  },
  stop(nonce) { if (active?.nonce === nonce) active.stop(false); },
  // Called only from CapContext's existing isolated follow-up observer, after
  // its route and authored-turn checks. No web-page messages can approve it.
  observeFollowUps(id, url, count, verifiedPromotion) { void active?.observe(id, url, count, verifiedPromotion); },
  watchEnded(id) { if (active?.transferId === id) active.stop(); }
};
