const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const { CdpSession, createSmokeExtension, dispatchTrustedFixtureInput, startBrave, getTargets, waitFor,
  waitForProcessExit, providerPlacementFixture, serveEmptyUserFeedback } = require("./run-extension-smoke");

// Installed extension, isolated browser, synthetic chats and a local HTTP server.
async function run() {
  let checks = 0;
  const sourceText = "The synthetic handoff must carry the following details: keep the exact context from the original chat.";
  const server = http.createServer((req, res) => {
    if (serveEmptyUserFeedback(req, res)) return;
    if (req.url === "/extension-controls.json") {
      checks++; res.writeHead(410).end(); return;
    }
    if (req.url === "/api/user-notices") { req.resume(); res.writeHead(200, { "Content-Type": "application/json" }).end('{"notice":null}'); return; }
    if (req.method === "POST") { req.resume(); res.writeHead(204).end(); return; }
    const source = req.url.startsWith("/a/chat/s/");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (source) {
      res.end(providerPlacementFixture("deepseek").replace("deepseek inline smoke", "Cap Context handoff test")
        .replace("<body>", `<body><main style="padding:40px"><h1>Picker handoff test</h1><p>Isolated Brave fixture; synthetic context only.</p>
          <div data-message-author-role="user">${sourceText}</div><div data-message-author-role="assistant">The agreed decision is preserved in full.</div></main>`));
      return;
    }
    res.end(`<html><title>Cap Context handoff test</title><body style="background:#262624;color:#eee;font:16px Arial;padding:60px">
      <h1>Picker handoff test</h1><p>Isolated Brave fixture; synthetic context only.</p>
      ${source ? `<div data-message-author-role="user">${sourceText}</div><div data-message-author-role="assistant">The agreed decision is preserved in full.</div>` : ""}
      <textarea placeholder="${source ? "Message DeepSeek" : "Reply to Claude"}" style="margin-top:160px;width:65%;height:80px"></textarea></body></html>`);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "cap-picker-handoff-"));
  let child, page, worker;
  try {
    const extension = await createSmokeExtension(temp, origin);
    const profile = path.join(temp, "profile");
    const started = await startBrave(profile, [`--disable-extensions-except=${extension}`,
      `--load-extension=${extension}`, "--remote-debugging-port=0", "--remote-allow-origins=*", "--no-first-run",
      "--no-default-browser-check", "--disable-background-networking", "--new-window", "about:blank"]);
    child = started.child;
    const port = started.port;
    const workerTarget = await waitFor(async () => (await getTargets(port)).find(t => t.type === "service_worker"), "handoff worker");
    worker = await CdpSession.connect(workerTarget.webSocketDebuggerUrl); await worker.call("Runtime.enable");
    const target = await waitFor(async () => (await getTargets(port)).find(t => t.type === "page"), "handoff page");
    page = await CdpSession.connect(target.webSocketDebuggerUrl); await page.call("Runtime.enable");
    await page.call("Emulation.setFocusEmulationEnabled", { enabled: true });
    await page.call("Page.navigate", { url: `${origin}/a/chat/s/emergency?__cap_context_smoke_platform=deepseek` });
    const context = await waitFor(() => page.getExtensionContextId(), "handoff content world");
    const orbVisible = () => page.evaluate('!!document.getElementById("context-generator-bubble")?.getBoundingClientRect().width', context);
    await waitFor(orbVisible, "initial orb");
    // Brave keeps the original sender.url when a chat changes without a reload.
    await page.evaluate('history.pushState({}, "", "/a/chat/s/new-chat" + location.search)');
    // Observe the opening click before the deferred history read.
    await page.evaluate(`document.getElementById("context-generator-bubble").addEventListener("click", () => {
      window.__hints = [...document.querySelectorAll('link[rel="preconnect"][id^="context-generator-preconnect-"]')]
        .map(link => link.id.split("-").pop()).sort();
    }, { once: true })`);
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
    const opened = await waitFor(async () => (await getTargets(port)).find(t => t.type === "page" && t.url.includes("/destination")), "destination after selection");
    const probe = await worker.evaluate("globalThis.__tabProbe");
    assert.equal(probe.active, false);
    console.log("Click to inactive tab request (ms):", probe.at - await page.evaluate("window.__clickedAt"), "prior tab reads:", probe.reads);
    const draft = await CdpSession.connect(opened.webSocketDebuggerUrl);
    try {
      await waitFor(() => draft.evaluate(`document.querySelector("textarea")?.value.includes(${JSON.stringify(sourceText)})`), "synthetic draft pasted");
    } finally { draft.close(); }
    await waitFor(async () => !await page.evaluate("window.__capSmokeDomState()", context), "transfer completion");
    const timing = await waitFor(() => worker.evaluate(`chrome.storage.local.get("context-generator-last-transfer-stats-v1")
      .then(v => v["context-generator-last-transfer-stats-v1"]?.timeline?.find(m => m.label === "tab open response")?.detail)`),
      "tab timing in local receipt");
    assert.equal(timing.createAttempts, 1);
    for (const key of ["clickToWorkerMs", "placementMs", "createMs"]) assert.ok(timing[key] >= 0, key);
    console.log("Background tab timing (ms)", timing);
    assert.equal(checks, 0, "startup, navigation, picker and paste must not fetch controls");
    assert.equal(await worker.evaluate('chrome.alarms.get("refresh-cap-context-remote-controls").then(a => !!a)'), false);
    await page.call("Target.closeTarget", { targetId: opened.id });
    console.log("PASS picker-to-paste without remote control requests or an idle polling alarm.");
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
