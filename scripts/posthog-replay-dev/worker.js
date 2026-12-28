(function (root) {
  const START = "cc-dev-replay-start";
  const STOP = "cc-dev-replay-stop";
  const PLATFORMS = ["claude.ai", "chatgpt.com", "gemini.google.com", "grok.com", "chat.deepseek.com"];
  const MAX_MS = 180000;
  function supported(url) {
    try { const parsed = new URL(url); return parsed.protocol === "https:" && PLATFORMS.includes(parsed.hostname); }
    catch { return false; }
  }
  const baseUrl = url => typeof url === "string" ? url.split("#", 1)[0] : "";
  function createReplayController(api, timers = globalThis) {
    let port = null, armed = false, includeDestination = false, run = null, interval = null, busy = false;
    const announce = message => { try { port?.postMessage(message); } catch {} };
    const fixedStages = new Set(["destination_prepare", "destination_open", "destination_activate", "paste_dispatch", "paste_ack", "failure"]);
    const cleanupMenu = () => { for (const id of [START, STOP]) { try { void Promise.resolve(api.contextMenus.remove(id)).catch(() => {}); } catch {} } };
    function stop(reason = "Stopped") {
      if (interval !== null) timers.clearInterval(interval);
      interval = null;
      armed = false;
      const previousRun = run;
      run = null;
      cleanupMenu();
      if (previousRun) {
        for (const tabId of [previousRun.sourceId, previousRun.destId].filter(Number.isInteger)) {
          // Stop only our local native recorder, if its nonce still matches.
          void api.scripting.executeScript({ target: { tabId, frameIds: [0] },
            func: nonce => { globalThis.CapContextDevRecorder?.stop(nonce); },
            args: [previousRun.nonce] }).catch(() => {});
        }
        announce({ kind: "end", reason });
      }
    }
    function connect(nextPort) {
      const sender = nextPort.sender;
      if (nextPort.name !== "capcontext-local-replay-dev" || sender?.id !== api.runtime.id ||
          sender.url !== api.runtime.getURL("local-replay-dev/record.html")) return;
      if (port) { try { nextPort.disconnect(); } catch {} return; }
      port = nextPort;
      port.onDisconnect.addListener(() => { stop(); port = null; });
      port.onMessage.addListener(message => {
        if (message?.kind === "arm" && !armed && !run) {
          armed = true;
          includeDestination = message.includeDestination === true;
          cleanupMenu();
          try {
            api.contextMenus.create({ id: START, title: "Start CapContext replay (my dummy chat only)", contexts: ["page"], documentUrlPatterns: PLATFORMS.map(x => "https://" + x + "/*") });
            api.contextMenus.create({ id: STOP, title: "Stop CapContext local replay", contexts: ["page"], documentUrlPatterns: PLATFORMS.map(x => "https://" + x + "/*") });
            announce({ kind: "armed" });
          } catch { stop("Could not create test controls"); }
        } else if (message?.kind === "stop") stop();
      });
    }
    async function chooseTab(current) {
      if (current.destId !== null) {
        const dest = await api.tabs.get(current.destId).catch(() => null);
        if (!dest) { stop("Destination closed"); return null; }
        if (dest.windowId === current.windowId) {
          const seen = baseUrl(dest.url);
          if (!supported(seen) || !current.isLanding(seen)) {
            if (seen !== "about:blank" && seen) stop("Destination left its new-chat page");
            return null;
          }
          // Capture this explicitly included fresh target during background
          // preparation too. The source stays recorded while active.
          if (!current.documents.has(dest.id) || dest.active) return { tab: dest, role: "destination", url: seen };
        }
      }
      const source = await api.tabs.get(current.sourceId).catch(() => null);
      if (!source || baseUrl(source.url) !== current.sourceUrl) { stop("Source changed or closed"); return null; }
      if (source.active && source.windowId === current.windowId) return { tab: source, role: "source", url: current.sourceUrl };
      return null;
    }
    async function sample() {
      if (busy || !run) return;
      const current = run;
      if (Date.now() >= current.expiresAt) { stop("Test time limit reached"); return; }
      busy = true;
      try {
        const chosen = await chooseTab(current);
        if (!chosen || run !== current) return;
        const existing = current.documents.get(chosen.tab.id);
        if (existing?.url === chosen.url) return;
        // Execute only in this exact approved document. The program itself
        // refuses changed URLs or hidden documents before starting rrweb.
        await api.scripting.executeScript({ target: { tabId: chosen.tab.id, frameIds: [0] },
          files: ["local-replay-dev/capture.js"] });
        if (run !== current) return;
        const started = await api.scripting.executeScript({ target: { tabId: chosen.tab.id, frameIds: [0] },
          func: (nonce, expected, expiry, allowHidden) => globalThis.CapContextDevRecorder?.start(nonce, expected, expiry, allowHidden) || false,
          args: [current.nonce, chosen.url, current.expiresAt, chosen.role === "destination"] });
        if (run !== current || started.length !== 1 || typeof started[0].documentId !== "string" || !started[0].result) return;
        current.documents.set(chosen.tab.id, { id: started[0].documentId, url: chosen.url });
      } catch { /* Landing before injection and restricted documents are normal. */ }
      finally { busy = false; }
    }
    function click(info, tab) {
      if (info.menuItemId === STOP) { stop(); return; }
      if (info.menuItemId !== START || !armed || !port || run || !tab?.active ||
          !Number.isInteger(tab.id) || !Number.isInteger(tab.windowId) || !supported(tab.url) || tab.incognito) return;
      run = { nonce: crypto.randomUUID(), includeDestination, sourceId: tab.id, sourceUrl: baseUrl(tab.url), windowId: tab.windowId,
        destId: null, isLanding: () => false, operationId: null, documents: new Map(), expiresAt: Date.now() + MAX_MS };
      armed = false;
      try { void Promise.resolve(api.contextMenus.remove(START)).catch(() => {}); } catch {}
      announce({ kind: "begin" });
      interval = timers.setInterval(() => { void sample(); }, 500);
      void sample();
    }
    api.runtime.onConnect.addListener(connect);
    api.runtime.onMessage.addListener((message, sender) => {
      if (message?.type !== "CC_LOCAL_REPLAY_EVENT" || !run || sender?.id !== api.runtime.id || sender.frameId !== 0 ||
          message.nonce !== run.nonce || Date.now() >= run.expiresAt || !sender.tab || !sender.documentId) return;
      let role;
      if (sender.tab.id === run.sourceId && sender.tab.active && baseUrl(sender.url) === run.sourceUrl) role = "source";
      else if (sender.tab.id === run.destId && run.isLanding(baseUrl(sender.url))) role = "destination";
      else return;
      const known = run.documents.get(sender.tab.id);
      if (known && known.id !== sender.documentId) { stop("Page document changed"); return; }
      // Initial snapshots can arrive synchronously before executeScript
      // returns the document identity. Bind the browser-provided sender now.
      run.documents.set(sender.tab.id, { id: sender.documentId, url: baseUrl(sender.url) });
      const event = message.event;
      if (!event || ![0,1,2,3,4].includes(event.type) || !Number.isSafeInteger(event.timestamp)) return;
      if (event.type === 3 && ![0,1,2,3,4,5,6].includes(event.data?.source)) return;
      try { if (JSON.stringify(event).length > 800000) return; } catch { return; }
      announce({ kind: "replay-event", role, event });
    });
    api.contextMenus.onClicked.addListener(click);
    return {
      claim(operation) {
        if (!run || run.operationId !== null || operation?.sourceTabId !== run.sourceId ||
            baseUrl(operation.sourceUrl) !== run.sourceUrl) return;
        run.operationId = operation.transferId;
        announce({ kind: "stage", stage: "destination_prepare" });
      },
      adopt(operation, tabId, isLanding) {
        if (!run || !run.includeDestination || run.operationId === null || operation?.transferId !== run.operationId ||
            operation.sourceTabId !== run.sourceId || !Number.isInteger(tabId)) return;
        if (run.destId !== null && run.destId !== tabId) { stop("Another destination opened"); return; }
        run.destId = tabId;
        run.isLanding = isLanding;
      },
      stage(operation, event) {
        if (!run || run.operationId === null || operation?.transferId !== run.operationId || !fixedStages.has(event)) return;
        announce({ kind: "stage", stage: event });
      },
      stop,
      sample,
    };
  }
  if (typeof module === "object" && module.exports) module.exports = { createReplayController };
  else root.CapLocalReplay = createReplayController(chrome);
})(globalThis);
