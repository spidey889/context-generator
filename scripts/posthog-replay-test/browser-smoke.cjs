// Run with a Chromium executable and Playwright available locally. Every
// remote request is intercepted; no real key or cloud project is needed.
const assert = require("node:assert/strict");
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const zlib = require("node:zlib");
const http = require("node:http");
const esbuild = require("esbuild");
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright");

const extension = path.resolve(__dirname, "../../dist/posthog-replay-test");
const manifest = JSON.parse(fs.readFileSync(path.join(extension, "manifest.json"), "utf8"));
assert.equal(manifest.manifest_version, 3);
const normal = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../extension/manifest.json"), "utf8"));
assert.deepEqual(manifest.content_scripts, normal.content_scripts);
assert.deepEqual(manifest.background, normal.background);
assert.deepEqual(manifest.permissions, normal.permissions);
assert.deepEqual(manifest.host_permissions.slice(0, normal.host_permissions.length), normal.host_permissions);
assert(!("update_url" in manifest) && !("key" in manifest));
const canary = /CC_DUMMY_|private-fixture\.invalid|chrome-extension:\/\/|moz-extension:\/\//i;
const mockToken = "phc_SYNTHETICTESTONLY000000";
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "cap-replay-smoke-"));

function decodedBody(request) {
  const body = request.postDataBuffer();
  if (!body) return null;
  let decoded = body;
  if (body[0] === 31 && body[1] === 139) decoded = zlib.gunzipSync(body);
  let s = decoded.toString("utf8");
  if (s.startsWith("data=")) {
    const value = new URLSearchParams(s).get("data");
    try { return JSON.parse(value); } catch {}
    s = Buffer.from(value, "base64").toString("utf8");
  }
  try { return JSON.parse(s); } catch { throw new Error("Mock test received an uninspectable payload format"); }
}

