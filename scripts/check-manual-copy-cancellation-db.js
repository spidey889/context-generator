const assert = require("node:assert/strict");

async function checkManualCopyCancellation(db, sql) {
  let checks = 0;
  const equal = (actual, expected, message) => { assert.deepEqual(actual, expected, message); checks++; };
  const rows = async (query, args = []) => (await db.query(query, args)).rows;
  const installId = "c0de1217-0000-4000-8000-000000000000";
  const attemptId = index => `c0de1217-0000-4000-8000-${String(index).padStart(12, "0")}`;
  const base = { version: 1, error_code: "user_cancelled" };
  const copy = { event: "copy_succeeded", surface: "handoff_copy", side: "source", method: "clipboard", stop_confirmed: true, at_ms: 50 };
  const effects = (...recovery_events) => ({ version: 1, recovery_events });
  const reason = "user_cancelled";
  const manualReason = "user_cancelled_manual_copy";
  const write = (index, { failure = reason, diagnostics = null, stage = "paste_started", status = "failed" } = {}) => db.query(`
    select public.record_transfer_event($1::uuid,$2,'2026-12-17T12:00:00Z'::timestamptz,'deepseek','claude',
      10000,$3,$4,$5,'1.4.44',false,null,null,null,null,$6::jsonb)`,
    [attemptId(index), installId, status, stage, failure, diagnostics === null ? null : JSON.stringify(diagnostics)]);
  const saved = async index => (await rows("select to_jsonb(t) row from public.transfers t where attempt_id=$1", [attemptId(index)]))[0].row;
  const fingerprint = async () => (await rows(`select
    (select md5(jsonb_agg(to_jsonb(t) order by attempt_id)::text) from public.transfers t) transfers,
    (select md5(jsonb_agg(to_jsonb(u) order by install_id)::text) from public.users u) users,
    (select jsonb_agg(jsonb_build_array(proacl,proconfig,prosecdef,pg_get_functiondef(oid)) order by oid)
      from pg_proc where pronamespace='public'::regnamespace and proname='record_transfer_event') rpc,
    (select jsonb_agg(jsonb_build_array(relacl,relrowsecurity) order by oid)
      from pg_class where oid in ('public.transfers'::regclass,'public.users'::regclass)) access`))[0];
  const olderWithCopy = 980;
  await write(olderWithCopy, { diagnostics: effects(copy) });
  equal((await saved(olderWithCopy)).failure_reason, reason);
  const before = await fingerprint();
  await db.exec(sql);
  equal(await fingerprint(), before, "migration must preserve all existing data, RPC and table access");
  for (const role of ["anon", "authenticated", "service_role"]) {
    equal((await rows("select has_function_privilege($1,'public.refine_manual_copy_cancellation()','execute') allowed", [role]))[0].allowed,
      role === "service_role");
  }

  await db.exec("begin; set local role service_role;");
  try {
    for (const [index, diagnostics] of [
      [1, null], [2, base], [3, effects({ ...copy, event: "copy_failed" })],
      [4, effects({ ...copy, event: "copy_unconfirmed" })], [5, effects({ ...copy, stop_confirmed: false })],
      [6, effects({ ...copy, stop_confirmed: undefined })], [7, effects({ ...copy, surface: "dialog" })],
      [8, effects({ ...copy, side: "destination" })], [9, effects({ ...copy, method: "native" })],
      [10, effects({ ...copy, stop_confirmed: false }, { ...copy, event: "copy_started" })]
    ]) {
      await write(index, { diagnostics });
      equal((await saved(index)).failure_reason, reason, `must not infer success for fixture ${index}`);
    }
    await write(11, { failure: "paste_failed", diagnostics: effects(copy) });
    equal((await saved(11)).failure_reason, "paste_failed");
    equal((await saved(1)).failure_reason, reason, "proof on another attempt must not affect this one");

    await write(12, { diagnostics: effects(copy) });
    equal((await saved(12)).failure_reason, manualReason, "proof and cancellation in one insert");

    await write(13, { status: "started", failure: null, diagnostics: effects(copy) });
    equal((await saved(13)).failure_reason, null, "proof alone must not create a cancellation");
    await write(13, { diagnostics: effects({ ...copy, event: "copy_started", stop_confirmed: undefined, at_ms: 30 }) });
    equal((await saved(13)).failure_reason, manualReason, "merge earlier proof before applying terminal reason");

    await write(14, { diagnostics: base });
    const initial = await saved(14);
    equal(initial.failure_reason, reason);
    const counters = () => rows("select to_jsonb(u) row from public.users u where install_id=$1", [installId]);
    const counts = await counters();
    await write(14, { status: "started", failure: null, diagnostics: effects(copy) });
    const result = await saved(14);
    equal(result, { ...initial, failure_reason: manualReason, diagnostics: { ...base, recovery_events: [copy] } },
      "late proof refines the reason and preserves terminal facts");
    equal(await counters(), counts, "same failed attempt must not count twice");
    await write(14, { diagnostics: base });
    await write(14, { diagnostics: effects({ ...copy, at_ms: 500 }) });
    equal(await saved(14), result, "retry with old client reason or a duplicate observation is idempotent");

    await write(olderWithCopy, { diagnostics: effects(copy, { ...copy, event: "copy_started", at_ms: 30 }) });
    equal((await saved(olderWithCopy)).failure_reason, reason, "existing matched evidence must not be backfilled on later updates");

    await db.exec("savepoint bad_proof;");
    await assert.rejects(write(15, { failure: manualReason }), error => error.code === "23514"); checks++;
    await db.exec("rollback to savepoint bad_proof;");
    await db.exec("savepoint terminal_rewrite;");
    await assert.rejects(db.query("update public.transfers set failure_reason='paste_failed' where attempt_id=$1", [attemptId(14)]),
      error => error.code === "22023"); checks++;
    await db.exec("rollback to savepoint terminal_rewrite;");
    equal(await saved(14), result);
  } finally {
    await db.exec("rollback;");
  }
  equal(await fingerprint(), before);
  return checks;
}

