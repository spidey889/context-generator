const fs = require("node:fs");
const path = require("node:path");
const { assertNoLocalReplay } = require("../assert-release-no-replay");
const ROOT = path.resolve(__dirname, "../..");
const DIR = "local-replay-dev", WORKER = "local-replay-dev-worker.js";
const MARKER = ".capcontext-local-replay";
const marker = "In-place developer-only CapContext local replay overlay.\n";
const manifestName = "manifest.json";
function rewriteWorker(normal) {
  const replace = (source, anchor, addition) => {
    if (source.split(anchor).length !== 2) throw new Error("CapContext changed; dev replay hook needs review: " + anchor.slice(0, 60));
    return source.replace(anchor, anchor + addition);
  };
  let result = replace(normal, "    transferOperations.set(transferId, operation);",
    "\n    try { globalThis.CapLocalReplay?.claim(operation); } catch {}");
  result = replace(result, "    options.operation?.createdTabIds.add(destinationTab.id);",
    "\n    try { globalThis.CapLocalReplay?.adopt(options.operation, destinationTab.id, observed => sameDestinationLanding(destination.url, observed)); } catch {}");
  result = replace(result,
    "function recordDestinationObservation(operation, event, changes = {}, { destination = null, tabId = null, error = null, site = event } = {}) {",
    "\n  try { globalThis.CapLocalReplay?.stage(operation, event); } catch {}");
  result = replace(result, "    operation.verifiedPaste = { tabId: destinationTabId, destination: destinationId };",
    "\n    try { globalThis.CapLocalReplay?.stage(operation, \"paste_ack\"); } catch {}");
  result = replace(result, '  markBackgroundTrace(trace, "paste message start", { tabId, destination: destinationId });',
    "\n  try { globalThis.CapLocalReplay?.stage(trace?.operation, \"paste_dispatch\"); } catch {}");
  return 'importScripts("local-replay-dev/worker.js");\n' + result;
}
function rewriteManifest(raw) {
  const manifest = JSON.parse(raw);
  if (manifest.manifest_version !== 3 || manifest.background?.service_worker !== "background.js" ||
      manifest.background.type === "module") throw new Error("Unexpected release manifest; local replay hooks need review.");
  // Same path/key/version: preserve the user's unpacked installation identity.
  manifest.name += " (LOCAL replay only)";
  manifest.description = "Developer-only replay test of your own selected dummy chat. Never distribute.";
  manifest.incognito = "not_allowed";
  manifest.background = { ...manifest.background, service_worker: WORKER };
  manifest.permissions = [...new Set([...manifest.permissions, "contextMenus"])];
  manifest.host_permissions = [...new Set([...manifest.host_permissions,
    "https://us.i.posthog.com/*", "https://eu.i.posthog.com/*", "https://us-assets.i.posthog.com/*", "https://eu-assets.i.posthog.com/*"])];
  manifest.options_ui = { page: DIR + "/record.html", open_in_tab: true };
  return JSON.stringify(manifest, null, 2) + "\n";
}
function restore(root = ROOT) {
  const extension = path.join(root, "extension"), dir = path.join(extension, DIR);
  if (!fs.existsSync(dir)) { assertNoLocalReplay(root); return false; }
  if (fs.realpathSync(dir) !== dir || fs.readFileSync(path.join(dir, MARKER), "utf8") !== marker) throw new Error("Not a recognised local replay overlay.");
  const manifest = path.join(extension, manifestName), normal = fs.readFileSync(path.join(dir, "manifest-before.json"), "utf8");
  if (fs.readFileSync(manifest, "utf8") !== fs.readFileSync(path.join(dir, "manifest-active.json"), "utf8"))
    throw new Error("Manifest changed while replay was active; refusing to overwrite your changes.");
  fs.writeFileSync(manifest, normal);
  fs.rmSync(path.join(extension, WORKER), { force: true });
  fs.rmSync(dir, { recursive: true });
  assertNoLocalReplay(root);
  return true;
}
async function activate(root = ROOT) {
  assertNoLocalReplay(root);
  const extension = path.join(root, "extension"), dir = path.join(extension, DIR);
  if (fs.realpathSync(extension) !== extension || fs.existsSync(path.join(extension, "local-preview-auth.js")))
    throw new Error("Unexpected extension path or local preview credentials.");
  const manifest = path.join(extension, manifestName);
  const normal = fs.readFileSync(manifest, "utf8"), active = rewriteManifest(normal);
  const generated = rewriteWorker(fs.readFileSync(path.join(extension, "background.js"), "utf8"));
  const esbuild = require("esbuild");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, MARKER), marker);
  fs.writeFileSync(path.join(dir, "manifest-before.json"), normal);
  fs.writeFileSync(path.join(dir, "manifest-active.json"), active);
  try {
    for (const file of ["record.html", "record.css", "worker.js"]) fs.copyFileSync(path.join(__dirname, file), path.join(dir, file));
    for (const file of ["record.js", "capture.js"]) await esbuild.build({
      entryPoints: [path.join(__dirname, file)], outfile: path.join(dir, file), bundle: true,
      define: { __LOCAL_SMOKE__: "false" }, platform: "browser", format: "iife", target: "chrome120", legalComments: "eof",
    });
    fs.writeFileSync(path.join(extension, WORKER), generated);
    fs.writeFileSync(manifest, active);
  } catch (error) {
    fs.writeFileSync(manifest, normal);
    fs.rmSync(path.join(extension, WORKER), { force: true });
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}
if (require.main === module) {
  if (process.argv.includes("--off")) {
    try { console.log(restore() ? "Local replay removed. Reload the same CapContext." : "Local replay already off."); } catch (error) { console.error(error.message); process.exitCode = 1; }
  } else activate().then(() => console.log("Local replay enabled in existing extension folder. Reload CapContext (do not remove it), then open Extension options. Never distribute this overlay."),
    error => { console.error(error.message); process.exitCode = 1; });
}
module.exports = { rewriteWorker, rewriteManifest, activate, restore };
