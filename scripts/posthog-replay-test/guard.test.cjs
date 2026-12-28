const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const { SAFE_URL, onlySafeReplay } = require("./guard.cjs");
function replay(snapshots) {
  return {
    event: "$snapshot", uuid: "test-event", timestamp: "2026-01-01T00:00:00Z",
    unrelatedTopLevel: "CC_DUMMY_USER_EMAIL",
    properties: {
      $snapshot_data: snapshots, $session_id: "ephemeral-test-session",
      $window_id: "ephemeral-test-window", distinct_id: "ephemeral-test-id",
      $current_url: "https://private-fixture.invalid/CC_DUMMY_URL",
      $snapshot_host: "private-fixture.invalid", $lib: "web", $lib_version: "test",
      unrelatedProperty: "CC_DUMMY_PROFILE_DATA", token: "public-test-project-token",
    },
  };
}
test("replays keep only isolated synthetic DOM events and omit unrelated payload channels", () => {
  const out = onlySafeReplay(replay([
    { type: 4, data: { href: "chrome-extension://" + "a".repeat(32) + "/fixture.html?CC_DUMMY_URL=1", width: 800, height: 600 } },
    { type: 2, data: { node: { textContent: "Transfer context", attributes: { href: "chrome-extension://" + "a".repeat(32) + "/fixture.css" } } } },
    { type: 3, data: { source: 5, text: "CC_DUMMY_INPUT" } },
    { type: 6, data: { plugin: "rrweb/network", payload: "CC_DUMMY_NET" } },
    { type: 5, data: { tag: "custom", payload: "CC_DUMMY_ID" } },
  ]));
  assert(out);
  assert.equal(out.properties.$snapshot_data.length, 2);
  assert.equal(out.properties.$snapshot_data[0].data.href, SAFE_URL);
  assert.match(JSON.stringify(out), /Transfer context/);
  assert.doesNotMatch(JSON.stringify(out), /CC_DUMMY_|chrome-extension:|private-fixture\.invalid/);
});
test("fails closed if recorder masking lapses or snapshot format changes", () => {
  for (const event of [
    { type: 2, data: { textContent: "CC_DUMMY_CHAT_9C41" } },
    { type: 3, data: { source: 0, attributes: [{ attributes: { title: "CC_DUMMY_TITLE_8D23" } }] } },
    { type: 3, data: { source: 0, adds: [{ node: { attributes: { href: "https://private-fixture.invalid/CC_DUMMY_URL_4A99" } } }] } },
    { type: 2, data: {}, cv: 1 },
    { type: 2, data: { textContent: "phc_private-test-project-token" } },
    "compressed-or-unknown",
  ]) assert.equal(onlySafeReplay(replay([event])), null);
  assert.equal(onlySafeReplay({ event: "$autocapture", properties: {} }), null);
});
test("generated manifest preserves real CapContext code and never injects the replay recorder into AI pages", () => {
  const root = path.resolve(__dirname, "../..");
  const original = path.join(root, "extension"), generated = path.join(root, "dist/posthog-replay-test");
  const normal = JSON.parse(fs.readFileSync(path.join(original, "manifest.json")));
  const lab = JSON.parse(fs.readFileSync(path.join(generated, "manifest.json")));
  assert.deepEqual(lab.content_scripts, normal.content_scripts);
  assert.deepEqual(lab.background, normal.background);
  assert.deepEqual(lab.action, normal.action);
  assert.deepEqual(lab.permissions, normal.permissions);
  assert.deepEqual(lab.host_permissions.slice(0, normal.host_permissions.length), normal.host_permissions);
  assert.deepEqual(lab.options_ui, { page: "fixture.html", open_in_tab: true });
  assert(!lab.key && !lab.update_url);
  assert.equal(lab.incognito, "not_allowed");
  assert.match(lab.name, /LOCAL Replay Lab/);
  for (const entry of fs.readdirSync(original, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || entry.name.endsWith(".zip") || entry.name === "manifest.json") continue;
    const relative = path.relative(original, path.join(entry.parentPath || entry.path, entry.name));
    assert.deepEqual(fs.readFileSync(path.join(generated, relative)), fs.readFileSync(path.join(original, relative)), relative);
  }
  const html = fs.readFileSync(path.join(generated, "fixture.html"), "utf8");
  assert.match(html, /<script src="fixture\.js" defer>/);
  assert.doesNotMatch(html, /<script[^>]*src="https?:/);
  const build = fs.readFileSync(path.join(generated, "fixture.js"), "utf8");
  assert.match(build, /posthog-js/);
});