async function checkOlderStageRecovery(db, sql) {
  assert.match(sql, /\r\n/, "older-stage recovery must replay Windows CRLF input");
  const install = "c0de1217-0000-4000-8000-000000000000";
  const attempt = "c0de1217-0000-4000-8000-000000000981";
  const copy = { event: "copy_succeeded", surface: "handoff_copy", side: "source", method: "clipboard", stop_confirmed: true, at_ms: 50 };
  const progress = { version: 1, capture_ms: 33 };
  const write = (status, stage, reason, diagnostics) => db.query(`
    select public.record_transfer_event($1::uuid,$2,'2026-12-17T12:00:00Z'::timestamptz,'deepseek','claude',
      10000,$3,$4,$5,'1.4.44',false,null,null,null,null,$6::jsonb)`,
    [attempt, install, status, stage, reason, JSON.stringify(diagnostics)]);
  const saved = async () => (await db.query("select status,last_stage,failure_reason,diagnostics from public.transfers where attempt_id=$1", [attempt])).rows[0];
  const fingerprint = async () => (await db.query(`select
    (select md5(jsonb_agg(to_jsonb(t) order by attempt_id)::text) from public.transfers t) transfers,
    (select md5(jsonb_agg(to_jsonb(u) order by install_id)::text) from public.users u) users,
    (select jsonb_agg(jsonb_build_array(oid,proowner,proacl,proconfig,prosecdef) order by oid)
      from pg_proc where pronamespace='public'::regnamespace and proname='record_transfer_event') rpc`)).rows[0];

  async function replay(expectedReason, expectedDiagnostics) {
    await db.exec("begin; set local role service_role;");
    try {
      await write("started", "paste_started", null, progress);
      const stale = { version: 1, capture_ms: 999, recovery_events: [copy] };
      await write("started", "summary_completed", null, stale);
      await write("started", "summary_completed", null, stale);
      assert.deepEqual(await saved(), { status: "started", last_stage: "paste_started",
        failure_reason: null, diagnostics: expectedDiagnostics });
      await write("failed", "paste_started", "user_cancelled", { version: 1, error_code: "user_cancelled" });
      assert.deepEqual(await saved(), { status: "failed", last_stage: "paste_started",
        failure_reason: expectedReason, diagnostics: { ...expectedDiagnostics, error_code: "user_cancelled" } });
    } finally {
      await db.exec("rollback;");
    }
  }

  await replay("user_cancelled", progress);
  const before = await fingerprint();
  await db.exec(sql);
  assert.deepEqual(await fingerprint(), before, "keep existing rows and RPC owner, grants, security and settings unchanged");
  await replay("user_cancelled_manual_copy", { ...progress, recovery_events: [copy] });
  return 5;
}

module.exports = { checkManualCopyCancellation, checkOlderStageRecovery };
