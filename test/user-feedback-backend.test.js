const assert = require("node:assert/strict");
const test = require("node:test");
const { createHandler } = require("../backend/user-feedback");
const { validateRequest, validQuestion } = require("../supabase/functions/_shared/user-feedback");
const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const ID = "33333333-3333-4333-8333-333333333333";
const env = { SUPABASE_TELEMETRY_FUNCTION_URL: "https://example.invalid/relay",
  SUPABASE_TELEMETRY_PUBLISHABLE_KEY: "public-test-key", TELEMETRY_RELAY_SECRET: "private-test-relay-secret-0123456789abcdef",
  SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: "private-test-database-key" };
const question = { id: ID, question: "Synthetic question", options: ["One", "Two"], allow_text: true };
const answer = { install_id: A, event: "submit", feedback_id: ID, option_index: 0, text: "Synthetic answer" };
const skip = { install_id: A, event: "skip", feedback_id: ID };
const request = body => ({ method: "POST", headers: { "content-type": "application/json",
  "x-cap-context-client": "cap-context-extension/1" }, body });
const response = () => ({ headers: {}, setHeader(key, value) { this.headers[key.toLowerCase()] = value; },
  status(status) { this.code = status; return this; }, json(body) { this.body = body; return this; }, end() { return this; } });
const json = (status, data) => new Response(JSON.stringify(data), { status });
async function setup() {
  const { createTelemetryHandler } = await import("../supabase/functions/transfer-telemetry/handler.mjs");
  const calls = [], logs = [];
  let committed, error, rawReply;
  const log = (...args) => logs.push(args);
  const edge = createTelemetryHandler({ getEnv: name => env[name], log, createClient: () => ({
    rpc: async (name, args) => {
      calls.push([name, args]);
      if (error) return { error };
      if (rawReply !== undefined) return { data: rawReply };
      if (name === "get_pending_feedback") return { data: args.p_install_id === A && !committed ? question : null };
      assert.equal(name, "save_user_feedback");
      if (args.p_install_id !== A || args.p_question_id !== ID) return { data: "not_assigned" };
      if (args.p_option_index !== null && args.p_option_index >= question.options.length) return { data: "invalid" };
      if (committed && JSON.stringify(args) !== JSON.stringify(committed)) return { data: "conflict" };
      committed = args; return { data: "saved" };
    }
  }) });
  const relay = createHandler({ env, rateLimit: async () => ({ allowed: true }), log,
    fetchImpl: async (url, options) => edge(new Request(url, options)) });
  const run = async body => {
    const res = response(); await relay(request(body), res); return res;
  };
  return { run, edge, calls, logs, setError: value => { error = value; }, setRawReply: value => { rawReply = value; } };
}

test("feedback relay returns only the assigned pending question and responds through the same private relay", async () => {
  const { run, edge, calls } = await setup();
  const first = await run({ install_id: A });
  assert.equal(first.code, 200); assert.deepEqual(first.body, { feedback: question });
  assert.equal(first.headers["cache-control"], "no-store");
  assert.deepEqual((await run({ install_id: B })).body, { feedback: null });
  assert.equal((await run({ install_id: A, user_no: 2 })).code, 400);
  assert.deepEqual(calls, [
    ["get_pending_feedback", { p_install_id: A }], ["get_pending_feedback", { p_install_id: B }]
  ]);
  const unauthorized = await edge(new Request(env.SUPABASE_TELEMETRY_FUNCTION_URL, { method: "POST",
    headers: { "content-type": "application/json", "x-cap-context-relay": env.SUPABASE_TELEMETRY_PUBLISHABLE_KEY },
    body: JSON.stringify({ kind: "user_feedback", install_id: A }) }));
  assert.equal(unauthorized.status, 401);
  const rewrite = require("../vercel.json").rewrites.find(rule => rule.source === "/api/user-feedback");
  assert.deepEqual(rewrite, { source: "/api/user-feedback", destination: "/api/telemetry?cap_user_feedback=1" });
});

