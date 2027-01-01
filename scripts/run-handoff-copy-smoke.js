// Installed Brave coverage for manual handoff, using synthetic text, a local
// summary endpoint, a disabled destination and mocked clipboard writes only.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { CdpSession, waitForProcessExit, createSmokeExtension, startBrave,
  getTargets, waitFor, serveEmptyUserNotice } = require("./run-extension-smoke");

const SUMMARY = "CONTEXT CARRY — READY TO PASTE\n\nWHAT WE WERE DOING\nTesting a manual handoff.\n\nWHERE WE LEFT OFF\nThe complete summary is ready.\n\nKEY CONTEXT\nKeep all this text.\n\nNEXT STEP\nContinue after the user pastes it.";

async function run() {
  let destinations = 0, summaryRequests = 0;
  const telemetryRequests = [];
  const server = http.createServer(async (req, res) => {
    if (serveEmptyUserNotice(req, res)) return;
    const url = new URL(req.url, "http://localhost");
    if (req.method === "POST") {
      const chunks = [];
      for await (const chunk of req) if (url.pathname === "/api/telemetry") chunks.push(chunk);
      if (url.pathname === "/api/telemetry") {
        telemetryRequests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        res.writeHead(204); res.end(); return;
      }
      summaryRequests++;
      res.setHeader("Content-Type", "application/json");
      setTimeout(() => res.end(JSON.stringify({ summary: SUMMARY })), 250);
      return;
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Content-Security-Policy", "script-src 'nonce-handoff'; object-src 'none'; base-uri 'none'");
    if (url.pathname !== "/destination") {
      res.end('<html><title>Handoff copy fixture</title><body><h1>Handoff copy fixture</h1><textarea id="prompt-textarea" placeholder="Message"></textarea></body></html>');
      return;
    }
    destinations++;
    res.end('<html><title>Waiting destination fixture</title><body><form><textarea id="prompt-textarea" placeholder="Message" disabled></textarea><button type="button" id="send">Send</button></form><script nonce="handoff">window.sendClicks=0;document.getElementById("send").onclick=()=>window.sendClicks++;</script></body></html>');
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "cap-handoff-copy-")), profile = path.join(temp, "profile");
  let child, source;
  const destinationSessions = [];
  try {
    const extension = await createSmokeExtension(temp, origin);
    const contentPath = path.join(extension, "platform-content.js");
    const content = await fs.readFile(contentPath, "utf8");
    const probe = `
  window.__handoffStart = (scenario) => {
    window.__handoffScenario = scenario;
    window.__handoffCopied = [];
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: text => {
      if (scenario.startsWith('clipboard-failure')) return Promise.reject(new Error('Synthetic clipboard denial'));
      window.__handoffCopied.push(text); return Promise.resolve();
    } } });
    let text = scenario === 'stalled-tab' || scenario.startsWith('clipboard-failure') ? 'User: Preserve this exact short conversation.' : 'Verified synthetic conversation. '.repeat(400);
    const trace = beginTransferAttempt('chatgpt', 'test');
    if (scenario === 'large-local') {
      trace.conversationMessages = [
        { role: 'user', text: 'Help me plan a train trip through Japan.' },
        { role: 'assistant', text: 'Old timetable '.repeat(50000) },
        { role: 'user', text: 'Can we stop in Kyoto?' },
        { role: 'assistant', text: 'Yes, we can spend two days there.' }
      ];
      text = trace.conversationMessages.map(t => (t.role === 'user' ? 'User: ' : 'Assistant: ') + t.text).join('\\n\\n');
      window.__fullTranscript = text;
    }
    window.__handoffTrace = trace;
    window.__handoffExpected = text.length < MIN_BACKEND_CONVERSATION_CHARS ? createLocalContextCarry(text).summary : ${JSON.stringify(SUMMARY)};
    showOverlay('chatgpt'); markCaptureDone(trace, text);
    window.__handoffWork = runContextFlow('chatgpt', null, text, trace);
    return true;
  };
`;
    assert.ok(content.includes("  function checkInlinePlacementPathname() {"));
    let installed = content.replace("  function checkInlinePlacementPathname() {", probe + "  function checkInlinePlacementPathname() {");
    installed = installed.replace("  function startPasteHandoff(trace, text) {", `  function startPasteHandoff(trace, text) {
    if (window.__handoffScenario === 'timeout') trace.deadlineAt = Date.now() + 2500;`);
    // The real threshold is checked in slow-paste; shorten only the second
    // browser case, where delivery is held after the destination already wrote.
    // The earlier tab-preparation timer uses the same delay. Match only the
    // pending source offer and fail if the production hook moves.
    const offerTimer = /offer\.timer = setTimeout\(\(\) => \{[\s\S]*?\n    \}, PASTE_SOURCE_COPY_DELAY_MS\);/;
    assert.match(installed, offerTimer);
    installed = installed.replace(offerTimer, timer => timer.replace("PASTE_SOURCE_COPY_DELAY_MS",
      "window.__handoffScenario === 'slow-paste-landed' ? 1200 : PASTE_SOURCE_COPY_DELAY_MS"));
    // A lost delivery reply must still reach the source's own timeout recovery.
    installed = installed.replace("  async function notifyBackground(message) {", `  async function notifyBackground(message) {
    if (window.__handoffScenario === 'large-local') {
      if (message.type === 'SUMMARIZE_WITH_BACKEND') throw new Error('Synthetic summary outage');
      if (message.type === 'PREPARE_DESTINATION') return new Promise(() => {});
      if (message.type === 'TRANSFER_TO_DESTINATION') window.__unexpectedPaste = true;
    }
    if (window.__handoffScenario === 'stalled-tab' && message.type === 'PREPARE_DESTINATION') {
      const reply = await extensionRuntime.sendMessage(message);
      await new Promise(resolve => { window.__releaseTab = resolve; });
      return reply;
    }
    if (window.__handoffScenario === 'slow-paste-landed' && message.type === 'TRANSFER_TO_DESTINATION') {
      const gate = new Promise(resolve => { window.__releasePaste = resolve; });
      const reply = await extensionRuntime.sendMessage(message);
      await gate; return reply;
    }
    if (window.__handoffScenario === 'copy' && message.type === 'CANCEL_TRANSFER' && message.preserveDestination) {
      const gate = new Promise(resolve => { window.__releaseStop = resolve; });
      const reply = await extensionRuntime.sendMessage(message);
      await gate;
      return reply;
    }
    if (window.__handoffScenario === 'copy' && message.type === 'TRANSFER_TO_DESTINATION') {
      const gate = new Promise(resolve => { window.__releasePaste = resolve; });
      await extensionRuntime.sendMessage(message).catch(() => {});
      await gate;
      return { ok: true }; // Synthetic stale positive reply after the real cancellation.
    }
    if (['timeout', 'clipboard-failure-after-insert'].includes(window.__handoffScenario) && message.type === 'TRANSFER_TO_DESTINATION') {
      extensionRuntime.sendMessage(message).catch(() => {}); return new Promise(() => {});
    }
    if (window.__handoffScenario === 'stop-unconfirmed' && message.type === 'CANCEL_TRANSFER' && message.preserveDestination) {
      await extensionRuntime.sendMessage(message); throw new Error('Synthetic lost cancellation reply');
    }`);
    await fs.writeFile(contentPath, installed);
    const url = `${origin}/source?__cap_context_smoke_platform=chatgpt`;
    const started = await startBrave(profile, [`--disable-extensions-except=${extension}`,
      `--load-extension=${extension}`, "--remote-debugging-port=0", "--remote-allow-origins=*", "--no-first-run",
      "--disable-backgrounding-occluded-windows", "--no-default-browser-check", "--disable-component-update", "--disable-background-networking", "--new-window", url]);
    child = started.child;
    const port = started.port;
    const target = await waitFor(async () => (await getTargets(port)).find(t => t.type === "page" && t.url === url), "handoff source");
    source = await CdpSession.connect(target.webSocketDebuggerUrl); await source.call("Runtime.enable");
    const context = await waitFor(() => source.getExtensionContextId(), "installed source extension");
    await waitFor(() => source.evaluate("typeof window.__handoffStart === 'function'", context), "handoff test probe");
    for (const scenario of ["stalled-tab", "copy", "clipboard-failure", "clipboard-failure-after-insert", "stop-unconfirmed", "timeout", "success", "slow-paste", "slow-paste-landed"]) {
      await source.call("Page.bringToFront");
      await source.evaluate("document.getElementById('context-generator-fallback-dismiss')?.click()");
      const before = destinations;
      const summariesBefore = summaryRequests;
      const telemetryBefore = telemetryRequests.length;
      await source.evaluate(`window.__handoffStart(${JSON.stringify(scenario)})`, context);
      if (scenario === "copy") assert.equal(await source.evaluate("document.getElementById('context-generator-handoff-copy').style.display"), "none", "Copy must stay unavailable during the pending summary.");
      if (scenario === "stalled-tab") {
        await waitFor(() => source.evaluate("typeof window.__releaseTab === 'function'", context), "held initial tab reply");
        await new Promise(resolve => setTimeout(resolve, 10200));
        if (process.env.CAP_CONTEXT_HANDOFF_SCREENSHOT) {
          const shot = await source.call("Page.captureScreenshot", { format: "png" });
          await fs.writeFile(path.resolve(process.env.CAP_CONTEXT_HANDOFF_SCREENSHOT), Buffer.from(shot.data, "base64"));
        }
        assert.equal(await source.evaluate("document.getElementById('context-generator-handoff-copy').style.display"), "inline-flex",
          "Ready local text must be copyable after ten seconds without a tab reply.");
      } else await waitFor(() => source.evaluate("document.getElementById('context-generator-handoff-copy')?.style.display === 'inline-flex'"), "ready handoff copy action");
      const destinationTarget = await waitFor(async () => (await getTargets(port)).find(t => t.type === "page" && t.url.startsWith(origin + "/destination") && !destinationSessions.some(s => s.id === t.id)), "prepared destination");
      const destination = await CdpSession.connect(destinationTarget.webSocketDebuggerUrl);
      destinationSessions.push({ id: destinationTarget.id, session: destination });
      await destination.call("Runtime.enable");
      const expected = await source.evaluate("window.__handoffExpected", context);
      // Let the worker finish its one activation before returning to source;
      // otherwise it can switch tabs between our observation and native click.
      if (scenario !== "timeout" && scenario !== "stalled-tab") await waitFor(() => destination.evaluate("Boolean(document.getElementById('context-generator-destination-status'))"), "destination paste attempt");
      if (scenario === "clipboard-failure-after-insert") {
        await destination.evaluate("document.getElementById('prompt-textarea').disabled=false");
        await waitFor(() => destination.evaluate("document.getElementById('prompt-textarea').value").then(value => value === expected), "paste before the manual-copy click");
      }
      if (scenario === "slow-paste-landed") {
        await destination.evaluate("document.getElementById('prompt-textarea').disabled=false");
        await waitFor(() => destination.evaluate("document.getElementById('prompt-textarea').value").then(value => value === expected), "exact draft before delayed reply");
      }
      if (scenario.startsWith("slow-paste")) {
        await waitFor(() => source.evaluate("document.getElementById('context-generator-fallback-text')?.value", context)
          .then(value => value === expected), "passive source backup while destination is disabled", 20000);
        assert.equal(await destination.evaluate("document.visibilityState"), "visible", "Offering a backup does not activate the source.");
        assert.equal(await destination.evaluate("document.getElementById('prompt-textarea').value"), scenario === "slow-paste-landed" ? expected : "");
        assert.equal(await source.evaluate("window.__handoffTrace.completed", context), false);
      }
      await source.call("Page.bringToFront");
      if (scenario === "copy") {
        for (const width of [760, 320]) {
          await source.call("Emulation.setDeviceMetricsOverride", { width, height: 740, deviceScaleFactor: 1, mobile: false });
          const bounds = () => source.evaluate(`(() => { const b=document.getElementById('context-generator-handoff-copy'), r=b.getBoundingClientRect(); return {left:r.left,right:r.right,height:r.height,width:innerWidth,disabled:b.disabled,minHeight:parseFloat(getComputedStyle(b).minHeight)}; })()`);
          try {
            // The existing card scales descendants slightly; check CSS size as
            // well as the rendered target instead of assuming an unscaled 32px.
            await waitFor(async () => { const b=await bounds(); return b.left>=0 && b.right<=b.width && b.height>=30 && b.minHeight>=32 && !b.disabled; }, "copy action within the settled narrow card", 3000);
          } catch (error) {
            error.message += ` ${JSON.stringify(await bounds())}`;
            if (process.env.CAP_CONTEXT_HANDOFF_SCREENSHOT) {
              const shot = await source.call("Page.captureScreenshot", { format: "png" });
              await fs.writeFile(path.resolve(process.env.CAP_CONTEXT_HANDOFF_SCREENSHOT), Buffer.from(shot.data, "base64"));
            }
            throw error;
          }
        }
        if (process.env.CAP_CONTEXT_HANDOFF_SCREENSHOT) {
          const shot = await source.call("Page.captureScreenshot", { format: "png" });
          await fs.writeFile(path.resolve(process.env.CAP_CONTEXT_HANDOFF_SCREENSHOT), Buffer.from(shot.data, "base64"));
        }
        // Optional short inspection keeps this disposable window available to Computer Use.
        const inspectMs = Math.min(30000, Number(process.env.CAP_CONTEXT_HANDOFF_INSPECT_MS || 0));
        if (inspectMs) { console.log("Inspect the disposable Handoff copy fixture window."); await new Promise(resolve => setTimeout(resolve, inspectMs)); }
        await source.call("Emulation.clearDeviceMetricsOverride");
      }
      if (["stalled-tab", "copy", "clipboard-failure", "clipboard-failure-after-insert", "stop-unconfirmed"].includes(scenario)) {
        // Invoke the native button with a browser user gesture. Clipboard is
        // mocked; this fixture must not take OS focus away from the owner's apps.
        const clicked = await source.call("Runtime.evaluate", { expression: "document.getElementById('context-generator-handoff-copy').click()", contextId: context, userGesture: true, returnByValue: true });
        assert.equal(clicked.exceptionDetails, undefined);
        try {
          await waitFor(() => source.evaluate("window.__handoffTrace.completed", context), "manual takeover completion", 7000);
        } catch (error) {
          error.message += ` ${JSON.stringify(await source.evaluate("({cancelled:window.__handoffTrace.cancelled,manual:window.__handoffTrace.manualCopy,completed:window.__handoffTrace.completed,copies:window.__handoffCopied.length,button:document.getElementById('context-generator-handoff-copy').textContent})", context))}`;
          throw error;
        }
        if (!scenario.startsWith("clipboard-failure")) {
          const cleanup = await source.evaluate(`(() => {
            const overlay = document.getElementById('context-generator-overlay');
            const scrim = document.getElementById('context-generator-handoff-scrim');
            const button = document.getElementById('context-generator-handoff-copy');
            const orb = document.getElementById('context-generator-bubble');
            const notice = document.getElementById('context-generator-error-overlay');
            return { overlay: overlay.style.display, scrim: scrim.style.display, button: button.style.display,
              orbDisabled: orb?.disabled ?? false, confirmation: notice?.getAttribute('aria-hidden') === 'false'
                && notice.dataset.contextGeneratorCopyGlass === 'true'
                && document.getElementById('context-generator-error-title').textContent === 'Copied.' };
          })()`);
          assert.deepEqual(cleanup, { overlay: "none", scrim: "none", button: "none", orbDisabled: false, confirmation: true },
            "Clipboard success immediately restores the source and shows only its existing right-side confirmation.");
        }
        if (scenario === "stalled-tab") {
          assert.deepEqual(await source.evaluate("window.__handoffCopied", context), [expected]);
          await source.evaluate("window.__releaseTab(); window.__handoffWork", context);
          assert.equal(summaryRequests, summariesBefore);
        } else if (scenario === "copy" || scenario === "stop-unconfirmed") {
          assert.deepEqual(await source.evaluate("window.__handoffCopied", context), [expected]);
          const isConfirmed = () => source.evaluate(`(() => {
            const card = document.getElementById('context-generator-error-overlay');
            return card?.getAttribute('aria-hidden') === 'false' && card.dataset.contextGeneratorCopyGlass === 'true'
              && document.getElementById('context-generator-error-title').textContent === 'Copied.'
              && !document.getElementById('context-generator-fallback-modal');
          })()`);
          assert.equal(await isConfirmed(), true, "Clipboard success confirms in the source Zen notice without requiring a stop reply.");
          if (scenario === "copy") {
            assert.equal(await source.evaluate("document.hasFocus()"), true);
            await source.evaluate("window.__releaseStop(); window.__releasePaste(); window.__handoffWork", context);
            assert.equal(await isConfirmed(), true, "A stale paste reply cannot reopen the handoff or invite another copy.");
          }
        } else {
          assert.equal(await source.evaluate("document.getElementById('context-generator-fallback-text').value"), expected, "Clipboard failure preserves the full carry in the existing box.");
          assert.match(await source.evaluate("document.getElementById('context-generator-fallback-desc').textContent"), /try again/i);
          if (scenario === "clipboard-failure-after-insert") {
            assert.equal(await destination.evaluate("document.getElementById('prompt-textarea').value"), expected, "Manual takeover preserves an already-landed paste.");
            assert.match(await source.evaluate("document.getElementById('context-generator-fallback-title').textContent"), /check.*destination/i,
              "Cancelling future writes cannot prove the earlier paste did not land.");
          }
        }
      } else if (scenario === "timeout") {
        await waitFor(() => source.evaluate("window.__handoffTrace.expired", context), "bounded paste timeout");
        assert.equal(await source.evaluate("document.getElementById('context-generator-fallback-text').value"), expected);
        assert.match(await source.evaluate("document.getElementById('context-generator-fallback-modal').textContent"), /check.*destination/i);
      } else if (scenario.startsWith("slow-paste")) {
        await source.evaluate("document.getElementById('context-generator-fallback-copy').click()");
        await waitFor(() => source.evaluate("!document.getElementById('context-generator-fallback-modal')"), "manual copy closes while cancellation propagates");
        assert.deepEqual(await source.evaluate("window.__handoffCopied", context), [expected]);
        await destination.evaluate("document.getElementById('prompt-textarea').disabled=false");
        if (scenario === "slow-paste-landed") await source.evaluate("window.__releasePaste()", context);
        await source.evaluate("window.__handoffWork", context);
        await new Promise(resolve => setTimeout(resolve, 1200));
        assert.equal(await destination.evaluate("document.getElementById('prompt-textarea').value"), scenario === "slow-paste-landed" ? expected : "",
          "Source Copy blocks a future write without undoing a previously landed draft or closing its tab.");
        assert.equal(await source.evaluate("!document.getElementById('context-generator-fallback-modal')"), true, "Late success does not reopen the source box.");
      } else {
        await destination.evaluate("document.getElementById('prompt-textarea').disabled=false");
        await source.evaluate("window.__handoffWork", context);
        assert.equal(await destination.evaluate("document.getElementById('prompt-textarea').value"), expected);
        assert.equal(await source.evaluate("document.getElementById('context-generator-fallback-text').value"), expected, "Normal completion keeps its original backup box.");
        await source.call("Page.bringToFront");
        const backup = await source.evaluate(`(() => {
          const box = document.getElementById("context-generator-fallback-modal");
          const text = box.querySelector("textarea");
          const expand = document.getElementById("context-generator-fallback-expand");
          const height = text.clientHeight;
          expand.click();
          const enlarged = text.clientHeight > height && expand.getAttribute("aria-expanded") === "true";
          const value = text.value;
          expand.click();
          return {
            title: document.getElementById("context-generator-fallback-title").textContent,
            copy: document.getElementById("context-generator-fallback-copy").textContent,
            destination: box.textContent.includes("For ChatGPT"),
            enlarged, value, restored: text.clientHeight === height && text.value === value
          };
        })()`);
        assert.deepEqual(backup, { title: "Your summary is ready", copy: "Copy summary",
          destination: true, enlarged: true, value: expected, restored: true });
        await source.evaluate("document.getElementById('context-generator-fallback-copy').click()");
        await waitFor(() => source.evaluate("!document.getElementById('context-generator-fallback-modal')"), "source backup closes after copy");
        assert.deepEqual(await source.evaluate("window.__handoffCopied", context), [expected], "The standalone box copies the full summary once.");
        assert.equal(await source.evaluate("document.getElementById('context-generator-error-title').textContent"), "Copied.");
        assert.equal(await destination.evaluate("document.getElementById('prompt-textarea').value"), expected, "Copy leaves the destination draft intact.");
      }
      assert.equal(await source.evaluate("document.getElementById('context-generator-handoff-copy').style.display"), "none");
      if (scenario !== "success" && !scenario.startsWith("slow-paste")) {
        await destination.evaluate("document.getElementById('prompt-textarea').disabled=false; document.getElementById('prompt-textarea').value='User takes over manually';");
        await new Promise(resolve => setTimeout(resolve, 1200));
        assert.equal(await destination.evaluate("document.getElementById('prompt-textarea').value"), "User takes over manually", "No delayed insert or recovery can overwrite manual input.");
      }
      assert.equal(await destination.evaluate("window.sendClicks"), 0);
      assert.equal(destinations, before + 1, "No second destination or retry after manual takeover.");
      if (scenario.startsWith("clipboard-failure")) assert.equal(summaryRequests, summariesBefore, "A local carry never requests a summary.");
      if (["copy", "clipboard-failure", "clipboard-failure-after-insert", "stop-unconfirmed"].includes(scenario)) {
        const expectedEvent = scenario.startsWith("clipboard-failure") ? "copy_failed" : "copy_succeeded";
        const report = await waitFor(() => telemetryRequests.slice(telemetryBefore).findLast(payload =>
          payload.diagnostics?.recovery_events?.some(entry => entry.event === expectedEvent && entry.surface === "handoff_copy")),
        "the independent manual-copy recovery report");
        const observed = report.diagnostics.recovery_events.find(entry => entry.event === expectedEvent && entry.surface === "handoff_copy");
        assert.equal(observed.side, "source");
        assert.equal(observed.method, "clipboard");
        if (scenario === "copy") assert.equal(observed.stop_confirmed, true);
        if (scenario === "stop-unconfirmed") assert.equal(observed.stop_confirmed, undefined);
        assert.doesNotMatch(JSON.stringify(report.diagnostics), /Verified synthetic conversation|Testing a manual handoff|Preserve this exact short conversation/);
      }
      console.log(`PASS handoff ${scenario}: complete text, preserved destination, no late paste, no Send.`);
    }
    assert.equal(summaryRequests, 1, "The existing summary cache is reused by later attempts.");
    await source.call("Page.bringToFront");
    await source.evaluate("document.getElementById('context-generator-fallback-dismiss')?.click()");
    await source.evaluate("window.__handoffStart('large-local')", context);
    await waitFor(() => source.evaluate("document.getElementById('context-generator-fallback-short')?.getAttribute('aria-pressed') === 'true'"), "shortened recovery");
    if (process.env.CAP_CONTEXT_LOCAL_SCREENSHOT) {
      const shot = await source.call("Page.captureScreenshot", { format: "png" });
      await fs.writeFile(process.env.CAP_CONTEXT_LOCAL_SCREENSHOT, Buffer.from(shot.data, "base64"));
    }
    assert.equal(await source.evaluate(`(async () => {
      const get = id => document.getElementById('context-generator-fallback-' + id);
      const short = get('text').textContent;
      if (short.length > 80000 || !short.includes('train trip') || !short.includes('messages omitted') || !short.includes('Kyoto')) return false;
      get('copy').click();
      await Promise.resolve();
      get('full').click();
      const full = get('text').textContent;
      if (get('text').childElementCount < 2 || get('text').firstChild.style.contentVisibility !== 'auto') return false;
      if (!full.includes(window.__fullTranscript) || get('copy').textContent.includes('Copied')) return false;
      get('expand').click();
      get('copy').click();
      await Promise.resolve();
      get('short').click();
      return get('text').textContent === short && window.__handoffCopied[0] === short &&
        window.__handoffCopied[1] === full && !window.__unexpectedPaste;
    })()`, context), true);
    console.log("PASS large local recovery, both clipboard choices and no paste.");
  } finally {
    if (source) { try { await source.call("Browser.close", {}, 5000); } catch {} }
    source?.close(); destinationSessions.forEach(({ session }) => session.close()); child?.kill();
    if (child) await waitForProcessExit(child, 5000);
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    if (!path.resolve(temp).startsWith(path.resolve(os.tmpdir()) + path.sep)) throw new Error("Unsafe smoke cleanup path.");
    await fs.rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  }
}
if (require.main === module) run().catch(error => { console.error(error); process.exitCode = 1; });
