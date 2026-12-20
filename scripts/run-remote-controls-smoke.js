// Installed worker/content scripts in a private Brave profile. The disposable
// copy shortens the poll interval and holds one response; all settings are synthetic.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const { defaults, STORAGE_KEY, ALARM } = require("../extension/remote-controls");
const { CdpSession, createSmokeExtension, startBrave, getTargets, waitFor,
  waitForProcessExit, providerPlacementFixture } = require("./run-extension-smoke");

async function run() {
  let config = defaults(), unavailable = false, holdSettings = false, checks = 0;
  const pendingSettings = new Set();
  const sourceText = "Remember the emergency test decision: keep the exact synthetic context available for manual copying.";
  const server = http.createServer((req, res) => {
    if (req.url === "/extension-controls.json") {
      checks++;
      if (holdSettings) { pendingSettings.add(res); res.once("close", () => pendingSettings.delete(res)); return; }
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
      .replace("const INTERVAL_MS = 60000;", "const INTERVAL_MS = 50;")
      .replace("const RENEW_AHEAD_MS = 5000;", "const RENEW_AHEAD_MS = 5;")
      .replace("timeoutMs = 3000", "timeoutMs = 20000"));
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
      if (rejected) assert.equal(after.checkedAt, before.checkedAt, "a failure must not renew the last good decision");
      else assert.equal(after.failedAt, 0, "a valid decision clears the failure throttle");
    }
    await update({ version: 1, disabled: { inlineOrb: ["deepseek"] } });
    await waitFor(async () => !await orbVisible(), "orb removed in the existing page");
    assert.equal(await page.evaluate('!!document.querySelector("textarea")'), true);
    await update(defaults());
    await waitFor(orbVisible, "orb restored without reload");
    console.log("PASS remote alarm updates remove and restore the orb in an already open chat.");

    const stopped = { version: 1, disabled: {
      transfers: ["deepseek", "claude"], automaticPaste: ["*"], jsonCapture: ["deepseek"]
    } };
    await update(stopped);
    assert.deepEqual((await readStored()).config.disabled.transfers, ["deepseek", "claude"], "keep the legacy wires/cache for rollback");
    assert.equal(await orbVisible(), true, "old stops cannot hide the orb");
    unavailable = true;
    await update(defaults(), { rejected: true });
    assert.deepEqual((await readStored()).config.disabled.automaticPaste, ["*"]);
    assert.deepEqual((await readStored()).config.disabled.transfers, ["deepseek", "claude"]);
    unavailable = false;
    await update({ version: 99, disabled: {} }, { rejected: true });
    assert.deepEqual((await readStored()).config.disabled.jsonCapture, ["deepseek"]);
    console.log("PASS old transfer stops are ignored; outage and malformed settings preserve independent stops.");

    // Keep settings unresolved while performing the real orb and tile clicks.
    // The independent stops already known to the browser must still forbid paste.
    config = stopped;
    holdSettings = true;
    await worker.evaluate(`chrome.alarms.create(${JSON.stringify(ALARM)}, {when: Date.now()+150})`);
    await waitFor(() => pendingSettings.size > 0, "the settings server is withholding a fresh reply");
    async function click(selector) {
      const point = await waitFor(() => page.evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el || !el.getBoundingClientRect().width) return null;
        const r = el.getBoundingClientRect();
        return {x: r.x + r.width / 2, y: r.y + r.height / 2};
      })()`), selector);
      for (const type of ["mousePressed", "mouseReleased"])
        await page.call("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
    }
    await page.evaluate(`document.addEventListener('click', event => {
      if (event.target.closest(".context-generator-destination-tile")) document.body.dataset.trustedTileClick = String(event.isTrusted);
    }, true)`);
    await click("#context-generator-bubble");
    await waitFor(() => page.evaluate('document.getElementById("context-generator-destination-sheet")?.getAttribute("aria-hidden") === "false" && getComputedStyle(document.getElementById("context-generator-destination-sheet")).opacity === "1"'), "visible picker");
    const selectClaude = await page.evaluate(`(() => {
      const tiles = [...document.querySelectorAll(".context-generator-destination-tile")];
      const index = tiles.findIndex(tile => tile.textContent.includes("Claude"));
      return index < 0 ? null : "#context-generator-destination-sheet .context-generator-destination-tile:nth-child(" + (index + 1) + ")";
    })()`);
    assert.ok(selectClaude);
    let destination;
    await worker.evaluate(`(async () => {
      const sourceTab = (await chrome.tabs.query({})).find(tab => tab.url?.includes("/a/chat/s/emergency"));
      if (!sourceTab) throw new Error("The fixture source tab is missing");
      const get = chrome.tabs.get, held = [];
      chrome.tabs.get = function (id, ...args) {
        if (id !== sourceTab.id) return get.call(chrome.tabs, id, ...args);
        return new Promise((resolve, reject) => held.push(() => get.call(chrome.tabs, id, ...args).then(resolve, reject)));
      };
      globalThis.__releaseEmergencySmokeLookup = () => {
        chrome.tabs.get = get;
        for (const resume of held) resume();
      };
    })()`);
    try {
      await click(selectClaude);
      destination = await waitFor(async () => (await getTargets(port)).find(t => t.type === "page" && t.url.includes("/destination") && t.url.includes("claude")), "prepared destination while settings and source lookup remain held");
      assert.equal(await page.evaluate('document.body.dataset.trustedTileClick'), "true");
      assert.ok(pendingSettings.size > 0, "require actual tab creation before reply or timeout");
      assert.equal((await getTargets(port)).filter(t => t.type === "page" && t.url.includes("/destination")).length, 1);
      assert.ok((await worker.evaluate("chrome.tabs.query({active:true}).then(tabs => tabs.map(tab => tab.url))"))
        .some(url => url.includes("/a/chat/s/emergency")), "background preparation must not steal focus");
    } finally {
      await worker.evaluate("globalThis.__releaseEmergencySmokeLookup?.()").catch(() => {});
    }
    holdSettings = false;
    for (const response of pendingSettings) {
      response.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      response.end(JSON.stringify(config));
    }
    await waitFor(() => page.evaluate(`document.getElementById("context-generator-fallback-text")?.value.includes(${JSON.stringify(sourceText)})`, context), "complete manual-copy context");
    assert.match(await page.evaluate('document.getElementById("context-generator-fallback-desc")?.textContent', context), /temporarily paused/);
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
