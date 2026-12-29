const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const CONTENT_SCRIPT = "extension/platform-content.js";
const ROOT = path.resolve(__dirname, "..");

function loadId(source, label) {
  const matches = [...source.matchAll(/^[ \t]*const CONTENT_SCRIPT_LOAD_ID = "([^"\r\n]+)";[ \t]*$/gm)];
  if (matches.length !== 1) throw new Error(`Cannot identify a single CONTENT_SCRIPT_LOAD_ID in the ${label} content script.`);
  return matches[0][1];
}

function checkContentScriptUpgrade(previous, candidate) {
  previous = previous.replace(/\r\n/g, "\n");
  candidate = candidate.replace(/\r\n/g, "\n");
  const oldId = loadId(previous, "previous release");
  const newId = loadId(candidate, "candidate");
  if (previous === candidate) return "Content script unchanged from the previous release.";
  if (oldId === newId) {
    throw new Error(`${CONTENT_SCRIPT} changed but still uses ${oldId}; advance CONTENT_SCRIPT_LOAD_ID before packaging.`);
  }
  return `Content script load ID updated: ${oldId} -> ${newId}.`;
}

function main(args) {
  const source = path.join(ROOT, "extension");
  if (fs.readdirSync(source).some(name => name.startsWith("transfer-replay-")) ||
      fs.readFileSync(path.join(source, "manifest.json"), "utf8").includes("transfer-replay-"))
    throw new Error("Disable personal replay before packaging with npm run disable --prefix scripts/transfer-replay.");
  if (args.length !== 1) {
    throw new Error("Usage: npm run release:check-content-script -- <previous-shipped-commit-or-tag>");
  }
  const options = { cwd: ROOT, encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "pipe"] };
  let previous;
  try {
    const commit = execFileSync("git", ["rev-parse", "--verify", "--end-of-options", `${args[0]}^{commit}`], options).trim();
    previous = execFileSync("git", ["show", `${commit}:${CONTENT_SCRIPT}`], options);
  } catch {
    throw new Error("Cannot read the content script at the previous shipped ref. Check the ref and fetch it locally if needed.");
  }
  console.log(checkContentScriptUpgrade(previous, fs.readFileSync(path.join(ROOT, CONTENT_SCRIPT), "utf8")));
}

if (require.main === module) {
  try { main(process.argv.slice(2)); }
  catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { checkContentScriptUpgrade };
