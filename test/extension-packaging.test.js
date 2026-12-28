const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { prepareFirefoxExtension } = require("../scripts/prepare-firefox-extension");

test("Firefox: Chromium loads only its worker; packaging preserves identity and current source files", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cap-context-packaging-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "extension");
  fs.cpSync(path.join(__dirname, "../extension"), source, { recursive: true });
  const original = fs.readFileSync(path.join(source, "manifest.json"), "utf8");
  const chromium = JSON.parse(original);
  assert.equal(chromium.manifest_version, 3);
  assert.deepEqual(chromium.background, { service_worker: "background.js" });
  const workerSource = fs.readFileSync(path.join(source, chromium.background.service_worker), "utf8");
  for (const match of workerSource.matchAll(/importScripts\("([^"\n]+)"\)/g)) {
    assert.ok(fs.existsSync(path.join(source, match[1])), `Worker dependency must be packaged: ${match[1]}`);
  }
  assert.equal(Object.hasOwn(chromium, "browser_specific_settings"), false);

  const output = prepareFirefoxExtension(root);
  fs.writeFileSync(path.join(output, "stale.js"), "old generated file");
  fs.writeFileSync(path.join(source, "chrome.zip"), "old package");
  prepareFirefoxExtension(root);
  assert.equal(fs.existsSync(path.join(output, "stale.js")), false);
  assert.equal(fs.existsSync(path.join(output, "chrome.zip")), false);
  const firefox = JSON.parse(fs.readFileSync(path.join(output, "manifest.json"), "utf8"));
  assert.deepEqual(firefox.background, { scripts: ["transfer-diagnostics.js", "large-transfer.js", "summary-request-limits.js", "user-notices.js", "remote-controls.js", "background.js"] });
  assert.deepEqual(firefox.browser_specific_settings, { gecko: {
    id: "{8f4d7c20-9f3b-4b7e-9c11-2f4cbe2d41a9}",
    strict_min_version: "153.0",
    data_collection_permissions: { required: ["personalCommunications"], optional: ["technicalAndInteraction"] }
  } });
  assert.equal(firefox.incognito, "not_allowed");
  const { background, browser_specific_settings, incognito, ...firefoxShared } = firefox;
  // The unpacked owner self-test is deliberately excluded from Firefox.
  // Assert the exact exception rather than ignoring arbitrary new permissions.
  const { background: worker, options_ui, optional_host_permissions, ...chromiumShared } = chromium;
  assert.deepEqual(options_ui, { page: "posthog-local/record.html", open_in_tab: true });
  assert.deepEqual(optional_host_permissions, [
    "https://us.i.posthog.com/*", "https://eu.i.posthog.com/*",
    "https://us-assets.i.posthog.com/*", "https://eu-assets.i.posthog.com/*"
  ]);
  assert.equal(Object.hasOwn(firefox, "options_ui"), false);
  assert.equal(Object.hasOwn(firefox, "optional_host_permissions"), false);
  assert.equal(fs.existsSync(path.join(output, "posthog-local")), false);
  assert.deepEqual(firefoxShared, chromiumShared, "all production permissions, version and injection wiring stay aligned");
  for (const file of fs.readdirSync(output, { recursive: true })) {
    if (file === "manifest.json" || fs.statSync(path.join(output, file)).isDirectory()) continue;
    assert.deepEqual(fs.readFileSync(path.join(output, file)), fs.readFileSync(path.join(source, file)), file);
  }
  assert.equal(fs.readFileSync(path.join(source, "manifest.json"), "utf8"), original);
});

