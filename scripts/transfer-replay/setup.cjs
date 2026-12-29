const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

function project() {
  const data = JSON.parse(execFileSync("hog", ["--no-telemetry", "--raw", "api", "call", "project-get"], {
    encoding: "utf8", windowsHide: true
  }));
  if (!/^phc_[\w-]{15,}$/.test(data.api_token) || data.api_host !== "https://us.i.posthog.com" ||
      !data.session_recording_opt_in || data.id !== 350534) throw Error("Expected the configured US replay project 350534.");
  return data.api_token;
}

const workerName = "transfer-replay-worker.js";
const contentName = "transfer-replay-content.js";
const marker = "// Cap Context generated personal replay asset\n";

// Only change the two entry points. Preserve identity, host access, formatting
// and unrelated manifest edits when the owner turns the experiment off.
function editManifest(source, enable) {
  const from = ['"background.js"', '"platform-content.js"'];
  const to = [JSON.stringify(workerName), JSON.stringify(contentName) + ', "platform-content.js"'];
  const manifest = JSON.parse(source);
  const entry = manifest.content_scripts.find(e => e.js.includes("platform-content.js"));
  if (!entry || manifest.background.service_worker !== (enable ? "background.js" : workerName) ||
      entry.js.includes(contentName) === enable) throw Error("Unexpected manifest or replay already in requested state.");
  for (let i = 0; i < from.length; ++i) {
    const match = enable ? from[i] : to[i];
    if (source.split(match).length !== 2) throw Error("Unexpected extension entry point " + match);
    source = source.replace(match, enable ? to[i] : from[i]);
  }
  return source;
}

function replaceManifest(file, next) {
  const temp = file + ".replay-tmp";
  fs.writeFileSync(temp, next, { flag: "wx" });
  try { fs.renameSync(temp, file); }
  catch (error) { fs.unlinkSync(temp); throw error; }
}

function enable(dir, token) {
  const file = path.join(dir, "manifest.json");
  const next = editManifest(fs.readFileSync(file, "utf8"), true);
  const bundle = path.join(path.dirname(require.resolve("@rrweb/record")), "record.umd.min.cjs");
  const content = fs.readFileSync(bundle, "utf8") + "\n;" + fs.readFileSync(path.join(__dirname, "capture.js"), "utf8");
  const worker = 'importScripts("background.js");\n;(' + fs.readFileSync(path.join(__dirname, "worker.js"), "utf8") +
    ")(" + JSON.stringify(token) + ");\n";
  const created = [];
  try {
    for (const [name, data] of [[workerName, worker], [contentName, content]]) {
      const asset = path.join(dir, name);
      fs.writeFileSync(asset, marker + data, { flag: "wx" });
      created.push(asset);
    }
    replaceManifest(file, next);
  } catch (error) {
    for (const asset of created) fs.unlinkSync(asset);
    throw error;
  }
}

function disable(dir) {
  const file = path.join(dir, "manifest.json");
  const next = editManifest(fs.readFileSync(file, "utf8"), false);
  const assets = [workerName, contentName].map(name => path.join(dir, name)).filter(asset => fs.existsSync(asset));
  for (const asset of assets) {
    if (!fs.lstatSync(asset).isFile() || !fs.readFileSync(asset, "utf8").startsWith(marker))
      throw Error("Refusing to remove an unfamiliar file at " + asset);
  }
  replaceManifest(file, next);
  for (const asset of assets) fs.unlinkSync(asset);
}

if (require.main === module) {
  const dir = path.resolve(__dirname, "../../extension");
  if (fs.realpathSync(dir) !== dir) throw Error("Expected the existing extension directory.");
  if (process.argv[2] === "enable") {
    console.log("Personal replay sends pasted context to US PostHog project 350534. Do not distribute.");
    enable(dir, project());
  } else if (process.argv[2] === "disable") disable(dir);
  else throw Error("Specify enable or disable.");
  console.log("Reload the existing Cap Context extension in Brave.");
}
module.exports = { enable, disable, project, workerName, contentName, editManifest };
