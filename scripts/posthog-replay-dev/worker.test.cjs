const test = require("node:test");
const assert = require("node:assert/strict");
const { createReplayController } = require("./worker");
function event() { const callbacks = []; return { addListener(f) { callbacks.push(f); }, fire(...args) { callbacks.forEach(f => f(...args)); } }; }
function setup() {
  const start = event(), connect = event(), msg = event(), received = [], injections = [], tabs = new Map();
  const api = {
    runtime: { id:"extension", getURL: p => "chrome-extension://extension/"+p, onConnect:connect, onMessage:msg },
    contextMenus: { create(){}, remove(){return Promise.resolve()}, onClicked:start },
    tabs: { get: async id => { if (!tabs.has(id)) throw Error("missing"); return tabs.get(id); } },
    scripting: { executeScript: async request => {
      injections.push(request);
      if (request.func && request.args?.length===4) return [{documentId:"doc-"+request.target.tabId,result:true}];
      return [];
    } },
  };
  const controller = createReplayController(api, { setInterval:()=>1, clearInterval(){} });
  const port = { name:"capcontext-local-replay-dev", sender:{id:"extension",url:api.runtime.getURL("local-replay-dev/record.html")},
    onMessage:event(), onDisconnect:event(), postMessage:m=>received.push(m) };
  return {start,connect,msg,received,injections,tabs,controller,port};
}
test("nothing records until options arm and actual selected tab context-menu click", async () => {
  const s=setup();const tab={id:1,windowId:3,active:true,url:"https://chatgpt.com/c/dummy"};
  s.tabs.set(1,tab);
  s.start.fire({menuItemId:"cc-dev-replay-start"},tab);
  await s.controller.sample();
  assert.equal(s.injections.length,0);
  s.connect.fire(s.port);s.port.onMessage.fire({kind:"arm",includeDestination:true});
  assert.equal(s.injections.length,0);
  s.start.fire({menuItemId:"cc-dev-replay-start"},tab);
  await new Promise(resolve=>setImmediate(resolve));
  assert(s.injections.every(r=>r.target.tabId===1));
  assert(s.received.some(m=>m.kind==="begin"));
  const req=s.injections.find(r=>r.args?.length===4), nonce=req.args[0];
  const frame={type:4,timestamp:Date.now(),data:{href:"redacted",width:800,height:600}};
  const sender={id:"extension",frameId:0,documentId:"doc-1",tab,url:tab.url};
  s.msg.fire({type:"CC_LOCAL_REPLAY_EVENT",nonce,event:frame},{...sender,tab:{...tab,id:999}});
  s.msg.fire({type:"CC_LOCAL_REPLAY_EVENT",nonce:"wrong",event:frame},sender);
  assert.equal(s.received.filter(m=>m.kind==="replay-event").length,0);
  s.msg.fire({type:"CC_LOCAL_REPLAY_EVENT",nonce,event:frame},sender);
  assert.equal(s.received.filter(m=>m.kind==="replay-event").length,1);
  // Only the exact real transfer operation can attach a newly opened target.
  const operation={sourceTabId:1,sourceUrl:tab.url,transferId:"actual"};
  s.controller.claim(operation);
  s.controller.adopt({...operation,transferId:"different"},999,()=>true);
  s.tabs.set(2,{id:2,windowId:3,active:false,url:"https://chat.deepseek.com/"});
  s.controller.adopt(operation,2,url=>url==="https://chat.deepseek.com/");
  await s.controller.sample();
  assert(s.injections.some(r=>r.target.tabId===2));
  assert(!s.injections.some(r=>r.target.tabId===999));
  const dest=s.tabs.get(2);
  s.msg.fire({type:"CC_LOCAL_REPLAY_EVENT",nonce,event:frame},{...sender,tab:dest,documentId:"doc-2",url:dest.url});
  assert(s.received.some(m=>m.kind==="replay-event"&&m.role==="destination"));
  s.port.onMessage.fire({kind:"stop"});
  const before=s.received.filter(m=>m.kind==="replay-event").length;
  s.msg.fire({type:"CC_LOCAL_REPLAY_EVENT",nonce,event:frame},sender);
  assert.equal(s.received.filter(m=>m.kind==="replay-event").length,before);
});
test("destination is not observed unless explicitly included", async ()=>{
  const s=setup(),tab={id:3,windowId:4,active:true,url:"https://claude.ai/chat/dummy"};
  s.tabs.set(3,tab);s.connect.fire(s.port);s.port.onMessage.fire({kind:"arm",includeDestination:false});
  s.start.fire({menuItemId:"cc-dev-replay-start"},tab);
  await new Promise(r=>setImmediate(r));
  const operation={sourceTabId:3,sourceUrl:tab.url,transferId:"actual"};
  s.controller.claim(operation);
  s.controller.adopt(operation,4,()=>true);
  s.tabs.set(4,{id:4,windowId:4,active:true,url:"https://chatgpt.com/"});
  await s.controller.sample();
  assert(!s.injections.some(r=>r.target.tabId===4));
  s.controller.stop();
});
