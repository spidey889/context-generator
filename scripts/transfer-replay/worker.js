function installReplay(projectKey) {
  const enabled = chrome.management.getSelf().then(info => info.installType === "development", () => false);
  // PostHog indexes windows under a time-ordered session ID (UUID v7).
  function id() {
    const time = Date.now().toString(16).padStart(12, "0");
    return time.slice(0, 8) + "-" + time.slice(8) + "-7" + crypto.randomUUID().slice(15);
  }

  async function report(session, windowId, events) {
    const properties = {
      token: projectKey, distinct_id: session, $session_id: session, $window_id: windowId,
      $lib: "web", $snapshot_host: "transfer-test.invalid",
      $snapshot_bytes: new TextEncoder().encode(JSON.stringify(events)).length,
      $snapshot_data: events
    };
    const response = await fetch("https://us.i.posthog.com/s/", {
      method: "POST", credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
      headers: { "Content-Type": "text/plain;charset=UTF-8" },
      body: JSON.stringify({ event: "$snapshot", properties, timestamp: new Date().toISOString(), uuid: id() }),
      signal: AbortSignal.timeout(12000)
    });
    if (!response.ok) throw Error("Replay HTTP " + response.status);
  }

  const sources = new Map();
  chrome.runtime.onConnect.addListener(port => {
    if (port.name !== "cap-transfer-test") return;
    const sender = port.sender;
    if (sender.id !== chrome.runtime.id || sender.frameId !== 0 || !sender.tab || sender.tab.incognito) {
      port.disconnect();
      return;
    }
    const tab = sender.tab.id, windowId = id();
    let session, transfer, source, closed = false, queue = Promise.resolve();
    function close() {
      if (closed) return;
      closed = true;
      port.disconnect();
    }
    port.onDisconnect.addListener(close);
    port.onMessage.addListener(message => {
      if (!session) {
        if (message.role === "picker" && sender.tab.active) {
          session = id();
          source = true;
        } else if (message.role === "destination") {
          transfer = message.transfer;
          const start = sources.get(transfer);
          const op = transferOperations.get(transfer);
          if (!start || !op || op.sourceTabId !== start.tab || !op.createdTabIds.has(tab) ||
              op.controller.signal.aborted || Date.now() >= op.expiresAt) return close();
          session = start.session;
          sources.delete(transfer);
        } else return close();
        enabled.then(ok => {
          if (!closed && ok) port.postMessage({ ready: true });
          else close();
        });
      } else if (message.reading === true) {
        return;
      } else if (source && !transfer && message.select) {
        transfer = message.select;
        // The source may go into the background before the destination
        // connects. Keep only this binding across the port disconnect.
        sources.set(transfer, { tab, session });
        setTimeout(() => sources.delete(transfer), 360000);
      } else if (Array.isArray(message.batch) && message.batch.length) {
        queue = queue.then(async () => {
          if (await enabled) await report(session, windowId, message.batch);
        }).catch(error => {
          console.warn("Transfer replay upload failed", error.message);
          close();
        });
      } else close();
    });
  });
}