test("submit and skip acknowledge only the committed assignment, accept exact retries and refuse replacements", async () => {
  const a = await setup();
  assert.equal((await a.run({ ...answer, install_id: B })).code, 404);
  assert.equal((await a.run({ ...answer, option_index: 5 })).code, 400);
  assert.equal((await a.run(answer)).code, 204);
  assert.equal((await a.run(answer)).code, 204);
  assert.equal((await a.run({ ...answer, option_index: 1 })).code, 409);
  assert.deepEqual((await a.run({ install_id: A })).body, { feedback: null });
  const b = await setup();
  assert.equal((await b.run(skip)).code, 204);
  assert.equal((await b.run(skip)).code, 204);
  assert.equal((await b.run(answer)).code, 409);
  assert.doesNotMatch(JSON.stringify([...a.logs, ...b.logs]), /11111111|33333333|Synthetic|private-test/);
});

test("feedback validation supports wrapped long options, text-only prompts and strict request shapes", () => {
  assert.equal(validQuestion({ ...question, options: [], allow_text: false }), false);
  assert.equal(validQuestion({ ...question, options: [], allow_text: true }), true);
  assert.equal(validQuestion({ ...question, options: ["🙂".repeat(250)] }), true);
  assert.equal(validQuestion({ ...question, options: ["🙂".repeat(251)] }), false);
  assert.equal(validQuestion({ ...question, options: [""] }), false);
  assert.equal(validQuestion({ ...question, question: "\ud800" }), false);
  assert.equal(validateRequest({ ...answer, option_index: null, text: null }), null);
  assert.equal(validateRequest({ ...answer, option_index: null, text: "  " }), null);
  assert.equal(validateRequest({ ...answer, text: "a".repeat(1001) }), null);
  assert.equal(validateRequest({ ...answer, text: "\0" }), null);
  assert.equal(validateRequest({ ...answer, text: "\ud800" }), null);
  assert.deepEqual(validateRequest({ ...answer, text: "  hello  " }), { ...answer, text: "hello" });
  assert.equal(validateRequest({ ...skip, text: "not skip" }), null);
});

test("outages and older Edge versions leave feedback retryable and diagnostics contain only fixed codes", async () => {
  const a = await setup();
  a.setError({ code: "PGRST202", message: "Synthetic private database error" });
  assert.equal((await a.run(answer)).code, 503);
  assert.deepEqual(a.logs, [
    ["cap_context_user_feedback", { stage: "supabase", reason: "database_configuration" }],
    ["cap_context_user_feedback", { stage: "vercel", reason: "upstream_unavailable" }]
  ]);
  for (const fetchImpl of [
    async () => json(400, { code: "invalid_payload" }),
    async () => json(200, { feedback: { ...question, user_no: 1 } }),
    async () => { throw Error("Synthetic raw error"); }
  ]) {
    const logs = [];
    const handler = createHandler({ env, fetchImpl, rateLimit: async () => ({ allowed: true }), log: (...args) => logs.push(args) });
    const res = response(); await handler(request(answer), res);
    assert.equal(res.code, 503);
    assert.deepEqual(res.body, { code: "feedback_unavailable" });
    assert.doesNotMatch(JSON.stringify(logs), /Synthetic|11111111|private-test|user_no/);
  }
  const logs = [];
  const rateLimited = createHandler({ env, rateLimit: async () => ({ allowed: false, retryAfterSeconds: 60 }),
    fetchImpl: () => assert.fail("Rate limit must precede Edge"), log: (...args) => logs.push(args) });
  const res = response(); await rateLimited(request(answer), res);
  assert.equal(res.code, 429); assert.equal(res.headers["retry-after"], "60");
  assert.deepEqual(logs, [["cap_context_user_feedback", { stage: "vercel", reason: "rate_limited" }]]);
});
