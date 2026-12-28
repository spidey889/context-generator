const fs = require("node:fs");
const path = require("node:path");

function assertNoLocalReplay(root = path.resolve(__dirname, "..")) {
  const extension = path.join(root, "extension");
  const actual = fs.readFileSync(path.join(extension, "manifest.json"), "utf8");
  if (/local-replay-dev|posthog\.com|LOCAL replay/i.test(actual) ||
      fs.existsSync(path.join(extension, "local-replay-dev")) ||
      fs.existsSync(path.join(extension, "local-replay-dev-worker.js"))) {
    throw new Error("Local PostHog test overlay detected. Run npm run dev:posthog-test:off and reload before packaging or committing the release.");
  }
}
if (require.main === module) { try { assertNoLocalReplay(); } catch (error) { console.error(error.message); process.exitCode = 1; } }
module.exports = { assertNoLocalReplay };
