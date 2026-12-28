const fs = require("node:fs");
const path = require("node:path");
function stripOwnerReplay(manifest) {
  if (manifest.options_ui?.page === "posthog-local/record.html") delete manifest.options_ui;
  if (Array.isArray(manifest.optional_host_permissions)) {
    manifest.optional_host_permissions = manifest.optional_host_permissions.filter(url => !/^https:\/\/(?:us|eu)(?:-assets)?\.i\.posthog\.com\/\*$/.test(url));
    if (!manifest.optional_host_permissions.length) delete manifest.optional_host_permissions;
  }
}
function replayArtifact(file) {
  return ["posthog-local", "local-replay-dev", "local-replay-dev-worker.js"].includes(path.basename(file));
}
function assertNoOwnerReplayForChromeRelease(root) {
  const extension = path.join(root, "extension");
  if (fs.existsSync(path.join(extension, "posthog-local")) || fs.existsSync(path.join(extension, "local-replay-dev")) ||
      fs.existsSync(path.join(extension, "local-replay-dev-worker.js")))
    throw new Error("Developer replay experiment is not approved for a Chrome Store release. Remove it before packaging.");
}
module.exports = { stripOwnerReplay, replayArtifact, assertNoOwnerReplayForChromeRelease };
