const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

function fixture(installType = "development") {
  const transferOperations = new Map([["attempt", {
    sourceTabId: 1, createdTabIds: new Set([2]), controller: new AbortController(), expiresAt: Date.now() + 60000
  }]]);
  const reports = [];
  let onConnect;
  const runtime = { id: "fixture", onConnect: { addListener(fn) { onConnect = fn; } } };
  vm.runInNewContext("(" + fs.readFileSync(require.resolve("../scripts/transfer-replay/worker.js"), "utf8") + ")('fixture')", {
    chrome: { runtime, management: { getSelf: async () => ({ installType }) } },
    transferOperations, crypto, TextEncoder, AbortSignal, console,
    fetch: async (url, init) => { reports.push(JSON.parse(init.body)); return { ok: true }; },
    setTimeout() {}
  });
  function connect(id, incognito = false) {
    const port = {
      name: "cap-transfer-test",
      sender: { id: "fixture", frameId: 0, tab: { id, active: true, incognito } },
      onMessage: { addListener(fn) { port.send = fn; } },
      onDisconnect: { addListener(fn) { port.leave = fn; } },
      disconnect() { port.closed = true; },
      postMessage(msg) { port.ready = msg.ready; }
    };
    onConnect(port);
    return port;
  }
  return { connect, reports };
}

const drain = () => new Promise(resolve => setImmediate(resolve));

test("replay refuses packaged installs, incognito and unrelated destinations", async () => {
  const packaged = fixture("normal");
  const port = packaged.connect(1);
  port.send({ role: "picker" });
  port.send({ batch: [{}] });
  await drain();
  assert.equal(port.closed, true);
  assert.equal(packaged.reports.length, 0);
  const { connect } = fixture();
  assert.equal(connect(1, true).closed, true);
  const unrelated = connect(2);
  unrelated.send({ role: "destination", transfer: "attempt" });
  assert.equal(unrelated.closed, true);
});

test("the orb session survives source disconnect and can be claimed once by the created tab", async () => {
  const { connect, reports } = fixture();
  const source = connect(1);
  source.send({ role: "picker" });
  await drain();
  assert.equal(source.ready, true);
  source.send({ select: "attempt" });
  source.send({ batch: [{}] });
  source.leave();
  function destination(id) {
    const port = connect(id);
    port.send({ role: "destination", transfer: "attempt" });
    return port;
  }
  assert.equal(destination(3).closed, true);
  const dest = destination(2);
  await drain();
  assert.equal(dest.ready, true);
  dest.send({ batch: [{}] });
  await drain();
  assert.equal(destination(2).closed, true);
  assert.equal(reports.length, 2);
  const [a, b] = reports.map(r => r.properties);
  assert.equal(a.$session_id, b.$session_id);
  assert.notEqual(a.$window_id, b.$window_id);
});

test("enabling in place changes only script entry points and disabling restores exact bytes", () => {
  const { editManifest, workerName, contentName } = require("../scripts/transfer-replay/setup.cjs");
  const original = fs.readFileSync(require.resolve("../extension/manifest.json"), "utf8");
  const enabled = editManifest(original, true);
  const expected = JSON.parse(original);
  expected.background.service_worker = workerName;
  const scripts = expected.content_scripts.find(entry => entry.js.includes("platform-content.js")).js;
  scripts.splice(scripts.indexOf("platform-content.js"), 0, contentName);
  assert.deepEqual(JSON.parse(enabled), expected);
  assert.throws(() => editManifest(enabled, true));
  assert.equal(editManifest(enabled, false), original);
});
