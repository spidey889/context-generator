const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createReplayController, isDevelopment } = require("../extension/posthog-local/worker");
const { replayArtifact, stripOwnerReplay, assertNoOwnerReplayForChromeRelease } = require("../scripts/strip-owner-replay");
const root = path.resolve(__dirname, "..");
function event() { const fns = []; return { addListener(fn) { fns.push(fn); }, fire(...args) { fns.forEach(fn => fn(...args)); } }; }
const tick = () => new Promise(resolve => setImmediate(resolve));
function setup(type = "development", granted = true) {
  const connect = event(), messages = event(), removed = event(), updated = event(), received = [], injections = [], badges = [], tabs = new Map();
  const api = {
    runtime: { id: "test-extension", getURL: p => "chrome-extension://test-extension/" + p, onConnect: connect, onMessage: messages },
    management: { getSelf: async () => ({ installType: type }) },
    permissions: { contains: async () => granted },
    action: { setBadgeText: async badge => { badges.push(badge); } },
    tabs: { onRemoved: removed, onUpdated: updated, get: async id => tabs.get(id) },
    scripting: { executeScript: async req => { injections.push(req); return req.args?.length===4 ? [{ documentId: "dest-doc", result: true }] : []; } },
  };
  const controller = createReplayController(api, { setInterval: () => 1, clearInterval() {} });
  const port = { name: "capcontext-owner-replay", sender: { id: api.runtime.id, url: api.runtime.getURL("posthog-local/record.html") },
    onDisconnect: event(), onMessage: event(), postMessage: m => received.push(m), disconnect() { this.onDisconnect.fire(); } };
  const source = { id:1, active:true, url:"https://chatgpt.com/c/dummy" };
  const operation = { sourceTabId:1, sourceUrl:source.url, transferId:"test-transfer" };
  const dest = { id:2, active:true, status:"complete", url:"https://chat.deepseek.com/" };
  tabs.set(2, dest);
  const landing = url => url === dest.url;
  const arm = async () => { connect.fire(port); port.onMessage.fire({kind:"arm", region:"us"}); await tick(); };
  const start = async () => { controller.claim(operation, source); controller.adopt(operation,2,landing); await tick(); await controller.sample(); };
  const events = () => received.filter(m => m.kind==="replay-event");
  const nonce = () => injections.find(r=>r.args?.length===4)?.args[0];
  const sender = () => ({ id:api.runtime.id, frameId:0, documentId:"dest-doc", tab:dest, url:dest.url });
  const send = (extra={}, who=sender(), reply=()=>{}) => messages.fire({
    nonce:nonce(), type:"CC_LOCAL_REPLAY_EVENT", event:{type:4,timestamp:Date.now(),data:{href:"safe",width:800,height:600}},...extra
  }, who, reply);
  return { controller, api, port, connect, messages, removed, updated, received, injections, badges, source, operation, dest, landing, arm, start, nonce, events, sender, send };
}
test("normal, policy, sideload, missing permission and unarmed developer installs inject nothing", async () => {
  for (const type of ["normal", "admin", "sideload", "other", "unknown"]) {
    const s = setup(type); await s.arm(); await s.start();
    assert.equal(s.injections.length,0); assert.equal(await isDevelopment(s.api),false);
  }
  for (const s of [setup("development",false), setup()]) {
    if (!await s.api.permissions.contains()) await s.arm();
    await s.start(); assert.equal(s.injections.length,0);
  }
});
test("forged non-options connection, incognito and prior saved destination cannot arm capture", async () => {
  const s=setup();s.port.sender.url="https://chatgpt.com/";
  await s.arm(); await s.start();assert.equal(s.injections.length,0);
  const a=setup();await a.arm();a.source.incognito=true;await a.start();assert.equal(a.injections.length,0);
  const b=setup();await b.arm();b.controller.claim(b.operation,b.source);
  b.dest.url="https://chat.deepseek.com/a/chat/s/unrelated";b.controller.adopt(b.operation,2,url=>url==="https://chat.deepseek.com/");
  await tick();assert.equal(b.injections.filter(r=>r.files).length,0);
});
test("arming one normal transfer records only the fresh foreground destination, never source or second operation", async () => {
  const s=setup();await s.arm();assert.equal(s.injections.length,0);
  s.controller.claim(s.operation,s.source);
  s.controller.adopt({...s.operation,transferId:"other"},99,()=>true);
  s.dest.active=false;s.controller.adopt(s.operation,2,s.landing);await tick();
  assert.equal(s.injections.length,0);
  s.dest.active=true;await s.controller.sample();
  assert.equal(s.injections.filter(r=>r.files).length,1);
  assert(s.injections.every(r=>r.target.tabId===2));
  s.send({}, {...s.sender(), tab:s.source});s.send({nonce:"invalid"});s.send({}, {...s.sender(),documentId:"different"});
  assert.equal(s.events().length,0);s.send();assert.equal(s.events().length,1);
  s.controller.adopt(s.operation,3,()=>true);
  s.send();assert.equal(s.events().length,1);assert(s.injections.every(r=>r.target.tabId===2));
});
test("route transitions accept only same document proof and drop all events before approval", async () => {
  const s=setup();await s.arm();await s.start();s.send();assert.equal(s.events().length,1);
  s.dest.url="https://chat.deepseek.com/a/chat/s/first";
  s.updated.fire(2,{url:s.dest.url});s.send();assert.equal(s.events().length,1);
  s.send({type:"CC_LOCAL_REPLAY_ROUTE",transferId:"test-transfer"}, {...s.sender(),documentId:"other"});s.send();
  assert.equal(s.events().length,1);
  let proof;
  s.send({type:"CC_LOCAL_REPLAY_ROUTE",transferId:"test-transfer"},s.sender(),reply=>proof=reply);
  assert.deepEqual(proof,{ok:true});s.send();assert.equal(s.events().length,2);
  s.dest.url="https://example.com/secret";s.updated.fire(2,{url:s.dest.url});s.send();assert.equal(s.events().length,2);
});
test("closing the Options connection or destination stops and rejects subsequent events", async () => {
  for (const close of [s=>s.port.onDisconnect.fire(),s=>s.removed.fire(2)]) {
    const s=setup();await s.arm();await s.start();s.send();close(s);s.send();assert.equal(s.events().length,1);
  }
});
test("packaged extension has no auto-injected recorder nor new required hosts, releases omit or block this experiment", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root,"extension/manifest.json"),"utf8"));
  assert(manifest.content_scripts.every(s=>s.js.every(f=>!f.includes("posthog"))));
  assert(!manifest.host_permissions.some(p=>p.includes("posthog")));
  assert(!manifest.web_accessible_resources.some(r=>r.resources.some(f=>f.includes("posthog"))));
  assert.equal(manifest.background.service_worker,"background.js");
  assert.throws(()=>assertNoOwnerReplayForChromeRelease(root),/not approved/);
  stripOwnerReplay(manifest);assert.equal(manifest.options_ui,undefined);assert.equal(manifest.optional_host_permissions,undefined);
  assert(replayArtifact("extension/posthog-local"));
  assert(!replayArtifact("extension/background.js"));
  assert(!fs.existsSync(path.join(root,"scripts/posthog-replay-dev")));
  assert(!JSON.parse(fs.readFileSync(path.join(root,"package.json"),"utf8")).scripts["dev:posthog-test"]);
});

