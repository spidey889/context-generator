const assert = require("node:assert/strict");
const test = require("node:test");
const { EventEmitter } = require("node:events");
const { AsyncLocalStorage } = require("node:async_hooks");
const handler = require("../api/summarize");
const { resetRequestSecurityForTests } = require("../api/request-security");
const { validate } = require("../supabase/functions/_shared/summary-request-checkpoint");

const conversation = "User: Keep this synthetic PRIVATE project context and preserve the latest task.\n".repeat(250);
const sink = "https://synthetic.invalid/telemetry";
const telemetry = text => ({
  attempt_id: "11111111-1111-4111-8111-111111111111",
  install_id: "22222222-2222-4222-8222-222222222222",
  attempted_at: new Date().toISOString(), source_platform: "claude", destination_platform: "chatgpt",
  extension_version: "1.4.45", character_count: text.length, status: "started", last_stage: "summary_request_started", failure_reason: null
});
function configure(t, provider) {
  const posts = [];
  const values = {
    VERCEL_ENV: "development", OPENROUTER_MAIN_API_KEY: "TEST_ONLY_OPENROUTER",
    OPENROUTER_API_KEY: undefined, OPENROUTER_ENABLED: "true", OPENROUTER_DOTS_ENABLED: "true",
    OPENROUTER_QWEN_ENABLED: "false", OPENROUTER_GEMMA_ENABLED: "false", TOKENHARBOR_API_KEY: undefined,
    TOKENHARBOR_BACKUP_API_KEY: undefined, GEMINI_API_KEY: undefined, MISTRAL_API_KEY: undefined,
    SUMMARY_ROUTING_V2: "false", LARGE_SUMMARY_ENABLED: "true",
    SUPABASE_TELEMETRY_FUNCTION_URL: sink, SUPABASE_TELEMETRY_PUBLISHABLE_KEY: "TEST_ONLY_PUBLIC",
    TELEMETRY_RELAY_SECRET: "TEST_ONLY_RELAY_SECRET_0123456789abcdef", TELEMETRY_SIGNING_KEY: "TEST_ONLY_SIGNING_SECRET_0123456789abcdef"
  };
  const previous = Object.entries(values).map(([k]) => [k, process.env[k]]);
  for (const [k, v] of Object.entries(values)) v === undefined ? delete process.env[k] : process.env[k] = v;
  resetRequestSecurityForTests();
  t.after(() => {
    for (const [k,v] of previous) v === undefined ? delete process.env[k] : process.env[k] = v;
    resetRequestSecurityForTests();
  });
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (url === sink) { posts.push(JSON.parse(options.body)); return new Response(null, { status: 204 }); }
    return provider(url, options);
  });
  return { posts, events: () => posts.filter(p => p.kind === "summary_request_checkpoint").map(p => p.event) };
}
function request(text = conversation, consent = true) {
  return { method: "POST", headers: { origin: "chrome-extension://" + "a".repeat(32), "content-type": "application/json" },
    body: JSON.stringify({ conversation: text, ...(consent ? { telemetry: telemetry(text) } : {}) }) };
}
function response() {
  return Object.assign(new EventEmitter(), {
    headers: {}, statusCode: 200, setHeader(k,v) { this.headers[k] = v; },
    status(n) { this.statusCode = n; return this; },
    json(value) { this.payload = value; this.writableEnded = true; },
    end() { this.writableEnded = true; }
  });
}
function validateEvents(events) {
  assert.ok(events.length <= 3);
  for (const event of events) assert.ok(validate(event), JSON.stringify(event));
  assert.equal(new Set(events.map(e => e.request_id)).size, 1);
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE|TEST_ONLY|https?:\/\/|install_id|attempt_id|prompt|stack/);
}

test("an unexpected admitted-handler exception reports a safe JSON error before any provider dispatch", async t => {
  const { events } = configure(t, () => assert.fail("provider must not be dispatched"));
  t.mock.method(require("../backend/traffic"), "observeSummary", () => { throw new TypeError("PRIVATE error with https://secret.invalid"); });
  const req = request(), res = response();
  await handler(req, res);
  assert.equal(res.statusCode, 500);
  assert.deepEqual(res.payload, { code: "summary_failed", error: "Unexpected summarization error" });
  const reports = events();
  validateEvents(reports);
  assert.deepEqual(reports.map(e => [e.rank,e.stage,e.provider_dispatched,e.outcome]), [
    [1,"admitted",false,undefined], [2,"admitted",false,"failed"]]);
  assert.equal(reports.at(-1).error_name,"TypeError");
  assert.equal(reports.at(-1).error_code,"unexpected_exception");
  assert.equal(reports.at(-1).request_bytes, Buffer.byteLength(req.body));
  assert.equal(reports.at(-1).input_chars, conversation.length);
});

