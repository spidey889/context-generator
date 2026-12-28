const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { assertNoLocalReplay } = require("../scripts/assert-release-no-replay");
const { rewriteManifest, rewriteWorker } = require("../scripts/posthog-replay-dev/build.cjs");
const root = path.resolve(__dirname, "..");
test("release checkout cannot contain local-only replay overlay", () => {
  assert.doesNotThrow(() => assertNoLocalReplay(root));
});
test("local activation keeps the existing install path and version; generated manifest is not releasable", () => {
  const original = fs.readFileSync(path.join(root,"extension/manifest.json"),"utf8");
  const normal = JSON.parse(original), active = JSON.parse(rewriteManifest(original));
  assert.equal(active.version, normal.version);
  assert.equal(active.key, normal.key);
  assert.deepEqual(active.content_scripts, normal.content_scripts);
  assert.deepEqual(active.action, normal.action);
  assert.equal(active.background.service_worker, "local-replay-dev-worker.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"cc-release-replay-check-"));
  try {
    fs.mkdirSync(path.join(dir,"extension"));
    const manifest = path.join(dir,"extension/manifest.json");
    fs.writeFileSync(manifest, original);
    assert.doesNotThrow(() => assertNoLocalReplay(dir));
    fs.writeFileSync(manifest, JSON.stringify(active));
    assert.throws(() => assertNoLocalReplay(dir), /Local PostHog test overlay/);
    fs.writeFileSync(manifest, original);
    fs.mkdirSync(path.join(dir,"extension/local-replay-dev"));
    assert.throws(() => assertNoLocalReplay(dir), /Local PostHog test overlay/);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
test("activation injects only scoped hooks into generated worker, preserves original", () => {
  const normal = fs.readFileSync(path.join(root,"extension/background.js"),"utf8");
  const active = rewriteWorker(normal);
  assert.match(active, /^importScripts\("local-replay-dev\/worker.js"\)/);
  assert.match(active, /CapLocalReplay\?\.claim\(operation\)/);
  assert.match(active, /CapLocalReplay\?\.adopt\(options\.operation, destinationTab\.id/);
  assert.match(active, /sameDestinationLanding\(destination\.url, observed\)/);
  assert.match(active, /CapLocalReplay\?\.stage\(operation, event\)/);
  assert.doesNotMatch(normal, /CapLocalReplay/);
  assert.throws(() => rewriteWorker("unrelated worker"), /needs review/);
});
