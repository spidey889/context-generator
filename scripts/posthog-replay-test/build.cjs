const fs = require("node:fs");
const path = require("node:path");
const esbuild = require("esbuild");

const root = path.resolve(__dirname, "../..");
const output = path.join(root, "dist", "posthog-replay-test");
const marker = ".capcontext-posthog-replay-test";
const markerText = "Generated synthetic replay lab. Not a release build.\n";

async function build() {
  const dist = path.dirname(output);
  fs.mkdirSync(dist, { recursive: true });
  if (fs.realpathSync(dist) !== dist) throw new Error("dist must be inside the checkout.");
  if (fs.existsSync(output)) {
    if (fs.realpathSync(output) !== output || !fs.existsSync(path.join(output, marker)) ||
        fs.readFileSync(path.join(output, marker), "utf8") !== markerText) throw new Error("Refusing to replace an unrelated directory.");
    fs.rmSync(output, { recursive: true });
  }
  fs.mkdirSync(output);
  fs.writeFileSync(path.join(output, marker), markerText);
  const source = path.join(root, "extension");
  if (fs.realpathSync(source) !== source) throw new Error("extension must be inside this checkout.");
  if (fs.existsSync(path.join(source, "local-preview-auth.js"))) throw new Error("Do not copy local credentials into the test build.");
  fs.cpSync(source, output, { recursive: true, filter(file) {
    if (fs.lstatSync(file).isSymbolicLink()) throw new Error("Refusing a symbolic link in the extension source.");
    return !file.toLowerCase().endsWith(".zip") && path.basename(file) !== "local-preview-auth.js";
  } });
  const manifest = JSON.parse(fs.readFileSync(path.join(output, "manifest.json"), "utf8"));
  if (manifest.manifest_version !== 3 || manifest.background?.service_worker !== "background.js")
    throw new Error("Unexpected CapContext release manifest.");
  // The generated build has a separate unpacked identity. All regular
  // CapContext entry points are unchanged; the recorder's only entry point
  // is its own extension-origin Options page.
  delete manifest.key;
  delete manifest.update_url;
  manifest.name = "CapContext LOCAL Replay Lab (do not distribute)";
  manifest.description = "Developer-only CapContext build with an isolated synthetic replay fixture. Do not distribute.";
  manifest.incognito = "not_allowed";
  manifest.options_ui = { page: "fixture.html", open_in_tab: true };
  manifest.host_permissions.push("https://us.i.posthog.com/*", "https://eu.i.posthog.com/*",
    "https://us-assets.i.posthog.com/*", "https://eu-assets.i.posthog.com/*");
  fs.writeFileSync(path.join(output, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  for (const file of ["fixture.html", "fixture.css"]) fs.copyFileSync(path.join(__dirname, file), path.join(output, file));
  await esbuild.build({ entryPoints: [path.join(__dirname, "fixture.js")], outfile: path.join(output, "fixture.js"), bundle: true, define: { __LOCAL_SMOKE__: "false" }, platform: "browser", format: "iife", target: "chrome120", legalComments: "eof" });
  console.log("Unpacked synthetic-only lab: " + output);
}
build().catch(error => { console.error(error); process.exitCode = 1; });