test("real large single request records admitted, provider dispatch, and observed logical failure with the same request ID", async t => {
  let dispatches = 0;
  const { posts, events } = configure(t, async () => { dispatches++; return new Response("PRIVATE upstream body", { status: 401 }); });
  const text = "x".repeat(2000001), req = request(text), res = response();
  await handler(req,res);
  assert.equal(dispatches, 1);
  assert.equal(res.statusCode,502);
  const reports = events();
  validateEvents(reports);
  assert.deepEqual(reports.map(e => e.rank),[1,2,3]);
  assert.equal(reports[1].stage,"provider_dispatch");
  assert.equal(reports[2].stage,"generation");
  assert.equal(reports[2].outcome,"failed");
  assert.equal(reports[2].status,502);
  assert.equal(reports[2].error_code,"summary_failed");
  assert.ok(posts.some(p => p.kind === "provider_failure" && p.event.request_id === reports[0].request_id));
});

test("receipt and dispatch are observable before a blocked provider; only actual disconnect supplies a terminal outcome", async t => {
  let dispatched;
  const pending = new Promise(resolve => { dispatched=resolve; });
  const { events } = configure(t, (_,options) => {
    dispatched();
    return new Promise((_,reject) => options.signal.addEventListener("abort",()=>reject(options.signal.reason),{once:true}));
  });
  const req=request(),res=response(),work=handler(req,res);
  await pending;
  assert.deepEqual(events().map(e => e.rank),[1,2]);
  assert.ok(events().every(e => e.outcome === undefined), "absent terminal is not a recorded kill");
  res.destroyed=true; res.emit("close"); await work;
  const reports=events(); validateEvents(reports);
  assert.equal(reports.at(-1).outcome,"disconnected");
  assert.equal(reports.at(-1).status,undefined);
  assert.equal(reports.at(-1).error_code,"client_disconnected");
});

test("observed wire bytes for a validated gzip upload use the binary body, not the inflated size", async t => {
  const { events } = configure(t, () => assert.fail("no provider expected"));
  t.mock.method(require("../backend/traffic"), "observeSummary", () => { throw new RangeError("PRIVATE"); });
  const text = "界".repeat(1500000), req = request(text);
  req.body = require("node:zlib").gzipSync(req.body); req.headers["content-type"]="application/octet-stream";
  const res=response(); await handler(req,res);
  assert.equal(res.statusCode,500);
  const reports=events();validateEvents(reports);
  assert.equal(reports[0].request_bytes,req.body.length);
  assert.equal(reports[0].input_chars,text.length);
});

test("unconsented or unvalidated requests do not write server diagnostics", async t => {
  const { events } = configure(t, async () => new Response(JSON.stringify({ choices:[{message:{content:"Keep the important synthetic project context and continue."},finish_reason:"stop"}] })));
  const optOut=request("small local carry",false), optOutRes=response(); await handler(optOut,optOutRes);
  assert.equal(optOutRes.statusCode,200);
  const invalid=request();invalid.headers.origin="https://untrusted.invalid";
  const invalidRes=response();await handler(invalid,invalidRes);assert.equal(invalidRes.statusCode,403);
  const thrown={method:"POST",get headers(){throw new Error("PRIVATE");}}, thrownRes=response();
  await handler(thrown,thrownRes);
  assert.equal(thrownRes.statusCode,500);
  assert.deepEqual(events(),[]);
});

test("a normal signed response returns before a slow terminal checkpoint finishes under the Vercel lifecycle", async t => {
  const { posts } = configure(t, () => assert.fail("tiny local carry doesn't need a provider"));
  const realFetch=globalThis.fetch;
  let releaseTerminal;
  const gate = new Promise(resolve => { releaseTerminal=resolve; });
  t.after(()=>releaseTerminal());
  t.mock.method(globalThis,"fetch",async (url,options)=>{
    const reply=await realFetch(url,options);
    if (JSON.parse(options.body).event.outcome) await gate;
    return reply;
  });
  const scope=new AsyncLocalStorage(), key=Symbol.for("@vercel/request-context"), previous=globalThis[key], lifetimes=[];
  globalThis[key]={get:()=>scope.getStore()};t.after(()=>previous===undefined?delete globalThis[key]:globalThis[key]=previous);
  const req=request("small local carry"),res=response();
  let settled=false;
  await scope.run({waitUntil(promise){lifetimes.push(promise);promise.then(()=>{settled=true;});}},()=>handler(req,res));
  assert.equal(res.statusCode,200);
  assert.ok(res.payload.summaryProof);
  assert.ok(res.writableEnded);
  assert.equal(lifetimes.length,1);
  assert.equal(settled,false);
  assert.equal(posts.filter(p=>p.kind==="summary_request_checkpoint").at(-1).event.outcome,"ok");
  releaseTerminal();await Promise.all(lifetimes);
  assert.equal(settled,true);
});
