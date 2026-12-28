const fs = require("node:fs");
const path = require("node:path");

const NAME = "CapContext Feedback Test (unpacked)";
const MARKER = ".capcontext-feedback-test-build";
const MARKER_CONTENT = "CapContext generated unpacked feedback test build\n";
const ASSETS = ["feedback-test-worker.js", "feedback-test.html", "feedback-test.js"];

function prepareFeedbackTestExtension(root = path.resolve(__dirname, "..")) {
  root = fs.realpathSync(root);
  const source = path.join(root, "extension");
  if (fs.readdirSync(source).some(name => name.startsWith("transfer-replay-")))
    throw new Error("Disable personal replay before preparing the feedback test.");
  if (fs.realpathSync(source) !== source) throw new Error("extension must be inside this checkout.");
  if (fs.existsSync(path.join(source, "local-preview-auth.js")))
    throw new Error("Restore the production backend before preparing a real first-use test.");
  const background = fs.readFileSync(path.join(source, "background.js"), "utf8");
  if (!background.includes('const SUMMARY_BACKEND_URL = "https://context-generator-five.vercel.app/api/summarize";')
      || !background.includes('const TELEMETRY_ENDPOINT_URL = "https://context-generator-five.vercel.app/api/telemetry";'))
    throw new Error("Restore the production backend before preparing a real first-use test.");
  const manifest = JSON.parse(fs.readFileSync(path.join(source, "manifest.json"), "utf8"));
  if (manifest.manifest_version !== 3 || manifest.background?.service_worker !== "background.js" || manifest.background.type === "module")
    throw new Error("Unexpected release worker entry point.");

  const dist = path.join(root, "dist"), output = path.join(dist, "feedback-test");
  fs.mkdirSync(dist, { recursive: true });
  if (fs.realpathSync(dist) !== dist) throw new Error("dist must be inside this checkout.");
  if (fs.existsSync(output)) {
    const marker = path.join(output, MARKER);
    if (!fs.lstatSync(output).isDirectory() || fs.realpathSync(output) !== output
        || !fs.existsSync(marker) || !fs.lstatSync(marker).isFile()
        || fs.readFileSync(marker, "utf8") !== MARKER_CONTENT)
      throw new Error("Refusing to replace a directory not created by this utility.");
    fs.rmSync(output, { recursive: true, force: true });
  }
  fs.mkdirSync(output);
  fs.writeFileSync(path.join(output, MARKER), MARKER_CONTENT);
  fs.cpSync(source, output, { recursive: true, filter(file) {
    if (fs.lstatSync(file).isSymbolicLink()) throw new Error("Refusing a symbolic link in the extension source.");
    return !file.toLowerCase().endsWith(".zip") && path.basename(file) !== "local-preview-auth.js";
  } });
  // Deliberately use a separate extension ID and storage namespace. Never
  // share a release key; the regular extension and its user remain intact.
  delete manifest.key;
  delete manifest.update_url;
  manifest.name = NAME;
  manifest.description = "Developer-only feedback test build. Do not distribute.";
  manifest.background = { service_worker: "feedback-test-worker.js" };
  manifest.options_ui = { page: "feedback-test.html", open_in_tab: true };
  manifest.incognito = "not_allowed";
  fs.writeFileSync(path.join(output, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  for (const file of ASSETS) fs.copyFileSync(path.join(__dirname, "feedback-test", file), path.join(output, file));
  return output;
}

if (require.main === module) {
  console.log("Load unpacked once in a dedicated Brave test profile: " + prepareFeedbackTestExtension());
  console.log("Disable the ordinary CapContext in that profile. Open the test extension's Options and use Reset feedback test.");
  console.log("This is not a Store/release build.");
}
module.exports = { prepareFeedbackTestExtension };