test("snapshot diagnostics and stop reasons are fixed-code, local and bound to the authorized document", async () => {
  const s=setup();await s.arm();await s.start();
  const diagnostics = () => s.received.filter(m=>m.kind==="diagnostic");
  s.send({type:"CC_LOCAL_REPLAY_DIAGNOSTIC",code:"snapshot_oversize"}, {...s.sender(),documentId:"different"});
  s.send({type:"CC_LOCAL_REPLAY_DIAGNOSTIC",code:"unexpected arbitrary content"});
  assert.deepEqual(diagnostics(),[]);
  s.send({type:"CC_LOCAL_REPLAY_DIAGNOSTIC",code:"snapshot_oversize",private:"must-not-forward"});
  assert.deepEqual(diagnostics(),[{kind:"diagnostic",code:"snapshot_oversize"}]);
  s.send({type:"CC_LOCAL_REPLAY_STOP",code:"ten_followups"});
  assert(s.received.some(m=>m.kind==="end"&&m.reason==="Ten follow-ups recorded"));
  s.send({type:"CC_LOCAL_REPLAY_DIAGNOSTIC",code:"snapshot_ready"});
  assert.equal(diagnostics().length,1);
});

test("visible browser recording badge is exact-tab scoped and clears on Stop without page UI", async () => {
  const s=setup();await s.arm();assert.deepEqual(s.badges,[]);await s.start();
  assert.deepEqual(s.badges,[{tabId:2,text:"REC"}]);
  s.port.onMessage.fire({kind:"stop"});await tick();
  assert.deepEqual(s.badges,[{tabId:2,text:"REC"},{tabId:2,text:""}]);
  const capture = fs.readFileSync(path.join(root,"scripts/posthog-replay/capture.js"),"utf8");
  assert(!capture.includes('data-capcontext-owner-replay'));
  assert(!capture.includes('document.documentElement.append'));
  assert.match(fs.readFileSync(path.join(root,"extension/posthog-local/record.html"),"utf8"), /id="stop"/);
});
