const assert = require("node:assert/strict");
async function checkTargetedFeedback(db) {
  const users = (await db.query("select user_no, install_id from public.users order by user_no limit 3")).rows;
  assert.equal(users.length, 3);
  const [a,b,c] = users;
  const q1 = "40000000-0000-4000-8000-000000000001";
  const q2 = "40000000-0000-4000-8000-000000000002";
  let checks = 0;
  function equal(actual, expected) { assert.deepEqual(actual, expected); checks++; }
  async function reject(operation, code) { await assert.rejects(operation, error => error.code === code); checks++; }
  async function role(name, op) {
    await db.exec("set role " + name);
    try { return await op(); } finally { await db.exec("reset role"); }
  }
  const one = async (query, params=[]) => (await db.query(query,params)).rows[0];
  const before = (await db.query("select to_jsonb(u) from public.users u order by user_no")).rows;
  const add = (id,question,options,allow_text) => db.query(
    "insert into public.feedback_questions(id,question,options,allow_text) values($1,$2,$3,$4)", [id,question,options,allow_text]);
  const assign = (id,user,at) => db.query(
    "insert into public.feedback_replies(question_id,user_no,assigned_at) values($1,$2,$3)", [id,user,at]);
  await add(q1, "What happened?", ["A longer choice ".repeat(24), "Other"], false);
  await add(q2, "Tell us more 🙂", [], true);
  await reject(() => add("40000000-0000-4000-8000-000000000003", "Invalid", [], false), "23514");
  await reject(() => add("40000000-0000-4000-8000-000000000003", "Invalid", ["🙂".repeat(251)], true), "23514");
  await reject(() => db.query("update public.feedback_questions set question='Changed' where id=$1", [q1]), "23514");
  await assign(q1,a.user_no,"2026-12-01T00:00Z");
  await assign(q1,b.user_no,"2026-12-01T00:00Z");
  await assign(q2,a.user_no,"2026-12-02T00:00Z");
  await reject(() => assign(q1,9223372036854775807n,"2026-12-01T00:00Z"), "23503");
  const lookup = (install, as="service_role") => role(as, async () => (await one(
    "select public.get_pending_feedback($1) value", [install])).value);
  const save = (install,q,event,choice,text,as="service_role") => role(as, async () => (await one(
    "select public.save_user_feedback($1,$2,$3,$4,$5) value",[install,q,event,choice,text])).value);
  const first = await lookup(a.install_id);
  equal(first, { id:q1, question:"What happened?", options:["A longer choice ".repeat(24),"Other"], allow_text:false });
  equal(await lookup(a.install_id), first); // Fetching is not delivery/response.
  equal(await lookup(b.install_id), first);
  equal(await lookup(c.install_id), null);
  equal(await lookup("nonexistent"), null);
  equal(await save(c.install_id,q1,"submit",0,null), "not_assigned");
  equal(await save(a.install_id,q1,"submit",0,"cannot type"), "invalid");
  equal(await save(a.install_id,q1,"submit",2,null), "invalid");
  equal(await save(a.install_id,q1,"submit",null,null), "invalid");
  equal(await save(a.install_id,q1,"submit",1,null), "saved");
  const savedAt = (await one("select responded_at from public.feedback_replies where question_id=$1 and user_no=$2",[q1,a.user_no])).responded_at;
  equal(await save(a.install_id,q1,"submit",1,null), "saved");
  equal((await one("select responded_at from public.feedback_replies where question_id=$1 and user_no=$2",[q1,a.user_no])).responded_at, savedAt);
  equal(await save(a.install_id,q1,"skip",null,null), "conflict");
  equal((await lookup(a.install_id)).id, q2);
  equal(await lookup(b.install_id), first);
  equal(await save(a.install_id,q2,"submit",null,"Synthetic feedback"), "saved");
  equal(await lookup(a.install_id), null);
  equal(await save(b.install_id,q1,"skip",null,null), "saved");
  equal(await save(b.install_id,q1,"skip",null,null), "saved");
  equal(await lookup(b.install_id), null);
  for (const r of ["anon","authenticated"]) {
    await reject(() => lookup(a.install_id,r), "42501");
    await reject(() => save(a.install_id,q1,"skip",null,null,r), "42501");
    for (const table of ["feedback_questions","feedback_replies"])
      await reject(() => role(r, () => db.query("select * from public."+table)), "42501");
  }
  await reject(() => role("service_role", () => assign(q2,b.user_no,"2026-12-02T00:00Z")), "42501");
  equal((await db.query("select to_jsonb(u) from public.users u order by user_no")).rows, before);
  equal((await db.query("select count(*)::int as count from public.feedback_replies")).rows[0].count,3);
  return checks;
}
module.exports = { checkTargetedFeedback };
