const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { setTimeout: sleep } = require("node:timers/promises");
const { enable, disable, project, workerName } = require("./setup.cjs");
const { createSmokeExtension, startFixtureServer, startBrave, waitFor, CdpSession, getTargets,
  SUMMARY_TEXT, waitForProcessExit } = require("../run-extension-smoke");

async function click(tab, expression) {
  const point = await waitFor(() => tab.evaluate(`(() => {
    const el = ${expression};
    const r = el?.getBoundingClientRect();
    if (!r?.width) return;
    const x = r.x + r.width/2, y = r.y + r.height/2;
    return el.contains(document.elementFromPoint(x,y)) ? { x, y } : null;
  })()`), expression, 8000);
  for (const type of ["mousePressed", "mouseReleased"]) {
    await tab.call("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
  }
}

// Check the actual wire data in the matching player. A 200 from ingestion
// alone cannot tell us whether a snapshot was replayable.
async function checkPlayback(tab, batches) {
  const bundle = path.join(path.dirname(require.resolve("rrweb")), "rrweb.umd.min.cjs");
  await tab.evaluate(fs.readFileSync(bundle, "utf8") + "\n;true");
  for (const win of new Set(batches.map(b => b.win))) {
    const events = batches.filter(b => b.win === win).flatMap(b => b.events);
    const source = events.some(e => e.data.tag === "picker");
    const view = await tab.evaluate(`(async () => {
      const events = ${JSON.stringify(events)};
      const root = document.createElement("div");
      document.body.append(root);
      const player = new rrweb.Replayer(events, { root, mouseTail: false });
      const at = events.find(event => event.data.tag === "${source ? "destination_selected" : "sent"}");
      player.pause(at.timestamp - events[0].timestamp - 1);
      await new Promise(resolve => setTimeout(resolve, 250));
      const doc = player.iframe.contentDocument;
      const visible = [...doc.querySelectorAll("button")].some(el =>
        el.textContent.includes("Claude") && el.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}));
      const pasted = [...doc.querySelectorAll("textarea")].some(el => el.value.includes("CONTEXT CARRY"));
      player.destroy();
      root.remove();
      return {visible, pasted};
    })()`);
    assert.ok(source ? view.visible : view.pasted, "Expected playable " + (source ? "picker" : "paste"));
  }
}

async function run(live) {
  const key = live ? project() : "fixture";
  const { server, origin } = await startFixtureServer();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cap-replay-"));
  const tabs = [];
  let browser;
  try {
    const dir = await createSmokeExtension(root, origin);
    const worker = path.join(dir, workerName);
    const manifest = () => JSON.parse(fs.readFileSync(path.join(dir, "manifest.json")));
    const before = manifest();
    enable(dir, key);
    for (const name of ["name", "version", "key", "permissions", "host_permissions", "optional_host_permissions"])
      assert.deepEqual(manifest()[name], before[name]);
    fs.appendFileSync(worker, `
      const originalFetch = fetch;
      globalThis.batches = [];
      globalThis.fetch = async (input, init) => {
        if (input !== "https://us.i.posthog.com/s/") return originalFetch(input, init);
        const { $snapshot_data: events, $session_id: session, $window_id: win } = JSON.parse(init.body).properties;
        const entry = { events, session, win };
        batches.push(entry);
        const response = ${live ? "await originalFetch(input, init)" : "new Response('ok')"};
        entry.status = response.status;
        return response;
      };`);
    browser = await startBrave(path.join(root, "profile"), [
      "--remote-debugging-port=0", "--remote-allow-origins=*", "--no-first-run", "--no-default-browser-check",
      "--new-window", "--window-size=1180,820", "--disable-extensions-except=" + dir, "--load-extension=" + dir,
      origin + "/source?__cap_context_smoke_platform=chatgpt"
    ]);
    async function connect(match) {
      const target = await waitFor(async () => (await getTargets(browser.port)).find(match), String(match), 12000);
      const tab = await CdpSession.connect(target.webSocketDebuggerUrl);
      tabs.push(tab);
      await tab.call("Runtime.enable");
      return tab;
    }
    const source = await connect(t => t.url.startsWith(origin + "/source"));
    // Do not race the first navigation against unpacked extension registration.
    const bg = await connect(t => t.url.endsWith("/" + workerName));
    await source.call("Page.bringToFront");
    await source.call("Page.reload", { ignoreCache: true });
    const read = () => bg.evaluate("batches");
    await waitFor(() => source.evaluate('!!document.querySelector("#context-generator-bubble")'), "orb", 10000);
    assert.deepEqual(await read(), []);
    await click(source, 'document.querySelector("#context-generator-bubble")');
    await sleep(1250);
    await click(source, '[...document.querySelectorAll(".context-generator-destination-tile")].find(el => el.textContent.includes("Claude"))');
    const dest = await connect(t => t.url.startsWith(origin + "/destination"));
    await waitFor(() => dest.evaluate('document.querySelector("textarea")?.value').then(v => v === SUMMARY_TEXT), "exact paste", 18000);
    await waitFor(() => dest.evaluate('window.__capContextSmokeStatusHistory?.some(t=>t.startsWith("Context ready."))'), "verified paste", 10000);
    await sleep(process.argv.includes("--idle") ? 36000 : 1200);
    const context = [...dest.executionContexts.values()].find(c => c.origin.startsWith("chrome-extension://"));
    assert.ok(context);
    const status = () => dest.evaluate("window.__contextGeneratorFollowUpStatus?.()", context.id);
    for (let i = 0; i <= 6; ++i) {
      await dest.evaluate(`(() => {
        const turn = document.createElement("div");
        turn.dataset.testid = "user-message";
        turn.textContent = ${i} ? "Private follow-up " + ${i} : document.querySelector("textarea").value;
        document.body.prepend(turn);
        document.querySelector("textarea").value = "";
        if (!${i}) setTimeout(() => history.pushState({}, "", "/chat/fixture" + location.search), 800);
      })()`);
      await waitFor(async () => (await status())?.observed === i, "turn " + i, 3500)
        .catch(async error => { throw Error(error.message + " " + JSON.stringify(await status())); });
    }
    await sleep(1200);
    const batches = await read(), events = batches.flatMap(b => b.events);
    const tags = events.filter(e => e.type === 5).map(e => e.data.tag);
    console.log("Replay stages", tags, "HTTP", batches.map(b => b.status));
    assert.equal(new Set(batches.map(b => b.session)).size, 1);
    assert.equal(new Set(batches.map(b => b.win)).size, 2);
    for (const win of new Set(batches.map(b => b.win)))
      assert.ok(batches.some(b => b.win === win && b.events.some(e => e.type === 2)));
    assert.deepEqual(events.filter(e => e.type === 5 && e.data.tag === "follow_up").map(e => e.data.payload.count), [1,2,3,4,5]);
    assert.equal(tags.at(-1), "five_follow_ups");
    assert.ok(tags.includes("picker") && tags.includes("paste_verified") && tags.includes("sent"));
    assert.ok(JSON.stringify(events).includes("CONTEXT CARRY"));
    assert.doesNotMatch(JSON.stringify(events), /SMOKE_USER_SENTINEL|Private follow-up|__cap_context_smoke_platform/);
    assert.ok(batches.every(b => b.status >= 200 && b.status < 300));
    if (live) console.log("Session", batches[0].session);
    await checkPlayback(dest, batches);
    disable(dir);
    assert.deepEqual(manifest(), before);
  } catch (error) {
    for (const tab of tabs) {
      for (const {method, params} of tab.events) {
        if (method === "Runtime.exceptionThrown") console.error(params.exceptionDetails.exception?.description?.slice(0,260));
        if (method === "Runtime.consoleAPICalled" && params.type === "warning")
          console.error(params.args.map(arg => arg.value).join(" ").slice(0,200));
      }
    }
    throw error;
  } finally {
    await tabs[0]?.call("Browser.close").catch(() => {});
    tabs.forEach(tab => tab.close());
    if (browser && !await waitForProcessExit(browser.child, 3500)) browser.child.kill();
    server.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
run(process.argv.includes("--live")).catch(error => { console.error(error); process.exitCode = 1; });
