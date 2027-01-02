const assert = require("node:assert/strict");
const contract = require("../supabase/functions/_shared/summary-request-checkpoint");
exports.checkSummaryRequest = async function(db,sql) {
  await db.exec(sql);
  const scalar = async (sql,args) => Object.values((await db.query(sql,args)).rows[0])[0];
  const aid="00000334-1111-4000-8000-000000000001", install="00000334-1111-4000-8000-000000000002";
  const ctx={attempt_id:aid,install_id:install,attempted_at:"2026-12-25T00:00:00.000Z",source_platform:"deepseek",destination_platform:"deepseek",
    extension_version:"40.0.4",status:"started",last_stage:"summary_request_started",failure_reason:null,character_count:2500000};
  const start={request_id:"12345334-1111-4000-8000-000000000003",rank:1,stage:"admitted",elapsed_ms:10,
    request_bytes:2500500,input_chars:2500000,provider_dispatched:false};
  const dispatch={...start,rank:2,provider_dispatched:true,stage:"provider_dispatch",elapsed_ms:20};
  const terminal={...dispatch,rank:3,stage:"response",elapsed_ms:50,outcome:"failed",status:502,error_name:"TypeError",error_code:"unexpected_exception"};
  const write=(e,c=ctx)=>db.query("select public.record_summary_request_checkpoint($1::jsonb,$2::jsonb)",[e,c]);
  const read=()=>scalar("select diagnostics from public.transfers where attempt_id=$1",[aid]);
  const client=(status,diag)=>db.query("select public.record_transfer_event($1::uuid,$2::text,$3::timestamptz,'deepseek','deepseek',2500000,$4::text,'summary_request_started',$5::text,'40.0.4',false,null,null,null,null,$6::jsonb)",
    [aid,install,ctx.attempted_at,status,status==="failed"?"summary_failed":null,diag]);
  let n=0;
  for (const role of ["anon","authenticated","service_role"]) {
    assert.equal(await scalar("select has_function_privilege($1,'public.record_summary_request_checkpoint(jsonb,jsonb)','execute')",[role]),role==="service_role"); n++;
  }
  for (const e of [start,dispatch,terminal,{...start,rank:2,outcome:"disconnected"}, {...terminal,outcome:"ok",error_name:null},
    {...start,raw:"PRIVATE"},{...start,rank:2},{...start,elapsed_ms:1.2},{...start,input_chars:3000001},{...start,request_bytes:8000001},
    {...start,stage:"response"},{...start,status:502},{...terminal,error_code:"PRIVATE"},{...terminal,error_name:"PRIVATE"}]) {
    assert.equal(await scalar("select public.is_valid_summary_request_checkpoint($1::jsonb)",[e]),Boolean(contract.validate(e))); n++;
  }
  await db.exec("begin; set local role service_role");
  try {
    await write(dispatch); await write(start); await write(dispatch);
    assert.deepEqual((await read()).summary_server,[dispatch]);n++;
    await db.query("select public.record_multipart_checkpoint($1::jsonb,$2::jsonb)",[{request_id:"12345334-1111-4000-8000-000000000004",phase:"part",part_index:0,part_total:2,rank:1,elapsed_ms:0,openrouter_dispatched:false,primary_dispatched:false,backup_dispatched:false},ctx]);
    const provider={id:"c0de5732-0000-4000-8000-000000000123",request_id:start.request_id,attempt_id:aid,
      occurred_at:ctx.attempted_at,environment:"development",provider:"openrouter",model:"nvidia/nemotron-3.5-super-vl:free",
      failure_reason:"provider_http_error",phase:"http_error",route_index:1,request_attempt:1,input_chars:2500000,
      request_bytes:2500500,max_output_tokens:1000,elapsed_ms:500,budget_ms:90000};
    await db.query("select public.record_provider_failure($1::jsonb,$2::jsonb)",[provider,ctx]);
    await client("started",{version:1});await client("failed",{version:1,summary_ms:42,traffic:{other_chrome:true}});
    await write(terminal); await write(start);
    const diag=await read();assert.deepEqual(diag.summary_server,[terminal]);assert.equal(diag.summary_ms,42);assert.equal(diag.multipart_server.length,1); assert.deepEqual(diag.traffic,{other_chrome:true});assert.deepEqual(diag.provider_failures,[provider]);n+=5;
    assert.equal(await scalar("select count(*)::int from public.transfers where attempt_id=$1 and status='failed' and not summary_verified",[aid]),1); n++;
    for (let i=0;i<17;i++) await write({...start,request_id:"12345334-1111-4000-8000-"+String(i+10).padStart(12,"0")});
    assert.equal((await read()).summary_server.length,16);n++;
  } finally {await db.exec("rollback");}
  await db.exec("begin");try {
    await write(start); await db.exec("savepoint try");
    await assert.rejects(write({...dispatch,request_bytes:10}), e=>e.code==="22023");n++;await db.exec("rollback to try");
    await assert.rejects(client("started",{version:1,summary_server:[terminal]}));n++;
  } finally {await db.exec("rollback");}
  return n;
};
