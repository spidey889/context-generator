// Installed worker/content scripts in a private Brave profile. Shorten the poll
// interval and hold the synthetic response beyond slow browser startup.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const { defaults, STORAGE_KEY, ALARM } = require("../extension/remote-controls");
const { CdpSession, createSmokeExtension, dispatchTrustedFixtureInput, startBrave, getTargets, waitFor,
  waitForProcessExit, providerPlacementFixture, serveEmptyUserFeedback } = require("./run-extension-smoke");

async function run() {
  let config = defaults(), unavailable = false, checks = 0;
  let stall = false, heldResponse;
  const sourceText = "Remember the emergency test decision: keep the exact synthetic context available for manual copying.";
  const server = http.createServer((req, res) => {
    if (serveEmptyUserFeedback(req, res)) return;
    if (req.url === "/extension-controls.json") {
      checks++;
      if (stall) { heldResponse ??= res; return; }
      res.writeHead(unavailable ? 503 : 200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(config)); return;
    }
    if (req.url === "/api/user-notices") { req.resume(); res.writeHead(200, { "Content-Type": "application/json" }).end('{"notice":null}'); return; }
    if (req.method === "POST") { req.resume(); res.writeHead(204).end(); return; }
    const source = req.url.startsWith("/a/chat/s/");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (source) {
      res.end(providerPlacementFixture("deepseek").replace("deepseek inline smoke", "Cap Context emergency controls test")
        .replace("<body>", `<body><main style="padding:40px"><h1>Emergency controls test</h1><p>Isolated Brave fixture; synthetic context only.</p>
          <div data-message-author-role="user">${sourceText}</div><div data-message-author-role="assistant">The agreed decision is preserved in full.</div></main>`));
      return;
    }
    res.end(`<html><title>Cap Context emergency controls test</title><body style="background:#262624;color:#eee;font:16px Arial;padding:60px">
      <h1>Emergency controls test</h1><p>Isolated Brave fixture; synthetic context only.</p>
      ${source ? `<div data-message-author-role="user">${sourceText}</div><div data-message-author-role="assistant">The agreed decision is preserved in full.</div>` : ""}
      <textarea placeholder="${source ? "Message DeepSeek" : "Reply to Claude"}" style="margin-top:160px;width:65%;height:80px"></textarea></body></html>`);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "cap-emergency-controls-"));
  let child, page, worker;
  try {
    const extension = await createSmokeExtension(temp, origin);
    const controlsPath = path.join(extension, "remote-controls.js");
    const controlsSource = await fs.readFile(controlsPath, "utf8");
    assert.ok(controlsSource.includes("const INTERVAL_MS = 60000;"));
    assert.ok(controlsSource.includes("const RENEW_AHEAD_MS = 5000;"));
    await fs.writeFile(controlsPath, controlsSource
      .replace("timeoutMs = 3000", "timeoutMs = 30000")
      .replace("const INTERVAL_MS = 60000;", "const INTERVAL_MS = 50;")
      .replace("const RENEW_AHEAD_MS = 5000;", "const RENEW_AHEAD_MS = 5;"));
    const profile = path.join(temp, "profile");
    const started = await startBrave(profile, [`--disable-extensions-except=${extension}`,
      `--load-extension=${extension}`, "--remote-debugging-port=0", "--remote-allow-origins=*", "--no-first-run",
      "--no-default-browser-check", "--disable-background-networking", "--new-window", "about:blank"]);
    child = started.child;
    const port = started.port;
    const workerTarget = await waitFor(async () => (await getTargets(port)).find(t => t.type === "service_worker"), "controls worker");
    worker = await CdpSession.connect(workerTarget.webSocketDebuggerUrl); await worker.call("Runtime.enable");
    const target = await waitFor(async () => (await getTargets(port)).find(t => t.type === "page"), "controls page");
    page = await CdpSession.connect(target.webSocketDebuggerUrl); await page.call("Runtime.enable");
    await page.call("Emulation.setFocusEmulationEnabled", { enabled: true });
    await page.call("Page.navigate", { url: `${origin}/a/chat/s/emergency?__cap_context_smoke_platform=deepseek` });
    const context = await waitFor(() => page.getExtensionContextId(), "controls content world");
    const orbVisible = () => page.evaluate('!!document.getElementById("context-generator-bubble")?.getBoundingClientRect().width', context);
    await waitFor(orbVisible, "initial orb");
    const readStored = () => worker.evaluate(`chrome.storage.local.get(${JSON.stringify(STORAGE_KEY)}).then(s=>s[${JSON.stringify(STORAGE_KEY)}])`);
    async function update(next, { rejected = false } = {}) {
      config = next;
      const previous = checks;
      const before = await readStored();
      await worker.evaluate(`chrome.alarms.create(${JSON.stringify(ALARM)}, {when: Date.now()+150})`);
      const after = await waitFor(async () => {
        const state = await readStored();
        if (!state || checks <= previous) return null;
        return (rejected ? state.failedAt > (before?.failedAt || 0) : state.checkedAt > (before?.checkedAt || 0))
          ? state : null;
      }, rejected ? "durable failed refresh" : "alarm refresh and durable settings");
      if (rejected) {
        // A valid background refresh triggered by the preceding tab check can
        // finish saving after "before". Its timestamp can advance independently.
        assert.deepEqual(after.config, before.config, "failed refresh must preserve the stop");
        assert.ok(after.checkedAt < after.failedAt, "the failure is newer than the last success");
      } else assert.equal(after.failedAt, 0, "a valid decision clears the failure throttle");
    }
    await update({ version: 1, disabled: { inlineOrb: ["deepseek"] } });
    await waitFor(async () => !await orbVisible(), "orb removed in the existing page");
    assert.equal(await page.evaluate('!!document.querySelector("textarea")'), true);
    await update(defaults());
    await waitFor(orbVisible, "orb restored without reload");
    console.log("PASS remote alarm updates remove and restore the orb in an already open chat.");

    // Hold a due refresh across the real picker and destination write. Waiting
    // for the request to time out must not count as success.
    // Brave keeps the original sender.url when a chat changes without a reload.
    await page.evaluate('history.pushState({}, "", "/a/chat/s/new-chat" + location.search)');
    // Observe the opening click before the deferred history read.
    await page.evaluate(`document.getElementById("context-generator-bubble").addEventListener("click", () => {
      window.__hints = [...document.querySelectorAll('link[rel="preconnect"][id^="context-generator-preconnect-"]')]
        .map(link => link.id.split("-").pop()).sort();
    }, { once: true })`);
    stall = true;
    await worker.evaluate(`chrome.alarms.create(${JSON.stringify(ALARM)}, {when: Date.now()+150})`);
    await waitFor(() => heldResponse, "pending controls refresh");
    await dispatchTrustedFixtureInput(page, { selector: "#context-generator-bubble" });
    await page.evaluate(`(() => {
      const tile = [...document.querySelectorAll(".context-generator-destination-tile")]
        .find(tile => tile.textContent.includes("Claude"));
      tile.dataset.smokeTarget = "claude";
      tile.addEventListener("click", () => { window.__clickedAt = Date.now(); }, { capture: true, once: true });
    })()`);
    await worker.evaluate(`(() => {
      const create = chrome.tabs.create, get = chrome.tabs.get;
      let reads = 0;
      chrome.tabs.get = (...args) => { reads++; return get.apply(chrome.tabs, args); };
      chrome.tabs.create = (...args) => {
        globalThis.__tabProbe = { at: Date.now(), reads, active: args[0].active };
        chrome.tabs.create = create;
        chrome.tabs.get = get;
        return create.apply(chrome.tabs, args);
      };
    })()`);
    assert.deepEqual(await page.evaluate("window.__hints"),
      ["chatgpt", "claude", "deepseek", "gemini", "grok"]);
    assert.equal((await getTargets(port)).filter(t => t.type === "page" && t.url.includes("/destination")).length, 0);
    await dispatchTrustedFixtureInput(page, { selector: '[data-smoke-target="claude"]' });
    const opened = await waitFor(async () => (await getTargets(port)).find(t => t.type === "page" && t.url.includes("/destination")), "destination during refresh");
    const probe = await worker.evaluate("globalThis.__tabProbe");
    assert.equal(probe.active, false);
    console.log("Click to inactive tab request (ms):", probe.at - await page.evaluate("window.__clickedAt"), "prior tab reads:", probe.reads);
    const draft = await CdpSession.connect(opened.webSocketDebuggerUrl);
    try {
      await waitFor(() => draft.evaluate(`document.querySelector("textarea")?.value.includes(${JSON.stringify(sourceText)})`), "draft before controls return");
      assert.equal(heldResponse.destroyed, false, "settings request timed out before paste");
    } finally { draft.close(); }
    stall = false;
    heldResponse.setHeader("Content-Type", "application/json");
    heldResponse.end(JSON.stringify(config));
    await waitFor(async () => !await page.evaluate("window.__capSmokeDomState()", context), "transfer completion");
    const timing = await waitFor(() => worker.evaluate(`chrome.storage.local.get("context-generator-last-transfer-stats-v1")
      .then(v => v["context-generator-last-transfer-stats-v1"]?.timeline?.find(m => m.label === "tab open response")?.detail)`),
      "tab timing in local receipt");
    assert.equal(timing.createAttempts, 1);
    for (const key of ["clickToWorkerMs", "controlsMs", "placementMs", "createMs"]) assert.ok(timing[key] >= 0, key);
    console.log("Background tab timing (ms)", timing);
    await page.call("Target.closeTarget", { targetId: opened.id });
    console.log("PASS orb-to-Claude transfer pasted while the settings response was still pending.");

    await update({ version: 1, disabled: { transfers: ["deepseek"] } });
    await waitFor(async () => !await orbVisible(), "transfer stop hides orb");
    const response = await page.evaluate('chrome.runtime.sendMessage({type:"PREPARE_DESTINATION", destination:"claude"})', context);
    assert.equal(response.code, "feature_disabled");
    assert.equal((await getTargets(port)).filter(t => t.type === "page").length, 1, "No destination opens while stopped.");
    unavailable = true;
    await update(defaults(), { rejected: true });
    assert.deepEqual((await readStored()).config.disabled.transfers, ["deepseek"]);
    assert.equal(await orbVisible(), false);
    unavailable = false;
    await update({ version: 99, disabled: {} }, { rejected: true });
    assert.deepEqual((await readStored()).config.disabled.transfers, ["deepseek"]);
    console.log("PASS transfer shutdown blocks tab creation; outage and invalid data preserve the stop.");

    await update({ version: 1, disabled: { automaticPaste: ["*"], jsonCapture: ["deepseek"] } });
    await waitFor(orbVisible, "orb after transfer restart");
    await page.evaluate('window.__capSmokeStartDomTransfer()', context);
    // The prior successful transfer can leave the same text in the hidden backup.
    await waitFor(() => page.evaluate(`document.getElementById("context-generator-fallback-desc")?.textContent.includes("temporarily paused")
      && document.getElementById("context-generator-fallback-text")?.value.includes(${JSON.stringify(sourceText)})`, context), "paused paste with complete manual-copy context");
    const destination = await waitFor(async () => (await getTargets(port)).find(t => t.type === "page" && t.url.includes("/destination")), "prepared destination");
    const destinationPage = await CdpSession.connect(destination.webSocketDebuggerUrl);
    try { assert.equal(await destinationPage.evaluate('document.querySelector("textarea")?.value || ""'), ""); }
    finally { destinationPage.close(); }
    const state = await page.evaluate('window.__capSmokeDomState()', context);
    assert.equal(state, null, "Manual recovery releases the running transfer.");
    console.log("PASS actual capture-to-copy flow preserves the full context and leaves the destination empty when automatic paste is stopped.");
    const holdMs = Math.min(30000, Math.max(0, Number(process.env.CAP_CONTEXT_CONTROL_INSPECT_MS) || 0));
    if (holdMs) { console.log("UI_READY for inspection of the isolated manual-copy page."); await new Promise(resolve => setTimeout(resolve, holdMs)); }
    assert.ok(checks >= 6);
  } catch (error) {
    console.error({ checks, exceptions: page?.events.filter(event => event.method === "Runtime.exceptionThrown")
      .map(event => event.params?.exceptionDetails?.exception?.description || event.params?.exceptionDetails?.text) });
    throw error;
  } finally {
    if (page) { try { await page.call("Browser.close", {}, 5000); } catch {} }
    page?.close(); worker?.close(); child?.kill(); if (child) await waitForProcessExit(child, 5000);
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    if (!path.resolve(temp).startsWith(path.resolve(os.tmpdir()) + path.sep)) throw new Error("Unsafe smoke cleanup path.");
    await fs.rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  }
}
if (require.main === module) run().catch(error => { console.error(error); process.exitCode = 1; });
