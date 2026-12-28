// Real native RRWeb capture on a controlled dummy AI DOM and actual PostHog
// SDK upload to intercepted endpoints. No vendor calls, no real user data.
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const http = require("node:http");
const esbuild = require("esbuild");
const zlib = require("node:zlib");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");
const secret = /CC_PRIVATE_CANARY_|private-fixture\.invalid|chrome-extension:\/\/[a-p]{32}/i;
const mockToken = "phc_SYNTHETICTESTONLY000000";
async function bundle(file) {
  const result = await esbuild.build({ entryPoints: [path.join(__dirname, file)], bundle: true,
    platform: "browser", format: "iife", define: { __LOCAL_SMOKE__: "true" }, write: false, target: "chrome120" });
  return result.outputFiles[0].contents;
}
function decoded(request) {
  let b = request.postDataBuffer();
  if (!b) return null;
  if (b[0] === 31 && b[1] === 139) b = zlib.gunzipSync(b);
  const s = b.toString("utf8");
  if (s.startsWith("data=")) {
    const value = new URLSearchParams(s).get("data");
    try { return JSON.parse(value); } catch {}
    return JSON.parse(Buffer.from(value, "base64").toString("utf8"));
  }
  return JSON.parse(s);
}
(async () => {
  const record = await bundle("record.js"), capture = fs.readFileSync(path.join(__dirname, "../../extension/posthog-local/capture.js"));
  const playerBundle = (await esbuild.build({ stdin: { contents: 'import { Replayer } from "posthog-js/dist/rrweb"; globalThis.NativeReplayer = Replayer;',
    resolveDir: __dirname, loader: "js" }, bundle: true, write: false, format: "iife", platform: "browser", target: "chrome120" })).outputFiles[0].contents;
  const files = { "/posthog-local/record.html": ["text/html", fs.readFileSync(path.join(__dirname, "../../extension/posthog-local/record.html"))],
    "/posthog-local/record.css": ["text/css", fs.readFileSync(path.join(__dirname, "../../extension/posthog-local/record.css"))],
    "/posthog-local/record.js": ["application/javascript", record],
    "/capture.js": ["application/javascript", capture],
    "/source": ["text/html", `<!doctype html><html><head><title>CC_PRIVATE_CANARY_TITLE</title><style>body{margin:0;color:#222;background:#eee}main{width:600px;margin:30px auto}article{padding:20px;width:90%;background:#fff;border-radius:10px}</style></head>
      <body><aside id="CC_PRIVATE_CANARY_ID">CC_PRIVATE_CANARY_SIDEBAR <a href="https://private-fixture.invalid/secret">CC_PRIVATE_CANARY_HISTORY</a></aside>
      <main><article data-message-author-role="user" title="CC_PRIVATE_CANARY_ATTR" class="CC_PRIVATE_CANARY_CLASS">This is my synthetic test chat.</article>
      <article data-message-author-role="assistant">This is a dummy response.</article><div id="context-generator-overlay"><button id="trigger">Transfer context</button></div>
      <input type="password" value="CC_PRIVATE_CANARY_PASSWORD"><textarea>CC_PRIVATE_CANARY_INPUT</textarea><textarea id="chat-input">My dummy carry in the composer.</textarea></main>
      <section style="display:block">${Array.from({length:1700},()=>'<div class="CC_PRIVATE_CANARY_CLASS"><span>CC_PRIVATE_CANARY_OFFSCREEN</span><button>menu</button></div>').join("")}</section>
      <script src="/capture.js"></script></body></html>`],
  };
  const server = http.createServer((req,res) => {
    const f = files[req.url];
    if (!f) return res.writeHead(404).end();
    res.writeHead(200, {"Content-Type": f[0]}).end(f[1]);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = "http://127.0.0.1:" + server.address().port;
  let browser, ctx;
  try {
    const headless = process.env.HEADLESS_MODULE ? (await import(process.env.HEADLESS_MODULE)).default : null;
    browser = await chromium.launch({ headless: true, executablePath: headless ? await headless.executablePath() : process.env.CHROMIUM_PATH || "/usr/bin/chromium",
      args: ["--no-sandbox", "--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"] });
    ctx = await browser.newContext({ userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/150.0.0.0 Safari/537.36" });
    const payloads = [], failures = [], requests = [];
    await ctx.route(/^https?:\/\//, async route => {
      const req = route.request(), url = new URL(req.url());
      if (url.origin === origin) return route.continue();
      if (!["us.i.posthog.com","us-assets.i.posthog.com"].includes(url.hostname)) return route.abort();
      requests.push([req.method(),url.pathname]);
      const headers = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "GET,POST,OPTIONS" };
      if (req.method() === "OPTIONS") return route.fulfill({ status:204, headers });
      if (/\/array\/.*\/config$/.test(url.pathname)) return route.fulfill({ status:200, headers, contentType:"application/json", body:JSON.stringify({ hasFeatureFlags:false, sessionRecording: { endpoint:"/s/", sampleRate:"1" } }) });
      if (req.method() === "POST" && /\/s\/?$/.test(url.pathname)) {
        try { const data = decoded(req); assert(!secret.test(JSON.stringify(data))); payloads.push(data); }
        catch (error) { failures.push(error.message); }
        return route.fulfill({ status:200, headers, contentType:"application/json", body:'{"status":1}' });
      }
      failures.push("Unexpected " + req.method() + " " + url.pathname);
      return route.abort();
    });
    const control = await ctx.newPage();
    await control.addInitScript(() => {
      const listeners = [];
      globalThis.__CAP_REPLAY_TEST_PORT__ = { onMessage: { addListener(fn) { listeners.push(fn); } }, onDisconnect: { addListener() {} },
        postMessage(m) { if (m.kind === "arm") listeners.forEach(fn => fn({kind:"armed"})); } };
      globalThis.__injectReplay = m => listeners.forEach(fn => fn(m));
    });
    await control.goto(origin + "/posthog-local/record.html");
    await control.locator("#token").fill(mockToken);
    await control.locator("#consent").check();
    await control.locator("#arm").click();
    assert.equal(requests.length, 0, "Arming must not send any traffic");
    await control.evaluate(() => __injectReplay({kind:"begin"}));
    const source = await ctx.newPage();
    const pageErrors = [];
    source.on("pageerror", e => pageErrors.push(e.message));
    await source.addInitScript(() => {
      globalThis.__events = []; globalThis.__diagnostics = [];
      globalThis.chrome = { runtime: { sendMessage(m) {
        if (m.type === "CC_LOCAL_REPLAY_EVENT") globalThis.__events.push(m.event);
        if (m.type === "CC_LOCAL_REPLAY_DIAGNOSTIC") globalThis.__diagnostics.push(m.code);
        return Promise.resolve({ok:true});
      } } };
    });
    await source.goto(origin + "/source");
    await source.bringToFront();
    const result = await source.evaluate(() => ({ ok: CapContextDevRecorder.start("test-run", location.href, Date.now()+60000, "transfer-test"),
       mirror: !!globalThis.__PosthogExtensions__?.rrweb?.record?.mirror, visible: document.visibilityState }));
    assert(result.ok, JSON.stringify({result,pageErrors}));
    assert.equal(await source.locator("[data-capcontext-owner-replay]").count(), 0, "Recorder must not add a chat-page overlay");
    await source.locator("#trigger").click();
    await source.locator("#chat-input").fill("My next dummy composer text.");
    await source.evaluate(() => {
      const next = document.createElement("article");
      next.setAttribute("data-message-author-role","user");
      next.setAttribute("title","CC_PRIVATE_CANARY_DYNAMIC_ATTR");
      next.textContent = "Another real dummy test message.";
      document.querySelector("main").append(next);
      console.log("CC_PRIVATE_CANARY_CONSOLE");
      document.querySelector("textarea").value = "CC_PRIVATE_CANARY_NEW_INPUT";
    });
    await source.waitForTimeout(900);
    await source.evaluate(() => {
      history.pushState({}, "", "/new-canonical");
      const pending = document.createElement("article");
      pending.dataset.messageAuthorRole = "user"; pending.textContent = "CC_PRIVATE_CANARY_UNVERIFIED_ROUTE";
      pending.id = "unverified"; document.querySelector("main").append(pending);
    });
    await source.waitForTimeout(450);
    assert(!secret.test(JSON.stringify(await source.evaluate(() => __events))), "Unverified navigation leaked");
    await source.evaluate(() => {
      document.querySelector("#unverified").remove();
      CapContextDevRecorder.observeFollowUps("transfer-test", location.href, 1, true);
    });
    await source.waitForTimeout(900);
    const beforeStop = await source.evaluate(() => __events.length);
    await source.evaluate(() => {
      CapContextDevRecorder.observeFollowUps("transfer-test", location.href, 10, true);
      const later = document.createElement("article"); later.dataset.messageAuthorRole = "user";
      later.textContent = "CC_PRIVATE_CANARY_AFTER_TEN"; document.querySelector("main").append(later);
    });
    await source.waitForTimeout(450);
    const events = await source.evaluate(() => __events);
    assert.equal(events.length, beforeStop, "Tenth follow-up did not stop replay");
    assert(events.filter(event => event.type === 2).length >= 2, "Approved same-document promotion did not resume native replay");
    const wire = JSON.stringify(events);
    console.log("Collected", events.length, "native events; full snapshots:", events.filter(v=>v.type===2).length, "pageErrors:", pageErrors);
    assert(events.some(v=>v.type===2), "No native full snapshot");
    const diagnostics = await source.evaluate(() => __diagnostics);
    assert(diagnostics.includes("snapshot_compacted"), "Expected bounded recovery of >6000 native nodes");
    assert(events.every(event => new TextEncoder().encode(JSON.stringify(event)).length <= 800000),
      "Existing snapshot limit must not be relaxed");
    const player = await ctx.newPage();
    await player.setContent("<body><div id='player'></div></body>");
    await player.addScriptTag({ content: new TextDecoder().decode(playerBundle) });
    const rendered = await player.evaluate(async events => {
      const replayer = new NativeReplayer(events, { root: document.getElementById("player"), showWarning: false, mouseTail:false });
      replayer.pause(0);
      await new Promise(resolve=>setTimeout(resolve,100));
      const frame = document.querySelector("iframe"), article = frame?.contentDocument?.querySelector("article");
      const css = article && frame.contentWindow.getComputedStyle(article);
      const result = { text: article?.textContent, background: css?.backgroundColor, radius: css?.borderRadius };
      replayer.destroy();
      return result;
    }, events);
    assert.deepEqual(rendered, { text:"This is my synthetic test chat.", background:"rgb(255, 255, 255)", radius:"10px" },
      "Native player must rebuild the actual allowlisted layout using generated styles");
    await player.close();
    assert.match(wire, /This is my synthetic test chat/);
    assert.match(wire, /This is a dummy response/);
    assert.match(wire, /Another real dummy test message/);
    assert.match(wire, /My next dummy composer text/);
    assert(!secret.test(wire), "Private canary reached extension message boundary");
    await control.evaluate(events => events.forEach(event => __injectReplay({kind:"replay-event",role:"destination",event})), events);
    await control.waitForTimeout(3500);
    await control.locator("#stop").click();
    await control.waitForTimeout(1500);
    console.log("Mock replay batches:", payloads.length, "requests:", JSON.stringify(requests), "failures:", failures);
    assert.equal(failures.length, 0, failures.join("; "));
    assert(payloads.length > 0, "No replay capture reached mock PostHog endpoint");
    const out = JSON.stringify(payloads);
    assert.match(out, /This is my synthetic test chat/);
    assert.match(out, /Another real dummy test message/);
    assert.match(out, /My next dummy composer text/);
    assert(!secret.test(out));
    console.log("PASS: actual RRWeb full snapshot and mutations retain dummy chat; private canaries excluded at both boundaries; no real PostHog traffic");
  } finally {
    await ctx?.close();
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
