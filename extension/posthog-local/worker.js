(function (root) {
  const PAGE = "posthog-local/record.html", PORT = "capcontext-owner-replay";
  const HOSTS = new Set(["chatgpt.com", "claude.ai", "grok.com", "gemini.google.com", "chat.deepseek.com"]);
  const MAX_MS = 180000, ARM_MS = 600000, ROUTE_GRACE_MS = 12000;
  const clean = value => typeof value === "string" ? value.split("#", 1)[0] : "";
  function supported(value) {
    try { const url = new URL(value); return url.protocol === "https:" && HOSTS.has(url.hostname); } catch { return false; }
  }
  function sameHost(a, b) {
    try { return supported(a) && supported(b) && new URL(a).origin === new URL(b).origin; } catch { return false; }
  }
  async function isDevelopment(api) {
    try { return (await api.management.getSelf()).installType === "development"; } catch { return false; }
  }
  function createReplayController(api, timers = globalThis) {
    let port = null, armUntil = 0, run = null, timer = null, busy = false;
    const announce = message => { try { port?.postMessage(message); } catch {} };
    function stop(reason = "Stopped") {
      armUntil = 0;
      if (timer !== null) timers.clearInterval(timer);
      timer = null;
      const previous = run; run = null;
      if (previous?.id !== null && previous?.id !== undefined) {
        void api.scripting.executeScript({ target: { tabId: previous.id, frameIds: [0] },
          func: nonce => globalThis.CapContextDevRecorder?.stop(nonce), args: [previous.nonce] }).catch(() => {});
        void api.action?.setBadgeText?.({ tabId: previous.id, text: "" })?.catch(() => {});
      }
      announce({ kind: "end", reason });
    }
    function connect(next) {
      if (next.name !== PORT || next.sender?.id !== api.runtime.id ||
          next.sender.url !== api.runtime.getURL(PAGE) || next.sender.tab?.incognito || port) return;
      // The install type is supplied by Chrome, not by a content script,
      // telemetry identity, remote configuration or a caller-provided flag.
      const allowed = isDevelopment(api);
      port = next;
      next.onDisconnect.addListener(() => { if (port === next) { port = null; stop(); } });
      next.onMessage.addListener(async message => {
        if (port !== next || !await allowed || port !== next) return;
        if (message?.kind === "stop") return stop();
        if (message?.kind !== "arm" || armUntil || run) return;
        const origin = message.region === "us" ? "https://us.i.posthog.com/*" :
          message.region === "eu" ? "https://eu.i.posthog.com/*" : null;
        const assets = message.region === "us" ? "https://us-assets.i.posthog.com/*" :
          message.region === "eu" ? "https://eu-assets.i.posthog.com/*" : null;
        if (!origin || !await api.permissions.contains({ origins: [origin, assets] }).catch(() => false) || port !== next || armUntil || run) return;
        armUntil = Date.now() + ARM_MS;
        timer = timers.setInterval(() => { void sample(); }, 250);
        announce({ kind: "armed" });
      });
      void allowed.then(ok => { if (!ok && port === next) { announce({ kind: "end", reason: "Unpacked developer installation required" }); port = null; next.disconnect?.(); } });
    }
    function claim(operation, tab) {
      if (!port || !armUntil || Date.now() >= armUntil || run ||
          !operation?.transferId || !tab?.active || tab.incognito || !supported(operation.sourceUrl) ||
          operation.sourceTabId !== tab.id) return;
      run = { operation: operation.transferId, sourceId: operation.sourceTabId, nonce: crypto.randomUUID(),
        id: null, url: "", document: null, started: false, awaitingRouteAt: 0, promotions: 0, expires: armUntil };
      armUntil = 0;
    }
    function adopt(operation, tabId, isLanding) {
      if (!run || run.operation !== operation?.transferId || run.sourceId !== operation.sourceTabId ||
          !Number.isInteger(tabId) || typeof isLanding !== "function" || tabId === run.sourceId) return;
      // Never follow a retry/recovery to a different destination tab.
      if (run.id !== null && run.id !== tabId) return stop("Another destination opened");
      run.id = tabId; run.isLanding = isLanding; run.expires = Date.now() + MAX_MS;
      void sample();
    }
    async function sample() {
      if (busy) return;
      if (!run) { if (armUntil && Date.now() >= armUntil) stop("Arming time expired"); return; }
      const current = run;
      if (Date.now() >= current.expires) return stop("Time limit reached");
      if (current.id === null) return;
      busy = true;
      try {
        const tab = await api.tabs.get(current.id).catch(() => null);
        if (run !== current) return;
        if (!tab || tab.incognito || tab.discarded) return stop("Destination closed");
        const url = clean(tab.url);
        if (!current.started) {
          if (!tab.active || tab.status !== "complete" || !url || url === "about:blank") return;
          if (!supported(url) || !current.isLanding(url)) return stop("Destination is not the fresh selected chat");
          current.url = url;
          await api.scripting.executeScript({ target: { tabId: current.id, frameIds: [0] }, files: ["posthog-local/capture.js"] });
          if (run !== current) return;
          // Initial RRWeb snapshots may be emitted before executeScript returns.
          current.started = true;
          announce({ kind: "begin" });
          const started = await api.scripting.executeScript({ target: { tabId: current.id, frameIds: [0] },
            func: (nonce, expected, expires, transferId) => globalThis.CapContextDevRecorder?.start(nonce, expected, expires, transferId) || false,
            args: [current.nonce, current.url, current.expires, current.operation] });
          if (run !== current) {
            void api.scripting.executeScript({ target: { tabId: current.id, frameIds: [0] },
              func: nonce => globalThis.CapContextDevRecorder?.stop(nonce), args: [current.nonce] }).catch(() => {}); return;
          }
          if (started.length !== 1 || !started[0].result || !started[0].documentId ||
              (current.document && current.document !== started[0].documentId)) return stop("Could not safely start selected document");
          current.document = started[0].documentId;
          void api.action?.setBadgeText?.({ tabId: current.id, text: "REC" })?.catch(() => {});
        } else {
          if (!tab.active) return stop("Destination left the foreground");
          if (url !== current.url) {
            if (!sameHost(current.url, url)) return stop("Destination navigated away");
            if (!current.awaitingRouteAt) current.awaitingRouteAt = Date.now();
            if (Date.now() - current.awaitingRouteAt >= ROUTE_GRACE_MS) return stop("Unverified conversation change");
          } else if (current.awaitingRouteAt && Date.now() - current.awaitingRouteAt >= ROUTE_GRACE_MS) return stop("Navigation was not verified");
        }
      } catch { if (run === current) stop("Recorder could not start safely"); }
      finally { busy = false; }
    }
    function trusted(message, sender) {
      return !!run?.started && !!port && Date.now() < run.expires &&
        sender?.id === api.runtime.id && sender.frameId === 0 && sender.tab?.id === run.id && sender.tab.active &&
        !sender.tab.incognito && typeof sender.documentId === "string" &&
        (!run.document || run.document === sender.documentId) && message.nonce === run.nonce;
    }
    api.runtime.onConnect.addListener(connect);
    api.runtime.onMessage.addListener((message, sender, sendResponse) => {
      if (!trusted(message || {}, sender)) return;
      const url = clean(sender.url);
      if (message.type === "CC_LOCAL_REPLAY_STOP") {
        const reasons = { ten_followups: "Ten follow-ups recorded", time_limit: "Time limit reached",
          route_left: "Destination navigated away", route_unverified: "Unverified conversation change",
          document_left: "Destination document closed", hidden: "Destination left the foreground", manual: "Stopped manually" };
        stop(Object.hasOwn(reasons, message.code) ? reasons[message.code] : "Recording ended"); return;
      }
      if (message.type === "CC_LOCAL_REPLAY_ROUTE") {
        // Only the existing isolated follow-up observer supplies promotion
        // evidence. The browser-provided sender URL/document pins this route.
        if (!run.document || run.operation !== message.transferId || run.promotions >= 2 ||
            !sameHost(run.url, url) || url === run.url) { stop("Conversation changed"); sendResponse?.({ ok: false }); return; }
        run.url = url; run.awaitingRouteAt = 0; run.promotions++;
        sendResponse?.({ ok: true }); return;
      }
      if (url !== run.url || (sender.tab.url && clean(sender.tab.url) !== url)) return;
      if (message.type === "CC_LOCAL_REPLAY_DIAGNOSTIC") {
        if (["snapshot_ready", "snapshot_compacted", "snapshot_oversize", "snapshot_complexity", "snapshot_invalid"].includes(message.code)) {
          run.document = sender.documentId;
          announce({ kind: "diagnostic", code: message.code });
        }
        return;
      }
      if (message.type !== "CC_LOCAL_REPLAY_EVENT") return;
      run.document = sender.documentId;
      const event = message.event;
      if (!event || ![0, 1, 2, 3, 4].includes(event.type) || !Number.isSafeInteger(event.timestamp) ||
          (event.type === 3 && ![0, 1, 2, 3, 4, 5, 6].includes(event.data?.source))) return;
      try { if (JSON.stringify(event).length > 800000) return; } catch { return; }
      announce({ kind: "replay-event", role: "destination", event });
    });
    api.tabs.onRemoved.addListener(tabId => { if (run?.id === tabId) stop("Destination closed"); });
    api.tabs.onUpdated.addListener((tabId, change) => {
      if (run?.id !== tabId || !run.started) return;
      if (change.status === "loading" || (change.url && !sameHost(run.url, change.url))) stop("Destination navigated away");
      else if (change.url && clean(change.url) !== run.url && !run.awaitingRouteAt) run.awaitingRouteAt = Date.now();
    });
    return { claim, adopt, sample, stop };
  }
  if (typeof module === "object" && module.exports) module.exports = { createReplayController, isDevelopment };
  else if (root.chrome?.management?.getSelf && root.chrome?.runtime?.onConnect && root.chrome?.tabs?.onUpdated)
    root.CapLocalReplay = createReplayController(root.chrome);
})(globalThis);