test("Firefox: packaging loads every Chromium worker helper in order", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cap-context-firefox-helpers-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "extension");
  fs.cpSync(path.join(__dirname, "../extension"), source, { recursive: true });
  const chromium = JSON.parse(fs.readFileSync(path.join(source, "manifest.json"), "utf8"));
  const worker = chromium.background.service_worker;
  const workerSource = fs.readFileSync(path.join(source, worker), "utf8");
  const helpers = [...workerSource.matchAll(/\bimportScripts\(([^)]*)\)/g)].flatMap(([, args]) => {
    // Worker imports are static literals. If the pattern changes, don't
    // silently omit a helper from the Firefox comparison.
    assert.match(args, /^\s*(["'][^"'\r\n]+["'])(?:\s*,\s*["'][^"'\r\n]+["'])*\s*,?\s*$/);
    return [...args.matchAll(/(["'])([^"'\r\n]+)\1/g)].map(match => match[2]);
  });
  assert.ok(helpers.length > 0, "Expected worker startup helpers");
  const output = prepareFirefoxExtension(root);
  const firefox = JSON.parse(fs.readFileSync(path.join(output, "manifest.json"), "utf8"));
  const ownerOnly = "posthog-local/worker.js";
  // Firefox never enables the replay Options entry or contains this helper.
  // Every other static Chromium helper must still be loaded in the same order.
  assert.equal(helpers.filter(file => file === ownerOnly).length, 1);
  assert.ok(workerSource.includes('chrome.runtime.getManifest?.().options_ui?.page === "posthog-local/record.html") importScripts("posthog-local/worker.js")'),
    "owner-only import must be gated on the stripped Options entry");
  assert.equal(fs.existsSync(path.join(output, ownerOnly)), false);
  const productionHelpers = helpers.filter(file => file !== ownerOnly);
  assert.deepEqual(firefox.background.scripts, [...productionHelpers, worker],
    "Firefox must load all production Chromium worker helpers before its background script");
  for (const file of productionHelpers) assert.ok(fs.existsSync(path.join(output, file)), file);
});

test("the shipped Chrome manifest wires capture and the Orb on every supported chat host", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "../extension/manifest.json"), "utf8"));
  const networkCapture = [
    ["network-json-data.js", "network-fetch-main.js"],
    "network-json-capture.js"
  ];
  const captureByHost = {
    "claude.ai": [["claude-fetch-main.js"], "claude-json-capture.js"],
    "chatgpt.com": [["chatgpt-fetch-main.js"], "chatgpt-json-capture.js"],
    "gemini.google.com": networkCapture,
    "grok.com": networkCapture,
    "chat.deepseek.com": networkCapture
  };
  const allowedMatches = new Set(Object.keys(captureByHost).map(host => `https://${host}/*`));
  assert.deepEqual([...manifest.host_permissions].sort(), [
    ...allowedMatches,
    "https://context-generator-five.vercel.app/*"
  ].sort(), "Only the supported chat sites and summary backend may get host permissions");
  const chatScripts = manifest.content_scripts.filter(({ js }) => js.length !== 1 || js[0] !== "analysis-bridge.js");
  for (const { matches, js, exclude_matches, include_globs, exclude_globs } of chatScripts) {
    // Require exact HTTPS hosts. Wildcards and lookalike hosts must not silently
    // expand coverage; filter rules must not narrow it to only some chat URLs.
    for (const match of matches) {
      assert.ok(allowedMatches.has(match), `Unexpected chat content-script match: ${match}`);
    }
    assert.ok(![exclude_matches, include_globs, exclude_globs].some(patterns => patterns?.length),
      `Unexpected URL filters for ${js.join(", ")}`);
  }

  for (const [host, [mainScripts, captureScript]] of Object.entries(captureByHost)) {
    const match = `https://${host}/*`;
    const scripts = chatScripts.filter(entry => entry.matches.includes(match))
      .map(({ js, world = "ISOLATED", run_at }) => ({ js, world, run_at }));
    assert.deepEqual(scripts, [
      { js: ["json-capture-metrics-main.js", ...mainScripts], world: "MAIN", run_at: "document_start" },
      { js: ["transfer-diagnostics.js", "json-capture-metrics.js", captureScript], world: "ISOLATED", run_at: "document_start" },
      { js: ["transfer-diagnostics.js", "remote-controls.js", "platform-content.js"], world: "ISOLATED", run_at: "document_end" }
    ], `${host} must get capture and the Orb in the correct worlds at the correct time`);
  }
});

test("the analysis bridge runs only on the Analysis pages", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, "../extension/manifest.json"), "utf8"));
  const bridges = manifest.content_scripts.filter(({ js }) => js.includes("analysis-bridge.js"));
  assert.equal(bridges.length, 1, "Expected exactly one analysis bridge entry");
  assert.deepEqual([...bridges[0].matches].sort(), [
    "https://spreadz.in/analysis*",
    "https://spidey889.github.io/context-generator/analysis*"
  ].sort(), "The analysis bridge must not run outside the Analysis pages");
});
