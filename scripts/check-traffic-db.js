const assert = require("node:assert/strict");
const { checkDiagnosticsSamples } = require("./check-diagnostics-samples");

async function checkTraffic(db) {
  const traffic = { other_chrome: true, global_summary_spike: true };
  const invalid = [null, [], {}, { other_chrome: false }, { raw_id: true }, { other_chrome: "true" }];
  const checks = await checkDiagnosticsSamples(db, [traffic, ...invalid].map((value, index) => ({
    label: JSON.stringify(value), value: { version: 1, traffic: value }, expected: index === 0
  })));
  await db.exec("begin; set local role service_role;");
  try {
    const id = "c0de5731-0000-4000-8000-000000000031", at = new Date().toISOString();
    const send = (status, fields) => db.query(`select public.record_transfer_event($1::uuid,$2::text,$3::timestamptz,
      'claude','chatgpt',500,$4,'capture_started',$5,'1.4.36',false,null,null,null,null,$6::jsonb)`,
      [id, "c0de5731-0000-4000-8000-000000000032", at, status, status === "failed" ? "capture_failed" : null,
        JSON.stringify({ version: 1, ...fields })]);
    const get = async () => (await db.query("select diagnostics from public.transfers where attempt_id=$1", [id])).rows[0].diagnostics;
    await send("started", { traffic });
    await send("failed", { traffic: { install_telemetry_spike: true } });
    const merged = { ...traffic, install_telemetry_spike: true };
    assert.deepEqual(await get(), { version: 1, traffic: merged });
    await send("failed", { capture_method: "structured" });
    await send("failed", { capture_method: "claude-json" });
    assert.deepEqual(await get(), { version: 1, traffic: merged, capture_method: "structured" });
  } finally { await db.exec("rollback;"); }
  return checks + 2;
}
module.exports = { checkTraffic };
