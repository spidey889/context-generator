// Replay the real migration chain in a local PostgreSQL engine. No hosted reads
// or writes. PGlite is a locked development dependency; the application
// itself retains its existing no-runtime-dependencies contract.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createVerificationDatabase, checkSnapshot } = require("./check-telemetry-backup.js");

async function main() {
  const db = await createVerificationDatabase();
  let checks = 0;
  const equal = (actual, expected) => { assert.deepEqual(actual, expected); checks++; };
  const one = async (sql, params = []) => (await db.query(sql, params)).rows[0];
  const rejectsCode = async (operation, code) => {
    await assert.rejects(operation, error => error.code === code); checks++;
  };
  const install = "22222222-2222-4222-8222-222222222222";
  const historicInstall = "77777777-7777-4777-8777-777777777777";
  const id = n => `11111111-1111-4111-8111-${String(n).padStart(12, "0")}`;
  const attemptedAt = "2026-10-01T00:00:00.000Z";
  let today;
  async function asRole(role, operation) {
    await db.exec(`set role ${role};`);
    try { return await operation(); } finally { await db.exec("reset role;"); }
  }
  async function event(number, options = {}) {
    const status = options.status || "succeeded";
    const stage = options.stage || (status === "succeeded" ? "completed" : "capture_started");
    const values = [id(number), options.installId || install, options.attemptedAt || attemptedAt,
      options.source || "claude", options.destination || "chatgpt", options.characters ?? 50,
      status, stage, Object.hasOwn(options, "failure") ? options.failure : (status === "failed" ? "capture_failed" : null),
      Object.hasOwn(options, "version") ? options.version : "1.4.6"];
    const types = ["uuid", "text", "timestamptz", "text", "text", "integer", "text", "text", "text", "text"];
    if (!options.legacy) { values.push(options.verified || false); types.push("boolean"); }
    if (options.timestamps) {
      values.push(options.completedAt || null, options.confirmedAt || null);
      types.push("timestamptz", "timestamptz");
    }
    return asRole("service_role", () => db.query(`select public.record_transfer_event(${types.map((type, i) => `$${i + 1}::${type}`).join(", ")})`, values));
  }
  const counters = installId => one(`select total_summaries::int as total,
    today_summaries::int as today, legacy_total_summaries::int as legacy
    from public.users where install_id = $1`, [installId || install]);
  const outcome = number => one(`select status, last_stage, failure_reason, character_count,
    summary_verified, completed_at::text, terminal_received_at::text,
    summary_confirmed_at::text, summary_received_at::text
    from public.transfer_events where attempt_id = $1`, [id(number)]);
  try {
    await db.exec(`
      create role anon; create role authenticated; create role service_role bypassrls;
      -- Mirror the broad defaults found on this hosted Supabase project.
      alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
      alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
      alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
      -- pg_cron is not bundled in PGlite. Preserve its job catalog and SQL so
      -- the reset command itself is tested; actual scheduling remains hosted.
      create schema cron;
      create table cron.job (jobid bigint generated always as identity, jobname text, schedule text, command text, active boolean default true);
      create function cron.alter_job(job_id bigint, schedule text default null, command text default null) returns void language sql as $$
        update cron.job as j set schedule=coalesce($2,j.schedule),command=coalesce($3,j.command) where j.jobid=$1; $$;
      create function cron.unschedule(bigint) returns boolean language plpgsql as $$
        begin delete from cron.job where jobid = $1; return found; end; $$;
      create function cron.schedule(text, text, text) returns bigint language plpgsql as $$
        declare result bigint; begin
          insert into cron.job(jobname, schedule, command) values ($1, $2, $3) returning jobid into result;
          return result; end; $$;
    `);
    today = (await one("select (now() at time zone 'UTC')::date::text as today")).today;
    const directory = path.join(__dirname, "..", "supabase", "migrations");
    const names = fs.readdirSync(directory).filter(name => name.endsWith(".sql")).sort();
    let historical;
    let legacySnapshot;
    const appliedMigrations = [];
    const preCutoverVerifiedInstall = "55555555-5555-4555-8555-555555555555";
    // Verify the original preservation rollout at its historical boundary;
    // the subsequent explicit users reset is tested separately below.
    for (const name of names.filter(name => name.slice(0, 14) <= "20261002073711")) {
      if (name === "20261002000000_count_only_verified_summaries.sql") {
        // Preserve and verify data/counters across the actual old→new cutover.
        await event(900, { installId: historicInstall, legacy: true });
        historical = await one("select e.id::text, u.user_no::int, u.total_summaries::int from public.transfer_events e join public.users u using(install_id) where e.attempt_id = $1", [id(900)]);
        // Real sequences can be ahead of max(user_no) after rolled-back or
        // conflicted inserts. Backups preserve those consumed identity values.
        await db.exec("select setval('public.users_user_no_seq', 12, true);");
        legacySnapshot = {
          transfer_events: (await db.query("select to_jsonb(e) as row from public.transfer_events e")).rows.map(value => value.row),
          users: (await db.query("select to_jsonb(u) as row from public.users u")).rows.map(value => value.row),
          migrations: [...appliedMigrations],
          users_sequence: await one("select last_value::text, is_called from public.users_user_no_seq")
        };
      }
      if (name.endsWith("_enforce_telemetry_outcomes_and_attribution.sql")) {
        // An installation may already have v1 verified additions before the
        // next migration. Those additions must not become the legacy baseline.
        await event(902, { installId: preCutoverVerifiedInstall, verified: true });
      }
      const sql = fs.readFileSync(path.join(directory, name), "utf8")
        .replace(/\r\n/g, "\n")
        .replace("create extension if not exists pg_cron with schema pg_catalog;", "-- Local cron catalog shim.");
      await db.exec(sql);
      appliedMigrations.push({ version: name.slice(0, 14), name: name.slice(15, -4),
        statements: [fs.readFileSync(path.join(directory, name), "utf8")] });
    }
    assert.ok(historical, "The historical and pending migrations must be present");
    equal(await one("select e.id::text, u.user_no::int, u.total_summaries::int from public.transfer_events e join public.users u using(install_id) where e.attempt_id=$1", [id(900)]), historical);
    equal((await counters(historicInstall)).legacy, 1);
    equal((await counters(preCutoverVerifiedInstall)).legacy, 0);
    equal((await outcome(902)).summary_confirmed_at, null);

    // Neither forged success nor old clients create verified summary counters.
    // One current and one legacy report exercise both unsigned paths. Volume
    // is not the invariant here; pool/overflow fixtures own their real sizes.
    for (const number of [1, 2]) await event(number, { legacy: number % 2 === 0 });
    equal(await counters(), undefined);
    const confirmedAt = `${today}T02:00:00.000Z`;
    await event(51, { verified: true, timestamps: true, confirmedAt });
    equal(await counters(), { total: 1, today: 1, legacy: 0 });
    const firstProof = await outcome(51);
    await event(51, { verified: true, timestamps: true, confirmedAt: `${today}T03:00:00.000Z` });
    equal(await counters(), { total: 1, today: 1, legacy: 0 });
    equal(await outcome(51), firstProof);

    // Conflicting terminal reports preserve status, stage, reason and size.
    // Retired receipt columns are covered by the later removal and legacy-payload
    // checks, not this historical behavior matrix. See docs/database-check-audit.md.
    await event(52, { status: "failed", stage: "capture_started", characters: 75,
      timestamps: true, completedAt: `${today}T00:01:00.000Z` });
    const firstFailure = await outcome(52);
    await event(52, { verified: true, timestamps: true, confirmedAt,
      completedAt: `${today}T04:00:00.000Z` });
    const confirmedFailure = await outcome(52);
    for (const key of ["status", "last_stage", "failure_reason", "character_count"]) equal(confirmedFailure[key], firstFailure[key]);
    equal(confirmedFailure.summary_verified, true);
    equal(await counters(), { total: 2, today: 2, legacy: 0 });
    await event(53, { verified: true, timestamps: true, confirmedAt });
    const firstSuccess = await outcome(53);
    await event(53, { status: "failed", verified: true, timestamps: true, confirmedAt });
    equal(await outcome(53), firstSuccess);
    equal(await counters(), { total: 3, today: 3, legacy: 0 });

    await event(54, { status: "started", stage: "paste_started" });
    await event(54, { status: "started", stage: "capture_started" });
    equal((await outcome(54)).last_stage, "paste_started");
    await event(54, { status: "failed", stage: "summary_completed", failure: "destination_open_failed" });
    equal((await outcome(54)).last_stage, "summary_completed");

    for (const mutation of [
      { installId: "33333333-3333-4333-8333-333333333333" },
      { attemptedAt: "2026-09-30T00:00:00.000Z" }, { source: "gemini" },
      { destination: "deepseek" }
    ]) await rejectsCode(() => event(51, { ...mutation, verified: true }), "22023");
    for (const malformed of [
      { characters: -1 }, { status: "started", stage: "completed" },
      { status: "failed", stage: "completed" }, { status: "failed", failure: null },
      { stage: "paste_started" }, { failure: "capture_failed" },
      { status: "started", timestamps: true, completedAt: confirmedAt },
      { timestamps: true, confirmedAt }, { verified: true, timestamps: true, confirmedAt: "infinity" }
    ]) await rejectsCode(() => event(100, malformed), "23514");
    // PostgreSQL checks candidate INSERT constraints before conflict handling;
    // malformed replays cannot hide behind an existing terminal row.
    await rejectsCode(() => event(51, { characters: -1 }), "23514");
    await rejectsCode(() => event(51, { status: "failed", stage: "completed" }), "23514");
    for (const assignment of [
      "install_id = 'another-install'", "attempt_id = gen_random_uuid()",
      "extension_version = '1.4.7'",
      "received_at = now() + interval '1 minute'", "status = 'failed'",
      "last_stage = 'paste_started'", "summary_verified = false",
      "summary_confirmed_at = now()"
    ]) await rejectsCode(() => asRole("service_role", () => db.query(`update public.transfer_events set ${assignment} where attempt_id=$1`, [id(51)])), "22023");

    // Delayed confirmations belong to the signed occurrence day, even when
    // delivered today. Older proof formats have unknown day, never fake today.
    const yesterday = (await one("select ((now() at time zone 'UTC')::date - 1)::text as yesterday")).yesterday;
    await event(55, { verified: true, timestamps: true, confirmedAt: `${yesterday}T23:59:00.000Z` });
    equal(await counters(), { total: 4, today: 3, legacy: 0 });
    await event(56, { verified: true });
    equal(await counters(), { total: 5, today: 3, legacy: 0 });
    // Retain the historical job for backup/upgrade coverage. The later IST
    // helpers exercise scheduled resets; the removed reporting views and UTC
    // behavior no longer need a second behavior matrix here.
    equal((await one("select count(*)::int as count from cron.job")).count, 1);
    await rejectsCode(() => db.query("update public.users set today_summaries=-1 where install_id=$1", [install]), "23514");
    await rejectsCode(() => db.query("update public.users set today_summaries=total_summaries+1 where install_id=$1", [install]), "23514");
    // Old workers may already have acknowledged progress before an extension
    // upgrade. A genuine newer worker can complete the same core attempt.
    await event(59, { status: "started", version: "1.4.6" });
    await event(59, { status: "started", stage: "summary_completed", version: "1.4.7",
      verified: true, timestamps: true, confirmedAt });
    equal((await one("select extension_version from public.transfer_events where attempt_id=$1", [id(59)])).extension_version, "1.4.6");
    equal((await outcome(59)).summary_verified, true);
    equal(await counters(), { total: 6, today: 4, legacy: 0 });

    await db.exec("create table public.future_private_table (id int); create sequence public.future_private_sequence; create function public.future_private_function() returns int language sql as 'select 1';");
    for (const role of ["anon", "authenticated"]) {
      await asRole(role, async () => {
        for (const relation of ["transfer_events", "users", "transfer_event_outcomes", "verified_summary_daily_usage", "user_summary_usage", "future_private_table"])
          await rejectsCode(() => db.query(`select * from public.${relation}`), "42501");
        await rejectsCode(() => db.query("select public.future_private_function()"), "42501");
        await rejectsCode(() => db.query("select nextval('public.future_private_sequence')"), "42501");
        await rejectsCode(() => db.query(`select public.record_transfer_event($1::uuid, $2::text, now(), 'claude', 'chatgpt', 1, 'succeeded', 'completed', null, '1.4.6')`, [id(999), install]), "42501");
        await rejectsCode(() => db.query("update public.transfer_events set summary_verified=true"), "42501");
      });
    }
    await asRole("service_role", async () => {
      for (const relation of ["transfer_events", "users"]) {
        await rejectsCode(() => db.query(`delete from public.${relation}`), "42501");
        await rejectsCode(() => db.query(`truncate public.${relation}`), "42501");
      }
      await rejectsCode(() => db.query("select * from public.future_private_table"), "42501");
      await rejectsCode(() => db.query("select public.future_private_function()"), "42501");
      await db.query("select * from public.user_summary_usage"); checks++;
    });
    equal((await one("select count(*)::int as count from pg_policies where schemaname='public'")).count, 0);
    equal((await one("select count(*)::int as count from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relname in ('transfer_events','users') and c.relrowsecurity")).count, 2);
    const plan = await db.query("explain (format json) select attempt_id from public.transfer_events where install_id=$1 order by attempted_at desc limit 50", [install]);
    // Tiny fixtures can legitimately use seqscan. Require the retained index
    // to support both filtering and order when an indexed plan is requested.
    await db.exec("set enable_seqscan=off;");
    const indexedPlan = await db.query("explain (format json) select attempt_id from public.transfer_events where install_id=$1 order by attempted_at desc limit 50", [install]);
    assert.match(JSON.stringify(indexedPlan.rows), /transfer_events_install_id_attempted_at_idx/); checks++;
    const upgradeOptions = { applyPending: true, throughVersion: "20261002073711" };
    // Supabase CLI migration history stores parsed statements without trailing
    // semicolons, whereas MCP can store one whole SQL file. Replay both formats.
    const splitStatementSnapshot = { ...legacySnapshot, migrations: legacySnapshot.migrations.map((migration, index) => {
      if (index !== 0) return migration;
      const statements = migration.statements[0]
        .split(/;\s*(?=(?:create index|alter table|create policy)\b)/i)
        .map(sql => sql.trim().replace(/;$/, ""));
      assert.ok(statements.length > 1, "Fixture must contain distinct unterminated SQL statements");
      return { ...migration, statements };
    }) };
    // One mixed-format restore covers CLI statement arrays and whole-file MCP
    // history together; a second identical database adds no independent coverage.
    const restoredBackup = await checkSnapshot(splitStatementSnapshot, upgradeOptions);
    equal(restoredBackup.originalValuesPreserved, true);
    equal(restoredBackup.capturedMigrations, 10);
    equal(restoredBackup.pendingMigrations, 3);
    equal(restoredBackup.transferEvents, legacySnapshot.transfer_events.length);
    equal(restoredBackup.users, legacySnapshot.users.length);
    equal(restoredBackup.capturedCronJobsRestored, false);
    const { checkMinimalUsers } = require("./check-minimal-users-db.js");
    for (const name of names.filter(name => name.slice(0, 14) > "20261002073711")) {
      // Historical patches compare function-body fragments with LF newlines.
      // Normalize the replay input, never the recorded migration files.
      const sql = fs.readFileSync(path.join(directory, name), "utf8").replace(/\r\n/g, "\n");
      appliedMigrations.push({ version: name.slice(0, 14), name: name.slice(15, -4), statements: [sql] });
      if (name.endsWith("_minimal_users_and_reset.sql")) checks += await checkMinimalUsers(db, sql, appliedMigrations);
      else if (name.endsWith("_format_users_and_famous_names.sql")) {
        checks += await require("./check-users-format-db.js").checkUsersFormat(db, sql);
      } else if (name.endsWith("_users_daily_ist.sql")) {
        checks += await require("./check-users-ist-db.js").checkUsersIst(db, sql);
      } else if (name.endsWith("_exclude_empty_chat_user_failures.sql")) {
        checks += await require("./check-empty-chat-users-db.js").checkEmptyChatUsers(db, sql);
      } else if (name.endsWith("_remove_unused_user_summary_usage.sql")
        || name.endsWith("_remove_unused_verified_summary_daily_usage.sql")
        || name.endsWith("_remove_unused_transfer_event_outcomes.sql")) {
        const removedView = name.endsWith("_remove_unused_user_summary_usage.sql")
          ? "user_summary_usage" : name.endsWith("_remove_unused_verified_summary_daily_usage.sql")
            ? "verified_summary_daily_usage" : "transfer_event_outcomes";
        // Earlier checks intentionally exercise the view at historical migration
        // boundaries; the current schema removes it without changing persistence.
        const beforeRemoval = (await db.query(`select
          (select jsonb_agg(to_jsonb(u) order by user_no) from public.users u) as users,
          (select jsonb_agg(to_jsonb(e) order by id) from public.transfer_events e) as events,
          (select jsonb_agg(to_jsonb(j) order by jobid) from cron.job j) as jobs,
          (select jsonb_build_object('last',last_value::text,'called',is_called) from public.users_user_no_seq) as sequence,
          pg_get_functiondef('public.record_user_summary()'::regprocedure) as counter`)).rows;
        // Prove the exact migration refuses dependencies rather than dropping
        // them. This fixture and all checks run locally only when requested.
        await db.exec(`create view public.removal_dependency_fixture as select * from public.${removedView};`);
        await rejectsCode(() => db.exec(sql), "2BP01");
        await db.exec("rollback; drop view public.removal_dependency_fixture;");
        await db.exec(sql);
        equal((await one("select to_regclass($1) as removed", [`public.${removedView}`])).removed, null);
        equal((await db.query(`select
          (select jsonb_agg(to_jsonb(u) order by user_no) from public.users u) as users,
          (select jsonb_agg(to_jsonb(e) order by id) from public.transfer_events e) as events,
          (select jsonb_agg(to_jsonb(j) order by jobid) from cron.job j) as jobs,
          (select jsonb_build_object('last',last_value::text,'called',is_called) from public.users_user_no_seq) as sequence,
          pg_get_functiondef('public.record_user_summary()'::regprocedure) as counter`)).rows, beforeRemoval);
        await asRole("service_role", async () => {
          await db.query("select * from public.users limit 0");
          await db.query("select * from public.transfer_events limit 0");
          if (removedView === "user_summary_usage") await db.query("select * from public.verified_summary_daily_usage limit 0");
          if (removedView !== "transfer_event_outcomes") await db.query("select * from public.transfer_event_outcomes limit 0");
          checks++;
        });
      } else if (name.endsWith("_simplify_transfers.sql")) {
        checks += await require("./check-transfers-db.js").checkTransfers(db, sql, appliedMigrations);
      } else if (name.endsWith("_finalize_database_cleanup.sql")) {
        const preserved = async () => (await db.query(`select
          (select jsonb_agg(to_jsonb(t) order by attempt_id) from public.transfers t) as transfers,
          (select jsonb_agg(to_jsonb(u) order by user_no) from public.users u) as users,
          (select jsonb_agg(to_jsonb(j) order by jobid) from cron.job j) as jobs,
          (select jsonb_build_object('last',last_value::text,'called',is_called) from public.users_user_no_seq) as sequence,
          (select jsonb_agg(jsonb_build_object('oid',oid,'acl',relacl,'rls',relrowsecurity) order by oid)
            from pg_class where oid in ('public.users'::regclass,'public.transfers'::regclass)) as security`)).rows;
        const before = await preserved();
        const definition = async () => (await one("select pg_get_functiondef('public.record_user_summary()'::regprocedure) as sql")).sql;
        const cutoff = (await definition()).match(/new.received_at < '([^']+)'::timestamptz/)[1];
        await db.exec(sql);
        equal(await preserved(), before);
        const counter = await definition();
        equal(counter.match(/new.received_at < '([^']+)'::timestamptz/)[1], cutoff);
        // The local engine has one connection: inspect this critical ordering;
        // actual lock waits across midnight require a multi-session check later.
        assert.ok(counter.indexOf("'cap-context-users-allocation'") < counter.indexOf("today := (clock_timestamp()")); checks++;
        // Exercise invalid status and empty/real/repeated outcomes below;
        // catalog names, trigger counts and SQL spelling add no separate path.
        await rejectsCode(() => asRole("service_role", () => db.query(`select public.record_transfer_event(
          'ffffffff-ffff-4fff-8fff-000000000001'::uuid,'final-invalid',now(),'claude','chatgpt',0,
          'invalid','capture_started',null,'1.4.7')`)), "23514");

        // Exercise countable transitions through the unchanged real RPC;
        // empty diagnostics must still be kept without allocating any user.
        const finalInstall = "final-cleanup-install";
        const finalCounts = async () => one("select lifetime_summaries::int as lifetime,today_summaries::int as today,today_failed_attempts::int as failed,today_date=(clock_timestamp() at time zone 'Asia/Kolkata')::date as current_day from public.users where install_id=$1", [finalInstall]);
        const finalReport = (number, status, stage, failure, verified = false) => asRole("service_role", () => db.query(`select public.record_transfer_event(
          $1::uuid,$2::text,'2026-10-02T00:00:00Z'::timestamptz,'claude','chatgpt',1,
          $3::text,$4::text,$5::text,'1.4.7',$6::boolean,null,
          case when $6::boolean then clock_timestamp() else null end)`,
          [`ffffffff-ffff-4fff-8fff-${String(number).padStart(12, "0")}`, finalInstall, status, stage, failure, verified]));
        await finalReport(2, "failed", "capture_started", "no_conversation");
        equal(await finalCounts(), undefined);
        await finalReport(3, "failed", "capture_started", "capture_failed");
        equal(await finalCounts(), { lifetime: 0, today: 0, failed: 1, current_day: true });
        await finalReport(3, "failed", "capture_started", "capture_failed");
        equal(await finalCounts(), { lifetime: 0, today: 0, failed: 1, current_day: true });
        await finalReport(3, "failed", "capture_started", "capture_failed", true);
        equal(await finalCounts(), { lifetime: 1, today: 1, failed: 1, current_day: true });
        await db.query("update public.users set today_date=(clock_timestamp() at time zone 'Asia/Kolkata')::date-1 where install_id=$1", [finalInstall]);
        await finalReport(4, "failed", "capture_started", "capture_failed");
        equal(await finalCounts(), { lifetime: 1, today: 0, failed: 1, current_day: true });
      } else if (name.endsWith("_remove_transfer_reporting_timestamps.sql")) {
        checks += await require("./check-minimal-transfers-db.js").checkMinimalTransfers(db, sql, appliedMigrations);
      } else if (name.endsWith("_add_served_model_to_transfers.sql")) {
        checks += await require("./check-served-model-db.js").checkServedModel(db, sql);
      } else if (name.endsWith("_reuse_exhausted_user_names.sql")) {
        checks += await require("./check-user-name-reuse-db.js").checkUserNameReuse(db, sql);
      } else if (name.endsWith("_name_ling_space_bunny_2.sql")) {
        checks += await require("./check-served-model-db.js").checkServedModelLabel(db, sql);
      } else if (name.endsWith("_add_reported_model_attribution.sql")) {
        checks += await require("./check-served-model-db.js").checkReportedModelAttribution(db, sql);
      } else if (name.endsWith("_add_transfer_user_labels.sql")) {
        checks += await require("./check-transfer-user-labels-db.js").checkTransferUserLabels(db, sql);
      } else if (name.endsWith("_allocate_users_on_transfer_start.sql")) {
        checks += await require("./check-transfer-user-allocation-db.js").checkTransferUserAllocation(db, sql);
      } else if (name.endsWith("_add_transfer_diagnostics.sql")) {
        checks += await require("./check-transfer-diagnostics-db.js").checkTransferDiagnostics(db, sql);
      } else if (name.endsWith("_count_successful_local_transfers.sql")) {
        checks += await require("./check-local-transfer-counts-db.js").checkLocalTransferCounts(db, sql);
      } else if (name.endsWith("_add_claude_page_diagnostics.sql")) {
        checks += await require("./check-claude-page-diagnostics-db.js").checkClaudePageDiagnostics(db, sql);
      } else if (name.endsWith("_useful_transfer_diagnostics.sql")) {
        checks += await require("./check-useful-diagnostics-db.js").checkUsefulDiagnostics(db, sql);
      } else if (name.endsWith("_record_draft_copy_recovery.sql")) {
        checks += await require("./check-draft-copy-recovery-db.js").checkDraftCopyRecovery(db, sql);
      } else if (name.endsWith("_rename_draft_outcome_text_box.sql")) {
        checks += await require("./check-draft-copy-recovery-db.js").checkDraftCopyRecovery(db, sql, "text_box");
      } else if (name.endsWith("_add_attachment_size_failure_reason.sql")) {
        checks += await require("./check-useful-diagnostics-db.js").checkAttachmentSizeFailure(db, sql);
      } else if (name.endsWith("_short_file_size_reason.sql")) {
        checks += await require("./check-useful-diagnostics-db.js").checkAttachmentSizeFailure(db, sql, "file size");
      } else if (name.endsWith("_file_size_in_failure_reason.sql")) {
        checks += await require("./check-file-size-failure-db.js").checkFileSizeFailureReason(db, sql, appliedMigrations);
      } else if (name.endsWith("_json_capture_attempt_diagnostics.sql")) {
        checks += await require("./check-json-capture-diagnostics-db.js").checkJsonCaptureDiagnostics(db, sql);
      } else if (name.endsWith("_json_capture_transport_check_labels.sql")) {
        const previous = appliedMigrations.find(migration => migration.name === "json_capture_attempt_diagnostics");
        assert.ok(previous, "Original JSON diagnostics migration must be replayed before its label update"); checks++;
        checks += await require("./check-json-capture-diagnostics-db.js").checkJsonCaptureDiagnostics(db, sql, previous.statements.join("\n"));
      } else if (name.endsWith("_tokenharbor_summary_route.sql")) {
        checks += await require("./check-tokenharbor-db.js").checkTokenHarbor(db, sql);
      } else if (name.endsWith("_tokenharbor_deepseek_route.sql")) {
        checks += await require("./check-tokenharbor-db.js").checkTokenHarbor(db, sql, "deepseek-v4.1-flash:free");
      } else if (name.endsWith("_short_dots_model_name.sql")) {
        checks += await require("./check-served-model-db.js").checkDotsModelLabel(db, sql);
      } else if (name.endsWith("_provider_failure_logs.sql")) {
        checks += await require("./check-provider-failures-db.js").checkProviderFailures(db, sql, appliedMigrations);
      } else if (name.endsWith("_provider_failures_in_diagnostics.sql")) {
        checks += await require("./check-provider-diagnostics-db.js").checkProviderDiagnostics(db, sql);
      } else if (name.endsWith("_deepseek_file_diagnostics.sql")) {
        checks += await require("./check-json-capture-diagnostics-db.js").checkFileDiagnostics(db, sql);
      } else if (name.endsWith("_destination_auth_prompt.sql")) {
        const snapshot = async () => (await db.query(`select jsonb_build_object(
          'transfers',(select jsonb_agg(to_jsonb(t) order by attempt_id) from public.transfers t),
          'users',(select jsonb_agg(to_jsonb(u) order by install_id) from public.users u),
          'access',(select jsonb_agg(jsonb_build_array(oid::text,proacl::text) order by oid) from pg_proc
            where oid in ('public.is_valid_transfer_diagnostics(jsonb,integer)'::regprocedure,
              'public.is_valid_client_transfer_diagnostics(jsonb,integer)'::regprocedure))) value`)).rows[0].value;
        const before = await snapshot();
        const definition = async () => (await db.query("select pg_get_functiondef('public.is_valid_client_transfer_diagnostics(jsonb,integer)'::regprocedure) value")).rows[0].value;
        const original = await definition();
        const sample = value => ({ version: 1, destination_auth_prompt: value,
          prepared_diagnostics: { version: 1, destination_auth_prompt: value } });
        equal((await db.query("select public.is_valid_transfer_diagnostics($1::jsonb) valid", [JSON.stringify(sample(true))])).rows[0].valid, false);
        await db.exec(sql);
        equal(await snapshot(), before);
        const updated = await definition();
        const pattern = /rules constant jsonb := '([^']+)'::jsonb/;
        equal(updated.replace(pattern, "RULES"), original.replace(pattern, "RULES"));
        equal(JSON.parse(updated.match(pattern)[1]), { ...JSON.parse(original.match(pattern)[1]), destination_auth_prompt: { type: "boolean" } });
        const historicalSchema = require("./diagnostics-history").withoutPasteEditorFields(require("../extension/transfer-diagnostics.js").schema);
        delete historicalSchema.large_summary_requests;
        delete historicalSchema.summary_response_failures;
        delete historicalSchema.recovery_events;
        historicalSchema.capture_detail.values = historicalSchema.capture_detail.values.filter(value => value !== "invalid_utf8");
        equal(JSON.parse(updated.match(pattern)[1]), historicalSchema);
        checks += await require("./check-diagnostics-samples.js").checkDiagnosticsSamples(db,
          [true, false, "https://PRIVATE/login", 1, null].map(value => ({ label: `auth clue ${JSON.stringify(value)}`,
            value: sample(value), expected: typeof value === "boolean" })));
      } else if (name.endsWith("_raise_million_character_limits.sql")) {
        checks += await require("./check-million-character-limits-db.js").checkMillionCharacterLimits(db, sql);
      } else if (name.endsWith("_attachment_decode_diagnostics.sql")) {
        checks += await require("./check-json-capture-diagnostics-db.js").checkAttachmentDecodeDiagnostics(db, sql);
      } else if (name.endsWith("_summary_response_failure_diagnostics.sql")) {
        checks += await require("./check-summary-response-diagnostics-db.js").checkSummaryResponseDiagnostics(db, sql);
      } else if (name.endsWith("_json_capture_checkpoints.sql")) {
        checks += await require("./check-json-checkpoints-db.js").checkJsonCheckpoints(db, sql);
      } else if (name.endsWith("_json_incomplete_history_reasons.sql")) {
        const definition = async () => (await db.query("select pg_get_functiondef('public.is_valid_client_transfer_diagnostics(jsonb,integer)'::regprocedure) value")).rows[0].value;
        const before = await definition();
        await db.exec(sql);
        const after = await definition(), pattern = /attempt_rules constant jsonb := '([^']+)'::jsonb/;
        equal(after.replace(pattern, "RULES"), before.replace(pattern, "RULES"));
        const contract = require("../extension/transfer-diagnostics.js");
        equal(JSON.parse(after.match(pattern)[1]), require("./check-json-checkpoints-db").beforeSourcePageState());
        const report = reason => ({ version: 1, json_attempts: [{ outcome: "failed", mode: "fresh",
          failure_check: "incomplete_history", ...(reason === undefined ? {} : { incomplete_reason: reason }) }] });
        checks += await require("./check-diagnostics-samples").checkDiagnosticsSamples(db, [
          { label: "legacy incomplete history", value: report(), expected: true },
          ...contract.jsonAttemptSchema.incomplete_reason.values.map(reason => ({ label: reason, value: report(reason), expected: true })),
          { label: "private reason", value: report("PRIVATE chat title"), expected: false }
        ]);
      } else if (name.endsWith("_json_source_page_state.sql")) {
        const definition = async () => (await db.query("select pg_get_functiondef('public.is_valid_client_transfer_diagnostics(jsonb,integer)'::regprocedure) value")).rows[0].value;
        const before = await definition();
        await db.exec(sql);
        const after = await definition(), pattern = /attempt_rules constant jsonb := '([^']+)'::jsonb/;
        equal(after.replace(pattern, "RULES"), before.replace(pattern, "RULES"));
        equal(JSON.parse(after.match(pattern)[1]), require("../extension/transfer-diagnostics").jsonAttemptSchema);
        checks += await require("./check-diagnostics-samples").checkDiagnosticsSamples(db,
          ["source_loading", "source_auth_prompt", "source_error_prompt", "source_challenge_prompt"].flatMap(key =>
            [true, false, "PRIVATE", null].map(value => ({ label: key, expected: typeof value === "boolean",
              value: { version: 1, json_attempts: [{ mode: "fresh", outcome: "failed", [key]: value }] } }))));
      } else if (name.endsWith("_transfer_flow_diagnostics.sql")) {
        checks += await require("./check-transfer-flow-diagnostics-db.js").checkTransferFlowDiagnostics(db, sql);
      } else if (name.endsWith("_nvidia_large_summary_model.sql")) {
        checks += await require("./check-nvidia-large-model-db.js").checkNvidiaLargeModel(db, sql);
      } else if (name.endsWith("_large_summary_request_checkpoints.sql")) {
        checks += await require("./check-large-summary-checkpoints-db.js").checkLargeSummaryCheckpoints(db, sql);
      } else if (name.endsWith("_paste_editor_diagnostics.sql")) {
        checks += await require("./check-paste-editor-diagnostics-db.js").checkPasteEditorDiagnostics(db, sql);
      } else if (name.endsWith("_paste_insertion_diagnostics.sql")) {
        checks += await require("./check-paste-diagnostics-db.js").checkPasteDiagnostics(db, sql, ["insertion_blocked_reason"]);
      } else if (name.endsWith("_paste_page_state.sql")) {
        checks += await require("./check-paste-diagnostics-db.js").checkPasteDiagnostics(db, sql,
          ["destination_loading", "destination_error_prompt", "destination_challenge_prompt"]);
      } else if (name.endsWith("_paste_retention_diagnostics.sql")) {
        checks += await require("./check-paste-retention-db.js").checkPasteRetention(db, sql);
      } else if (name.endsWith("_rejected_capture_character_count.sql")) {
        checks += await require("./check-rejected-capture-count-db.js").checkRejectedCaptureCount(db, sql);
      } else if (/_provider_(safe_errors|error_identity|failure_details|large_steps|route_skips)\.sql$/.test(name)
        || name.endsWith("_three_million_provider_input.sql") || name.endsWith("_summary_models.sql")
        || name.endsWith("_provider_expanded_single_timeout.sql")) {
        checks += await require("./check-provider-logging-db.js").checkProviderLogging(db, sql);
      } else if (name.endsWith("_manual_copy_cancellation_reason.sql")) {
        checks += await require("./check-manual-copy-cancellation-db.js").checkManualCopyCancellation(db, sql);
      } else if (name.endsWith("_preserve_older_stage_recovery_events.sql")) {
        // Exercise Windows input here, after the replay loop normalizes SQL to LF.
        const windowsSql = sql.replace(/\n/g, "\r\n");
        checks += await require("./check-manual-copy-cancellation-db.js").checkOlderStageRecovery(db, windowsSql);
      } else if (name.endsWith("_summary_request_checkpoints.sql")) {
        checks += await require("./check-summary-request-db.js").checkSummaryRequest(db,sql);
      } else if (name.endsWith("_multipart_server_checkpoints.sql")) {
        checks += await require("./check-multipart-server-db").checkMultipartServer(db,sql);
      } else if (name.endsWith("_request_location_diagnostics.sql")) {
        checks += await require("./check-request-location-db.js").checkRequestLocation(db, sql);
      } else if (name.endsWith("_traffic_diagnostics.sql")) {
        await db.exec(sql);
        checks += await require("./check-traffic-db.js").checkTraffic(db);
      } else if (name.endsWith("_summary_tracking.sql")) {
        const { summaryTrackingFields } = require("./diagnostics-history");
        const { schema } = require("../extension/transfer-diagnostics");
        const rules = async () => JSON.parse((await one("select pg_get_functiondef('public.is_valid_client_transfer_diagnostics(jsonb,integer)'::regprocedure) value"))
          .value.match(/rules constant jsonb := '([^']+)'::jsonb/)[1]);
        const before = await rules();
        await db.exec(sql);
        equal(await rules(), { ...before, ...Object.fromEntries(summaryTrackingFields.map(key => [key, schema[key]])) });
        const samples = [{ label: "legacy", value: { version: 1, summary_chars: 1200 }, expected: true }];
        for (const key of summaryTrackingFields) {
          const rule = schema[key];
          const allowed = rule.values || [rule.min || 0, rule.max];
          const invalid = rule.values ? ["private text"] : [-1, 1.5, rule.max + 1, (rule.min || 0) - 1];
          for (const value of [...allowed, ...invalid, null]) {
            samples.push({ label: key, value: { version: 1, [key]: value }, expected: allowed.includes(value) });
          }
        }
        checks += await require("./check-diagnostics-samples").checkDiagnosticsSamples(db, samples);
      } else await db.exec(sql);
    }
    const transfer = await one("select * from public.transfers where status='succeeded' limit 1");
    equal(transfer.follow_up_count, null);
    const recordCount = (count, installId = transfer.install_id, destination = transfer.destination_platform) =>
      db.query("select public.record_follow_up_count($1,$2,$3,$4)", [transfer.attempt_id, installId, destination, count]);
    for (const role of ["anon", "authenticated"]) {
      await rejectsCode(() => asRole(role, () => recordCount(1)), "42501");
    }
    const readTransfer = () => one("select * from public.transfers where attempt_id=$1", [transfer.attempt_id]);
    await asRole("service_role", () => recordCount(0));
    equal(await readTransfer(), { ...transfer, follow_up_count: 0 });
    for (const count of [5, 12, 12, 3]) await asRole("service_role", () => recordCount(count));
    await rejectsCode(() => recordCount(99, "unrelated"), "PT503");
    await rejectsCode(() => recordCount(99, transfer.install_id, "unrelated"), "PT503");
    await rejectsCode(() => asRole("service_role", () => db.query(
      "select public.record_follow_up_count($1,$2,$3,5)", [id(975310), transfer.install_id, transfer.destination_platform])), "PT503");
    await rejectsCode(() => recordCount(-1), "23514");
    equal(await readTransfer(), { ...transfer, follow_up_count: 12 });
    const feedbackInstall = id(979999);
    const eligible = n => asRole("service_role", async () =>
      (await one("select public.can_rate_summary($1,$2) eligible", [id(n), feedbackInstall])).eligible);
    await event(979990, { installId: feedbackInstall, status: "failed" });
    equal(await eligible(979990), false);
    await event(979991, { installId: feedbackInstall });
    const rate = (rating, attempt = 979991, install = feedbackInstall, role = "service_role") => asRole(role, () =>
      db.query("select public.record_summary_feedback($1,$2,$3)", [id(attempt), install, rating]));
    await rejectsCode(() => rate(3), "22023");
    const feedbackUser = () => one("select * from public.users where install_id=$1", [feedbackInstall]);
    const beforeApproval = await feedbackUser();
    equal(await eligible(979991), true);
    equal(await eligible(979991), true);
    equal(await feedbackUser(), beforeApproval);
    await event(979992, { installId: feedbackInstall });
    equal(await eligible(979992), false);
    equal(await eligible(979991), false);
    for (const role of ["anon", "authenticated"]) {
      await rejectsCode(() => rate(5, 979991, feedbackInstall, role), "42501");
      await rejectsCode(() => asRole(role, () => db.query("select * from public.summary_feedback")), "42501");
    }
    await rejectsCode(() => rate(5, 979991, "another-install"), "22023");
    // A later success must not take the slot before the approved rating arrives.
    await rejectsCode(() => rate(2, 979992), "22023");
    for (const bad of [0, 6]) await rejectsCode(() => rate(bad), "23514");
    await rate(4);
    await rate(4);
    await rejectsCode(() => rate(1), "23514");
    equal(await one("select * from public.summary_feedback"), {
      user_no: beforeApproval.user_no, attempt_id: id(979991), rating: 4, reasons: null
    });
    const reasonsInstall = id(979993);
    await event(979994, { installId: reasonsInstall });
    const choices = (reasons, rating = 2, role = "service_role") => asRole(role, () =>
      db.query("select public.record_summary_reasons($1,$2,$3,$4)", [id(979994), reasonsInstall, rating, reasons]));
    await rejectsCode(() => choices(["other"]), "22023");
    await asRole("service_role", () => db.query("select public.can_rate_summary($1,$2)", [id(979994), reasonsInstall]));
    for (const role of ["anon", "authenticated"]) await rejectsCode(() => choices(["other"], 2, role), "42501");
    for (const invalid of [[], ["private"], ["other","other"], [null], null])
      await rejectsCode(() => choices(invalid), "23514");
    await rejectsCode(() => choices(["other"], 4), "23514");
    const readChoice = () => one("select rating, reasons from public.summary_feedback where attempt_id=$1", [id(979994)]);
    equal(await readChoice(), undefined);
    await rate(2, 979994, reasonsInstall);
    equal(await readChoice(), { rating: 2, reasons: null });
    await choices(["progress", "incorrect"]);
    await choices(["incorrect", "progress"]);
    await rejectsCode(() => choices(["other"]), "23514");
    await rejectsCode(() => choices(["progress"], 1), "23514");
    await rate(2, 979994, reasonsInstall);
    equal(await readChoice(), { rating: 2, reasons: ["incorrect", "progress"] });
    const providerDefinition = (await one("select pg_get_functiondef('public.is_valid_provider_failure(jsonb)'::regprocedure) value")).value;
    const providerRules = JSON.parse(providerDefinition.match(/rules constant jsonb := '([^']+)'::jsonb/)[1]);
    const expectedProviderRules = structuredClone(require("../supabase/functions/_shared/provider-failure").schema);
    // The historical migration appended NVIDIA; enum order has no meaning.
    providerRules.model.values.sort(); expectedProviderRules.model.values.sort();
    equal(providerRules, expectedProviderRules);
    checks += await require("./check-served-model-db.js").checkStoreModelReceipts(db);
    // Notice edits are data-only, private, bounded and isolated from counters.
    const noticeUser = (await one("select user_no from public.users order by user_no limit 1")).user_no;
    const usersBeforeNotice = (await db.query("select to_jsonb(u) as row from public.users u order by user_no")).rows;
    const upsertNotice = message => db.query(`insert into public.user_notices(user_no,message) values ($1,$2)
      on conflict (user_no) do update set message=excluded.message`, [noticeUser, message]);
    await upsertNotice("First message");
    await upsertNotice("Updated message");
    equal((await db.query("select * from public.user_notices")).rows, [{ user_no: noticeUser, message: "Updated message" }]);
    for (const message of ["", " \n\t", "x".repeat(1001), "🙂".repeat(501)])
      await rejectsCode(() => upsertNotice(message), "23514");
    await upsertNotice("🙂".repeat(500));
    await rejectsCode(() => db.query("insert into public.user_notices values (9223372036854775807,'Unknown user')"), "23503");
    for (const role of ["anon", "authenticated"])
      await asRole(role, () => rejectsCode(() => db.query("select * from public.user_notices"), "42501"));
    await asRole("service_role", async () => {
      equal((await one("select message from public.user_notices where user_no=$1", [noticeUser])).message, "🙂".repeat(500));
      await rejectsCode(() => upsertNotice("Not allowed"), "42501");
    });
    equal((await db.query("select to_jsonb(u) as row from public.users u order by user_no")).rows, usersBeforeNotice);
    equal((await one("select relrowsecurity from pg_class where oid='public.user_notices'::regclass")).relrowsecurity, true);
    // An existing notice request records only a coarse date, no activity history.
    const noticeInstall = (await one("select install_id from public.users where user_no=$1", [noticeUser])).install_id;
    const observedDay = (await one("select (now() at time zone 'Asia/Kolkata')::date::text as day")).day;
    const noticeLookup = (key, includeMessage = true, role = "service_role") => asRole(role, async () =>
      (await one("select public.lookup_user_notice($1,$2) as value", [key, includeMessage])).value);
    const lastSeen = () => one("select last_seen_on::text as day,xmin::text as revision from public.users where user_no=$1", [noticeUser]);
    equal((await lastSeen()).day, null); // no backfill
    equal(await noticeLookup(noticeInstall, false), { userNumber: Number(noticeUser) });
    equal((await lastSeen()).day, null); // dismissal is not a presence check
    equal(await noticeLookup("00000000-0000-4000-8000-000000000001"), {userNumber:null,message:null});
    equal((await db.query("select to_jsonb(u) as row from public.users u order by user_no")).rows, usersBeforeNotice);
    equal(await noticeLookup(noticeInstall), { userNumber: Number(noticeUser), message: "🙂".repeat(500) });
    const firstSeen = await lastSeen();
    equal(firstSeen.day, observedDay);
    equal(await noticeLookup(noticeInstall), { userNumber: Number(noticeUser), message: "🙂".repeat(500) });
    equal(await lastSeen(), firstSeen); // no same-day row write
    await db.query("update public.users set last_seen_on=(now() at time zone 'Asia/Kolkata')::date-1 where user_no=$1", [noticeUser]);
    await noticeLookup(noticeInstall);
    equal((await lastSeen()).day, observedDay);
    // An unexpected optional presence-write failure must not break notices.
    await db.query("update public.users set last_seen_on=(now() at time zone 'Asia/Kolkata')::date-1 where user_no=$1", [noticeUser]);
    const previousSeen = await lastSeen();
    await db.exec(`create function public.test_reject_last_seen() returns trigger language plpgsql as $$
      begin raise exception 'simulated write failure'; end; $$;
      create trigger test_reject_last_seen before update of last_seen_on on public.users
      for each row execute function public.test_reject_last_seen();`);
    try {
      equal(await noticeLookup(noticeInstall), { userNumber: Number(noticeUser), message: "🙂".repeat(500) });
      equal(await lastSeen(), previousSeen);
    } finally {
      await db.exec("drop trigger test_reject_last_seen on public.users; drop function public.test_reject_last_seen();");
    }
    await noticeLookup(noticeInstall);
    equal((await lastSeen()).day, observedDay);
    const withoutDate = rows => rows.map(({row}) => {const {last_seen_on,...remaining}=row; return remaining;});
    equal(withoutDate((await db.query("select to_jsonb(u) as row from public.users u order by user_no")).rows), withoutDate(usersBeforeNotice));
    const otherInstall = (await one("select install_id from public.users where user_no<>$1 order by user_no limit 1", [noticeUser])).install_id;
    const other = await one("select user_no from public.users where install_id=$1", [otherInstall]);
    equal(await noticeLookup(otherInstall), {userNumber:Number(other.user_no),message:null});
    equal((await one("select last_seen_on::text as day from public.users where install_id=$1", [otherInstall])).day, observedDay);
    for (const role of ["anon", "authenticated"]) {
      await rejectsCode(() => noticeLookup(noticeInstall,true,role), "42501");
      await asRole(role, () => rejectsCode(() => db.query("select last_seen_on from public.users"), "42501"));
    }
    checks += await require("./check-targeted-feedback-db.js").checkTargetedFeedback(db);
    checks += await require("./check-transfer-outcomes-report-db.js").checkTransferOutcomesReport(db);
    // One default restore at the complete current schema covers file-size
    // reasons and provider evidence together, including the later validators.
    // Backup JSON tooling may reorder nested object keys; array order and all
    // values must still survive the real restore and retained-row comparison.
    const reverseObjectKeys = value => Array.isArray(value) ? value.map(reverseObjectKeys)
      : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().reverse()
        .map(key => [key, reverseObjectKeys(value[key])])) : value;
    const restored = await checkSnapshot({
      transfers: (await db.query("select to_jsonb(t) as row from public.transfers t")).rows.map(value => reverseObjectKeys(value.row)),
      users: (await db.query("select to_jsonb(u) as row from public.users u")).rows.map(value => value.row),
      user_notices: (await db.query("select to_jsonb(n) as row from public.user_notices n")).rows.map(value => value.row),
      summary_feedback: (await db.query("select * from public.summary_feedback")).rows,
      feedback_questions: (await db.query("select to_jsonb(q) as row from public.feedback_questions q")).rows.map(value => value.row),
      feedback_replies: (await db.query("select to_jsonb(r) as row from public.feedback_replies r")).rows.map(value => value.row),
      migrations: appliedMigrations,
      users_sequence: await one("select last_value::text,is_called from public.users_user_no_seq")
    });
    equal(restored.originalValuesPreserved, true);
    equal(restored.summaryFeedback, 2);
    equal(restored.feedbackQuestions, 2);
    equal(restored.feedbackReplies, 3);
    console.log(`PASS: ${names.length} real migrations replayed; ${checks} database correctness, data preservation, attribution and privilege checks.`);
    console.log(`Per-install default plan: ${JSON.stringify(plan.rows[0]["QUERY PLAN"][0].Plan["Node Type"])}; retained composite index verified.`);
    console.log("Local pg_cron catalog shim: scheduled SQL tested; hosted scheduling and concurrent sessions require deployment verification.");
  } finally { await db.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
