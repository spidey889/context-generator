const assert = require("node:assert/strict");
const contract = require("../supabase/functions/_shared/multipart-checkpoint");
const { summaryResponseFailureSchema } = require("../extension/transfer-diagnostics");

exports.checkMultipartServer = async function (db, sql) {
  await db.exec(sql);
  const scalar = async (sql,args) => Object.values((await db.query(sql,args)).rows[0])[0];
  const aid="00000333-1111-4000-8000-000000000001", install="00000333-1111-4000-8000-000000000002";
  const ctx={attempt_id:aid,install_id:install,attempted_at:"2026-12-25T00:00:00.000Z", source_platform:"deepseek",destination_platform:"deepseek",
    extension_version:"40.0.4",status:"started",last_stage:"summary_request_started",failure_reason:null,character_count:3495099};
  const start={request_id:"12345333-1111-4000-8000-000000000003",phase:"part",part_index:0,part_total:7,rank:1,
    elapsed_ms:0,openrouter_dispatched:false,primary_dispatched:false,backup_dispatched:false,client_try:1};
  const dispatch={...start,rank:2,elapsed_ms:5,primary_dispatched:true};
  const end={...dispatch,rank:3,elapsed_ms:39,outcome:"disconnected"};
  const write=(e,c=ctx)=>db.query("select public.record_multipart_checkpoint($1::jsonb,$2::jsonb)",[e,c]);
  const read=()=>scalar("select diagnostics from public.transfers where attempt_id=$1",[aid]);
  const client=(status,diag)=>db.query("select public.record_transfer_event($1::uuid,$2::text,$3::timestamptz,'deepseek','deepseek',3495099,$4::text,'summary_request_started',$5::text,'40.0.4',false,null,null,null,null,$6::jsonb)",
    [aid,install,ctx.attempted_at,status,status==="failed"?"summary_failed":null,diag]);
  const bad=async op => assert.rejects(op,e=>e.code==="22023");
  let n=0;
  for(const role of ["anon","authenticated"]) {
    assert.equal(await scalar("select has_function_privilege($1,'public.record_multipart_checkpoint(jsonb,jsonb)','execute')",[role]),false); n++;
  }
  for(const extra of [{text:"PRIVATE"}, {rank:2}, {phase:null}, {request_id:"not-a-uuid"},{client_try:3},{part_total:0},{part_index:7},{elapsed_ms:1.3},{outcome:"PRIVATE"},{status:200},{backup_dispatched:"true"}]) {
    const x={...start,...extra};assert.equal(contract.validate(x),null);
    assert.equal(await scalar("select public.is_valid_multipart_checkpoint($1::jsonb)",[x]),false);n+=2;
  }
  const def=await scalar("select pg_get_functiondef('public.is_valid_client_transfer_diagnostics(jsonb,integer)'::regprocedure)");
  assert.deepEqual(JSON.parse(def.match(/summary_response_rules constant jsonb := '([^']+)'::jsonb/)[1]),summaryResponseFailureSchema);n++;
  await db.exec("begin; set local role service_role");
  try {
    // A server observation can arrive before the extension's queued started event.
    await write(dispatch);await write(start);await write(dispatch);
    assert.deepEqual((await read()).multipart_server,[dispatch]);n++;
    await client("started",{version:1});await client("failed",{version:1,summary_ms:42});
    assert.deepEqual((await read()).multipart_server,[dispatch]);n++;
    await write(end);await write(start);
    const diag=await read();assert.deepEqual(diag.multipart_server,[end]);assert.equal(diag.summary_ms,42);n+=2;
    assert.equal(await scalar("select count(*)::int from public.transfers where attempt_id=$1 and status='failed' and not summary_verified",[aid]),1);n++;
  } finally { await db.exec("rollback"); }
  await bad(write(start,{...ctx,status:"succeeded"}));n++;
  await db.exec("begin");try{
    await write(start);
    await db.exec("savepoint try");
    await bad(write(dispatch,{...ctx,install_id:"00000333-1111-4000-8000-000000000099"}));n++;await db.exec("rollback to try");
    await assert.rejects(client("started",{version:1,multipart_server:[end]}));n++;
  }finally{await db.exec("rollback");}
  return n;
};