(async () => {
  const fixtureOnly = !!process.env.HEADLESS_MODULE;
  let server, browser, origin, ctx;
  const userAgent = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36";
  const options = {
    executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium",
    headless: true,
    args: ["--no-sandbox", "--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
  };
  if (fixtureOnly) {
    // Optional fallback for headless-shell binaries that cannot load extensions.
    // The loopback-only smoke entry does not exist in the generated test build.
    const headless = (await import(process.env.HEADLESS_MODULE)).default;
    options.executablePath = await headless.executablePath();
    const bundle = await esbuild.build({ entryPoints: [path.join(__dirname, "fixture.js")],
      bundle: true, format: "iife", define: { __LOCAL_SMOKE__: "true" }, write: false, platform: "browser", target: "chrome120" });
    const files = { "/fixture.html": ["text/html", fs.readFileSync(path.join(extension, "fixture.html"))],
      "/fixture.css": ["text/css", fs.readFileSync(path.join(extension, "fixture.css"))],
      "/fixture.js": ["application/javascript", bundle.outputFiles[0].contents] };
    server = http.createServer((request,response) => {
      const file = files[request.url];
      if (!file) return response.writeHead(404).end();
      response.writeHead(200, {"Content-Type": file[0]}).end(file[1]);
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    origin = "http://127.0.0.1:" + server.address().port;
    browser = await chromium.launch(options);
    ctx = await browser.newContext({ userAgent });
  } else {
    ctx = await chromium.launchPersistentContext(profile, {
      ...options, userAgent, channel: "chromium", ignoreDefaultArgs: ["--disable-extensions"],
      args: [...options.args, "--disable-extensions-except=" + extension, "--load-extension=" + extension],
    });
  }
  const replay = [], allRequests = [], blocked = [], issues = [], validationFailures = [];
  try {
    await ctx.route(/^https?:\/\//, async route => {
      const req = route.request(), url = new URL(req.url());
      if (fixtureOnly && url.origin === origin) return route.continue();
      if (!["us.i.posthog.com", "us-assets.i.posthog.com"].includes(url.hostname)) {
        blocked.push(url.hostname);
        return route.abort();
      }
      allRequests.push([req.method(), url.pathname]);
      const headers = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" };
      const json = data => route.fulfill({ status: 200, contentType: "application/json", headers, body: JSON.stringify(data) });
      if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
      if (/\/array\/.*\/config$/.test(url.pathname)) return json({
        sessionRecording: { endpoint: "/s/", sampleRate: "1", minimumDurationMilliseconds: 0,
          // Try turning these on remotely; the client must still block them.
          consoleLogRecordingEnabled: true,
          networkPayloadCapture: { recordHeaders: true, recordBody: true, capturePerformance: true },
        },
        hasFeatureFlags: false, autocapture_opt_out: false, capturePerformance: true,
        supportedCompression: [],
      });
      if (/\/flags\/?$/.test(url.pathname)) return json({ flags: {}, featureFlags: {}, sessionRecording: true });
      if (req.method() === "POST") {
        try {
          const data = decodedBody(req);
          if (data !== null) {
            assert(!canary.test(JSON.stringify(data)), "Sensitive content leaked into a mocked outbound body");
            if (/\/s\/?$/.test(url.pathname)) replay.push(data);
            else validationFailures.push("Unexpected non-replay POST " + url.pathname);
          }
        } catch (error) { validationFailures.push(error.message); }
        return json({ status: 1 });
      }
      validationFailures.push("Unexpected request " + url.pathname);
      return route.abort();
    });
    if (!fixtureOnly) {
      const worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent("serviceworker");
      origin = worker.url().split("/").slice(0, 3).join("/");
    }
    const page = await ctx.newPage();
    page.on("pageerror", error => issues.push(error.message));
    page.on("console", msg => { if (msg.type() === "error" || msg.type() === "warning") issues.push(msg.text().replaceAll(mockToken, "[token]")); });
    await page.goto(origin + "/fixture.html");
    await page.locator("#draft").waitFor();
    assert.equal(await page.locator("#draft").inputValue(), "CC_DUMMY_INPUT_30EF");
    assert.match(await page.locator("#first-message").textContent(), /CC_DUMMY_CHAT_/);
    assert.equal(await page.locator("#first-message").getAttribute("data-message-id"), "CC_DUMMY_ID_7F21");
    assert.equal(await page.locator("#first-message span").getAttribute("data-example-url"), "https://private-fixture.invalid/CC_DUMMY_URL_4A99");
    await page.waitForTimeout(350);
    assert.equal(allRequests.length, 0, "No requests before explicitly starting");
    await page.locator("#project-token").fill(mockToken);
    await page.locator("#start").click();
    await page.locator("#setup").waitFor({ state: "detached" });
    await page.waitForFunction(() => document.querySelector("#recording-status").textContent === "Recording this dummy page", null, { timeout: 15000 });
    await page.locator("#transfer").click();
    await page.waitForTimeout(800);
    await page.locator("#send").click();
    // Log a dummy secret and run a fake private network request. These must
    // not be included in the replay, even if project config enables capture.
    await page.evaluate(() => console.log("CC_DUMMY_CONSOLE_4EC1"));
    await page.waitForTimeout(6100);
    await page.locator("#stop").click();
    assert(await page.locator("#stop").isDisabled());
    await page.evaluate(() => { document.querySelector("#transfer-status").textContent = "SYNTHETIC AFTER STOP"; });
    await page.waitForTimeout(4500);
    console.log("Mock routes:", JSON.stringify(allRequests));
    console.log("Replay batches:", replay.length, "validation:", JSON.stringify(validationFailures), "issues:", JSON.stringify(issues));
    assert.equal(validationFailures.length, 0, validationFailures.join("; "));
    assert(replay.length > 0, "No inspectable replay payload reached the mocked endpoint");
    const rendered = JSON.stringify(replay);
    assert(!canary.test(rendered));
    assert.match(rendered, /Transfer context/);
    assert.match(rendered, /Can you summarize this example conversation/);
    assert.match(rendered, /This is a second synthetic answer/);
    assert(!rendered.includes("SYNTHETIC AFTER STOP"));
    assert.match(rendered, /Transferred \(simulation\)/);
    assert.match(rendered, /synthetic-replay\.invalid/);
    assert(!rendered.includes(mockToken + "_"));
    console.log("PASS: explicit start/stop, fake full-page replay, blocked chat/input/attrs/URLs, no unrelated analytics");
  } finally {
    await ctx.close();
    if (browser) await browser.close();
    if (server) await new Promise(resolve => server.close(resolve));
    fs.rmSync(profile, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
