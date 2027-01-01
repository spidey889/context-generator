const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

async function checkTransferOutcomesReport(db) {
  const report = fs.readFileSync(path.join(__dirname, "../supabase/reports/transfer-outcomes.sql"), "utf8");
  // Execute the exact shipped report and its documented drill-downs.
  const ctes = report.slice(0, report.indexOf("-- Daily totals"));
  const docs = fs.readFileSync(path.join(__dirname, "../docs/transfer-diagnostics.md"), "utf8").replace(/\r\n/g, "\n");
  const drills = [...docs.matchAll(/```sql\n([\s\S]*?)\n```/g)].map(match => match[1])
    .filter(query => query.includes("from outcomes\n"));
  assert.equal(drills.length, 2);
  const install = "aaab0352-0000-4000-8000-000000000000";
  const id = n => "aaab0352-0000-4000-8000-" + String(n).padStart(12, "0");
  let checks = 1;
  const equal = (actual, expected, detail) => { assert.deepEqual(actual, expected, detail); checks++; };
  const copied = { event: "copy_succeeded", surface: "handoff_copy", side: "source",
    method: "clipboard", stop_confirmed: true, at_ms: 1000 };
  await db.exec("begin; set local role service_role;");
  try {
    const now = (await db.query("select transaction_timestamp()::text now")).rows[0].now;
    const day = (await db.query("select (now() at time zone 'Asia/Kolkata')::date::text as test_day")).rows[0].test_day;
    const daily = async () => {
      const rows = (await db.query(report)).rows;
      const row = rows.find(row => new Date(row.day).toISOString().slice(0, 10) === day);
      return Object.fromEntries(Object.entries(row).filter(([key]) => key !== "day")
        .map(([key, value]) => [key, Number(value)]));
    };
    const before = await daily();
    const write = (n, { status = "failed", reason = "user_cancelled", events = [], draft = false } = {}) => db.query(
      "select public.record_transfer_event($1::uuid,$2,$3::timestamptz,'deepseek','chatgpt',9612,$4,$5,$6,'40.0.4',false,null,null,null,null,$7::jsonb)",
      [id(n), install, now, status, status === "succeeded" ? "completed" : "paste_started",
        status === "failed" ? reason : null, JSON.stringify({ version: 1, recovery_events: events, ...(draft ? { error_code: "editor_has_draft", draft_present: true,
          events: [{ event: "local_fallback", at_ms: 100, code: "editor_has_draft" }] } : {}) })]);
    const dialog = { ...copied, surface: "dialog", stop_confirmed: undefined };
    const native = { ...dialog, method: "native", side: "destination" };
    const notice = { ...dialog, surface: "copy_notice", side: "destination" };
    const variants = [
      [{ events: [copied] }, "manual_copy", true],
      [{ events: [{ ...copied, stop_confirmed: false }] }, "failed", true],
      [{ events: [dialog] }, "failed", true],
      [{ reason: "paste_failed", events: [native] }, "failed", true],
      [{ status: "succeeded", events: [notice] }, "succeeded", true],
      [{ status: "succeeded" }, "succeeded", null],
      [{ events: [{ event: "box_shown", surface: "dialog", side: "source", at_ms: 10 }] }, "failed", null],
      [{ events: [{ ...dialog, event: "copy_started" }] }, "failed", null],
      [{ events: [{ ...dialog, event: "copy_failed" }] }, "failed", null],
      [{ events: [{ ...dialog, event: "copy_unconfirmed" }] }, "failed", null],
      [{ events: [{ ...dialog, method: "manual_selection" }] }, "failed", null],
      [{ status: "started" }, "started", null],
      [{ reason: "paste_failed", events: [dialog, native, notice] }, "failed", true],
      [{ reason: "paste_failed", draft: true }, "text_box", null],
      [{ reason: "paste_failed", draft: true, events: [dialog] }, "text_box", true],
      [{}, "failed", null]
    ];
    for (let i=0; i<variants.length; i++) await write(i+1, variants[i][0]);
    // Late proof updates a cancelled attempt, but never rewrites the raw status.
    await write(variants.length, { status: "started", events: [copied] });
    await write(variants.length, { status: "started", events: [copied] });
    variants.at(-1).splice(1, 2, "manual_copy", true);
    const actual = (await db.query(ctes +
      "select delivery_outcome,copy_confirmed,status,failure_reason from outcomes where install_id=$1 order by attempt_id", [install])).rows;
    equal(actual.map(row => [row.delivery_outcome, row.copy_confirmed]), variants.map(row => row.slice(1)));
    equal(actual.filter(row => row.delivery_outcome === "manual_copy").map(row => [row.status,row.failure_reason]),
      [["failed","user_cancelled_manual_copy"],["failed","user_cancelled_manual_copy"]]);
    const after = await daily();
    equal(Object.fromEntries(Object.entries(after).map(([key,value]) => [key,value-before[key]])), {
      attempts: variants.length,
      succeeded: 2, failed: 9, manual_copy: 2, started: 1, text_box: 2, copied: 8
    });
    const failures = (await db.query(ctes + drills[0])).rows;
    const copies = (await db.query(ctes + drills[1])).rows;
    const user = (await db.query("select user_no from public.users where install_id=$1",[install])).rows[0].user_no;
    equal(failures.filter(row => row.user_no === user).length, 9);
    equal(copies.filter(row => row.user_no === user).length, 8);

    // Missing observations, confirmed zero and active conversations are distinct.
    const tracking = fs.readFileSync(path.join(__dirname, "../supabase/reports/summary-tracking.sql"), "utf8");
    for (const n of [101, 102, 103]) {
      const diagnostics = { version: 1, summary_mode: "remote", summary_prompt_version: "v1",
        summary_path: "single", summary_ai_chars: 5000, summary_chars: 12000, summary_finish_reason: "stop" };
      await db.query("select public.record_transfer_event($1::uuid,$2,$3::timestamptz,'deepseek','chatgpt',1000000," +
        "'succeeded','completed',null,'40.0.4',false,null,null,null,null,$4::jsonb)", [id(n), install, now, JSON.stringify(diagnostics)]);
      if (n !== 101) await db.query("select public.record_follow_up_count($1,$2,'chatgpt',$3)", [id(n), install, n === 102 ? 0 : 10]);
    }
    const measured = (await db.query(tracking)).rows.find(row => row.prompt === "v1");
    equal(Number(measured.median_ai_chars), 5000);
    equal(Number(measured.median_carry_chars), 12000);
    equal(Number(measured.unknown_followups), 1);
    equal(Number(measured.zero_followups), 1);
    equal(Number(measured.ten_plus), 1);
    equal(Number(measured.eligible_installs), 0);
  } finally { await db.exec("rollback;"); }
  return checks;
}

module.exports = { checkTransferOutcomesReport };
