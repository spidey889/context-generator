const assert = require("node:assert/strict");
const test = require("node:test");
const contract = require("../supabase/functions/_shared/summary-request-checkpoint");
test("summary request checkpoints are private, bounded and validated",async () => {
  const {createTelemetryHandler}=await import("../supabase/functions/transfer-telemetry/handler.mjs");
  const secret="s".repeat(32),calls=[];
  const handler=createTelemetryHandler({getEnv:name=>({TELEMETRY_RELAY_SECRET:secret,SUPABASE_URL:"https://db.invalid",SUPABASE_SERVICE_ROLE_KEY:"TEST_ONLY"})[name],createClient:()=>({rpc:async(name,args)=>{calls.push({name,args});return {error:null};}})});
  const context={attempt_id:"11111111-2222-4333-8444-555555555555",install_id:"11111111-2222-4333-8444-666666666666",attempted_at:"2026-12-25T00:00:00.000Z",source_platform:"deepseek",destination_platform:"deepseek",status:"started",
    extension_version:"40.0.4",failure_reason:null,last_stage:"summary_request_started",character_count:2500000};
  const start={request_id:"11111111-2222-4333-8444-777777777777",rank:1,stage:"admitted",elapsed_ms:1,request_bytes:2500500,input_chars:2500000,provider_dispatched:false};
  const dispatch={...start,rank:2,stage:"provider_dispatch",provider_dispatched:true};
  const end={...dispatch,rank:3,stage:"response",outcome:"failed",status:502,error_code:"unexpected_exception",error_name:"TypeError"};
  const send=(body,relay=secret)=>handler(new Request("https://edge.invalid",{method:"POST",headers:{"content-type":"application/json","x-cap-context-relay":relay},body:JSON.stringify(body)}));
  const envelope=(event,ctx=context)=>({kind:"summary_request_checkpoint",event,context:ctx});
  for (const event of [start,dispatch,end]) {
    assert.deepEqual(contract.validate(event),event);
    assert.equal((await send(envelope(event))).status,204);
    assert.equal(calls.pop().name,"record_summary_request_checkpoint");
  }
  for (const invalid of [{...start,raw:"PRIVATE"},{...start,rank:3},{...start,request_bytes:8000001},{...end,error_name:"PRIVATE"},{...end,outcome:"ok"}]) {
    assert.equal(contract.validate(invalid),null);
    assert.equal((await send(envelope(invalid))).status,400);
  }
  assert.equal((await send(envelope(start),"wrong")).status,401);
  assert.equal((await send({kind:"summary_request_checkpoint",event:start})).status,400);
  assert.equal((await send({...context,diagnostics:{version:1,summary_server:[start]}})).status,400);
  assert.equal((await send(envelope(start,{...context,status:"failed",failure_reason:"summary_failed"}))).status,400);
  assert.equal(calls.length,0);
});
