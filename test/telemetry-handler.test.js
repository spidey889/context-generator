const assert = require("node:assert/strict");
const test = require("node:test");
const { clockTest } = require("./helpers/clock");
const relay = require("../api/telemetry.js");
const { consumeTelemetryRateLimit, resetTelemetryRateLimitForTests } = require("../api/telemetry-rate-limit.js");
const RELAY_KEY = "test-only-private-relay-0123456789abcdef";
const SIGNING_KEY = "test-only-signing-key-0123456789abcdef";
const payload = changes => ({
  attempt_id: "11111111-1111-4111-8111-111111111111", install_id: "22222222-2222-4222-8222-222222222222",
  attempted_at: "2026-10-02T00:00:00.000Z", source_platform: "claude", destination_platform: "chatgpt",
  character_count: 50, status: "succeeded", last_stage: "completed", failure_reason: null, extension_version: "1.4.6", ...changes
});

async function edgeHarness({ error = null, throwRpc = false, stallRpc = false, env = {}, bodyTimeoutMs = 1000, rpcTimeoutMs = 4000, feedbackCheck, lookup } = {}) {
  const { createTelemetryHandler } = await import("../supabase/functions/transfer-telemetry/handler.mjs");
  const calls = [], logs = [];
  const config = { TELEMETRY_RELAY_SECRET: RELAY_KEY, TELEMETRY_SIGNING_KEY: SIGNING_KEY, SUPABASE_URL: "https://example.invalid", SUPABASE_SERVICE_ROLE_KEY: "server-only-test-key", ...env };
  const handler = createTelemetryHandler({
    getEnv: name => config[name], bodyTimeoutMs, rpcTimeoutMs,
    log: (...args) => logs.push(args),
    createClient: (_url, _key, options) => ({ rpc: async (name, args) => {
      calls.push({ name, args, options });
      if (stallRpc) return new Promise(() => {});
      if (throwRpc) throw new Error("PRIVATE_ERROR_BODY");
      if (name === "can_rate_summary" && feedbackCheck) return feedbackCheck(args);
      return { error, data: name === "can_rate_summary" };
    }, from(table) {
      const filters = {};
      let columns;
      const query = {
        select(value) { columns = value; return query; },
        eq(name, value) { filters[name] = value; return query; },
        async maybeSingle() { return lookup ? lookup(table, columns, filters) : { data: null, error: null }; }
      };
      return query;
    } })
  });
  return { calls, logs, handler, send: (body = payload(), headers = {}) => handler(new Request("https://example.invalid/telemetry", {
    method: "POST", headers: { "x-cap-context-relay": RELAY_KEY, "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body)
  })) };
}

function response() {
  return { headers: {}, setHeader(name, value) { this.headers[name.toLowerCase()] = value; }, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; }, end() { return this; } };
}

function relayEnv(t) {
  const values = { SUPABASE_TELEMETRY_FUNCTION_URL: "https://example.invalid/telemetry", SUPABASE_TELEMETRY_PUBLISHABLE_KEY: "public-key", TELEMETRY_RELAY_SECRET: RELAY_KEY,
    KV_REST_API_URL: undefined, KV_REST_API_TOKEN: undefined, UPSTASH_REDIS_REST_URL: undefined, UPSTASH_REDIS_REST_TOKEN: undefined };
  const previous = Object.fromEntries(Object.keys(values).map(name => [name, process.env[name]]));
  const originalFetch = global.fetch, originalWarn = console.warn;
  for (const [name, value] of Object.entries(values)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  resetTelemetryRateLimitForTests();
  console.warn = () => {};
  t.after(() => {
    global.fetch = originalFetch; console.warn = originalWarn; resetTelemetryRateLimitForTests();
    for (const [name, value] of Object.entries(previous)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  });
}

test("relay and Edge accept shipped versions and reject text suffixes before forwarding or writing", async t => {
  relayEnv(t);
  const edge = await edgeHarness();
  let forwarded = 0;
  global.fetch = async (_url, options) => {
    forwarded++;
    return edge.send(options.body);
  };
  const headers = { "content-type": "application/json", "x-cap-context-client": "cap-context-extension/1" };
  for (const version of ["1.4.38", "40", require("../extension/manifest.json").version]) {
    const res = response();
    await relay({ method: "POST", headers, body: payload({ extension_version: version }) }, res);
    assert.equal(res.code, 204, version);
    assert.equal(edge.calls.at(-1).args.p_extension_version, version);
  }
  for (const version of ["1.2.3+synthetic-chat-words", "40.0.1-private", "40+text", "41", "1.2", "1.2.3.4",
    "01.2.3", "1.2.65536", "0.0.0", 40]) {
    const body = payload({ extension_version: version });
    const res = response();
    await relay({ method: "POST", headers, body }, res);
    assert.equal(res.code, 400, String(version));
    assert.equal((await edge.send(body)).status, 400, String(version));
  }
  assert.equal(forwarded, 3);
  assert.equal(edge.calls.length, 3);
});

test("public Supabase credentials cannot reach the privileged writer", async () => {
  const edge = await edgeHarness();
  const response = await edge.send(payload(), { apikey: "public-key", "x-cap-context-relay": "" });
  assert.equal(response.status, 401);
  assert.equal(edge.calls.length, 0);
  const missing = await edgeHarness({ env: { TELEMETRY_RELAY_SECRET: undefined } });
  assert.equal((await missing.send()).status, 503);
  assert.equal(missing.calls.length, 0);
});

clockTest("Edge bounds streamed UTF-8 bytes and body time before SQL", async () => {
  const edge = await edgeHarness({ bodyTimeoutMs: 15 });
  assert.equal((await edge.send("{}", { "content-length": "9999999" })).status, 413);
  assert.equal((await edge.send(JSON.stringify({ value: "🙂".repeat(7000) }))).status, 413);
  assert.equal((await edge.send("{")).status, 400);
  assert.equal((await edge.send(payload(), { "content-type": "text/plain" })).status, 415);
  let cancelled = false;
  const stream = new ReadableStream({ pull() { return new Promise(() => {}); }, cancel() { cancelled = true; } });
  const result = await edge.handler(new Request("https://example.invalid/telemetry", { method: "POST", duplex: "half", headers: { "x-cap-context-relay": RELAY_KEY, "content-type": "application/json" }, body: stream }));
  assert.equal(result.status, 408);
  assert.equal(cancelled, true);
  assert.equal(edge.calls.length, 0);
});

clockTest("Edge SQL failures have safe permanent/configuration/transient classification", async () => {
  for (const [error, status, code] of [[{ code: "22023", message: "PRIVATE_BODY" }, 422, "attempt_identity_mismatch"],
    [{ code: "23514", details: "PRIVATE_BODY" }, 422, "invalid_payload"], [{ code: "42501" }, 503, "telemetry_unavailable"],
    [{ code: "PGRST202" }, 503, "telemetry_unavailable"], [{ code: "08006", message: "PRIVATE_BODY" }, 503, "telemetry_upstream_unavailable"]]) {
    const edge = await edgeHarness({ error });
    const res = await edge.send();
    assert.equal(res.status, status);
    const body = await res.text();
    assert.equal(JSON.parse(body).code, code);
    assert.doesNotMatch(body + JSON.stringify(edge.logs), /PRIVATE_BODY|test-only|server-only/);
  }
  for (const options of [{ throwRpc: true }, { stallRpc: true, rpcTimeoutMs: 15 }]) {
    const edge = await edgeHarness(options);
    const res = await edge.send();
    assert.equal(res.status, 503);
    assert.equal((await res.json()).code, "telemetry_upstream_unavailable");
    assert.doesNotMatch(JSON.stringify(edge.logs), /PRIVATE_ERROR_BODY/);
  }
});

test("relay preserves permanent payload failures and retries configuration/network failures without leaking bodies", async t => {
  relayEnv(t);
  const request = { method: "POST", headers: { "content-type": "application/json", "x-cap-context-client": "cap-context-extension/1" }, body: payload() };
  for (const [status, code, expectedStatus, expectedCode] of [[422, "attempt_identity_mismatch", 422, "attempt_identity_mismatch"],
    [422, "invalid_summary_proof", 422, "invalid_summary_proof"], [413, "request_too_large", 413, "request_too_large"],
    [401, "relay_not_authorized", 503, "telemetry_unavailable"], [503, "telemetry_unavailable", 503, "telemetry_unavailable"],
    [503, "telemetry_upstream_unavailable", 503, "telemetry_upstream_unavailable"], [400, "PRIVATE_CODE", 503, "telemetry_upstream_unavailable"],
    [500, "", 503, "telemetry_upstream_unavailable"]]) {
    global.fetch = async () => new Response(JSON.stringify({ code, error: "PRIVATE_BODY" }), { status });
    const res = response(); await relay(request, res);
    assert.equal(res.code, expectedStatus); assert.equal(res.body.code, expectedCode);
    assert.doesNotMatch(JSON.stringify(res.body), /PRIVATE_BODY|PRIVATE_CODE/);
  }
  global.fetch = async () => { throw new Error("PRIVATE_BODY"); };
  const offline = response(); await relay(request, offline);
  assert.equal(offline.body.code, "telemetry_upstream_unavailable");
  global.fetch = async () => new Response("{}", { status: 429, headers: { "retry-after": "90" } });
  const throttled = response(); await relay(request, throttled);
  assert.equal(throttled.code, 429); assert.equal(throttled.headers["retry-after"], "90");
});

clockTest("relay logs only bounded rejection evidence for admitted transfer reports", async t => {
  relayEnv(t);
  const logs = [], forwarded = [];
  console.warn = (...args) => logs.push(args);
  const headers = { "content-type": "application/json", "x-cap-context-client": "cap-context-extension/1" };
  const body = payload({ summary_proof: "a".repeat(64) });
  const request = { method: "POST", headers, body };
  const send = async req => { const res = response(); await relay(req, res); return res.code; };

  for (const [status, code] of [[422, "invalid_summary_proof"], [422, "attempt_identity_mismatch"],
    [400, "invalid_payload"], [413, "request_too_large"], [415, "unsupported_content_type"]]) {
    global.fetch = async (_url, options) => {
      forwarded.push(options);
      return new Response(JSON.stringify({ code, error: "PRIVATE_RESPONSE_BODY" }), { status });
    };
    assert.equal(await send(request), status);
    assert.deepEqual(logs.at(-1), ["cap_context_telemetry", { reason: "transfer_report_rejected",
      component: "supabase", code, httpStatus: status, attemptId: body.attempt_id }]);
  }
  assert.equal(logs.length, 5);
  assert.doesNotMatch(JSON.stringify(logs), new RegExp(body.install_id + "|" + body.summary_proof + "|PRIVATE_RESPONSE_BODY"));
  // Neither malformed requests nor non-transfer reports gain a correlated warning.
  assert.equal(await send({ ...request, body: { ...body, unexpected: "PRIVATE_FIELD" } }), 400);
  assert.equal(await send({ ...request, body: { attempt_id: body.attempt_id, install_id: body.install_id, rating: 2 } }), 415);
  assert.equal(logs.length, 5);
  global.fetch = async () => new Response(JSON.stringify({ code: "PRIVATE_RESPONSE_CODE" }), { status: 422 });
  assert.equal(await send(request), 503);
  assert.equal(logs.length, 6);
  assert.doesNotMatch(JSON.stringify(logs), /PRIVATE_RESPONSE_CODE|PRIVATE_FIELD/);
  global.fetch = async () => new Response(null, { status: 204 });
  assert.equal(await send(request), 204);
  assert.equal(logs.length, 6, "A healthy transfer adds no rejection log.");
  // Eight admitted requests above (five transfers, rating, unknown rejection, success)
  // must still consume the existing 180-request installation budget.
  for (let i = 8; i < 180; i++) assert.equal((await consumeTelemetryRateLimit(request, body)).allowed, true);
  global.fetch = async () => assert.fail("Rate-limited traffic must not reach Edge.");
  assert.equal(await send(request), 429);
  assert.equal(logs.length, 6);
  assert.equal(forwarded.length, 6);
});

test("relay requires the database writer's explicit acknowledgement and refuses redirects", async t => {
  relayEnv(t);
  const request = { method: "POST", headers: { "content-type": "application/json", "x-cap-context-client": "cap-context-extension/1" }, body: payload() };
  for (const status of [200, 202, 204]) {
    let options;
    global.fetch = async (_url, input) => { options = input; return new Response(null, { status }); };
    const res = response();
    await relay(request, res);
    assert.equal(options.redirect, "error");
    assert.equal(res.code, status === 204 ? 204 : 503);
  }
});

clockTest("relay times out both stalled headers and stalled error bodies before the worker deadline", async t => {
  relayEnv(t);
  for (const stalledBody of [false, true]) {
    const startedAt = Date.now();
    let signal;
    global.fetch = async (_url, options) => {
      signal = options.signal;
      if (!stalledBody) return new Promise(() => {});
      return new Response(new ReadableStream({ pull() { return new Promise(() => {}); } }), { status: 503 });
    };
    const res = response();
    await relay({ method: "POST", headers: { "content-type": "application/json", "x-cap-context-client": "cap-context-extension/1" }, body: payload() }, res);
    assert.equal(res.code, 503); assert.equal(res.body.code, "telemetry_upstream_unavailable"); assert.equal(signal.aborted, true);
    assert.equal(Date.now() - startedAt, 5000, "Exercise the real relay timeout in simulated time.");
  }
});

test("only the relay can attach traffic flags, and no raw origin reaches Edge", async t => {
  relayEnv(t);
  const edge = await edgeHarness();
  const forwarded = [];
  global.fetch = async (url, options) => {
    forwarded.push(JSON.stringify(options));
    return edge.handler(new Request(url, options));
  };
  const send = async (origin, body = payload()) => {
    const res = response();
    await relay({ method: "POST", body, headers: { "content-type": "application/json",
      "x-cap-context-client": "cap-context-extension/1", "x-cap-traffic": "global_summary_spike", origin } }, res);
    return res.code;
  };
  for (const origin of ["chrome-extension://lpkaciijlhckkdhbgidbjfkldigghnjf", "moz-extension://abcd-1234", "", "null"]) {
    assert.equal(await send(origin), 204);
    assert.equal(edge.calls.at(-1).args.p_diagnostics.traffic, undefined);
  }
  const unpacked = "chrome-extension://" + "a".repeat(32);
  assert.equal(await send(unpacked), 204);
  assert.deepEqual(edge.calls.at(-1).args.p_diagnostics.traffic, { other_chrome: true });
  assert.ok(forwarded.every(request => !request.includes(unpacked) && !request.includes("global_summary_spike")));
  assert.equal(await send(unpacked, payload({ diagnostics: { version: 1, traffic: { other_chrome: true } } })), 400);
  const result = await edge.send(payload(), { "x-cap-traffic": "global_summary_spike,unexpected,install_telemetry_spike" });
  assert.equal(result.status, 204);
  assert.deepEqual(edge.calls.at(-1).args.p_diagnostics.traffic, { global_summary_spike: true, install_telemetry_spike: true });
});

test("distributed limiter is atomic across invocation state, hashes identifiers and expires every budget", async () => {
  const counts = new Map(), commands = [];
  const env = { KV_REST_API_URL: "https://example.invalid/redis", KV_REST_API_TOKEN: "test-private-redis-key", TELEMETRY_RELAY_SECRET: RELAY_KEY };
  const fetchImpl = async (_url, options) => {
    const command = JSON.parse(options.body); commands.push(command);
    assert.equal(command[0], "EVAL");
    const count = command[2], keys = command.slice(3, 3 + count), args = command.slice(3 + count);
    for (let i = 0; i < count; i++) {
      if ((counts.get(keys[i]) || 0) >= Number(args[i * 3])) return Response.json({ result: [0, args[i * 3 + 2]] });
      assert.ok(args[i * 3 + 1] > 0 && args[i * 3 + 1] <= 86402);
    }
    for (const key of keys) counts.set(key, (counts.get(key) || 0) + 1);
    return Response.json({ result: [1, 0] });
  };
  const req = { headers: { "x-vercel-forwarded-for": "203.0.113.7", "x-forwarded-for": "attacker-spoof" } };
  for (let i = 0; i < 180; i++) {
    resetTelemetryRateLimitForTests();
    assert.equal((await consumeTelemetryRateLimit(req, payload(), { env, now: 1000, fetchImpl })).allowed, true);
  }
  const blocked = await consumeTelemetryRateLimit(req, payload(), { env, now: 1000, fetchImpl });
  assert.equal(blocked.allowed, false); assert.equal(blocked.tracking, "shared"); assert.equal(blocked.retryAfterSeconds, 59);
  assert.doesNotMatch(JSON.stringify(commands), /203\.0\.113\.7|attacker-spoof|22222222-2222|test-private-redis-key/);
  assert.equal((await consumeTelemetryRateLimit(req, payload(), { env, now: 61000, fetchImpl })).allowed, true);
  const command = commands.at(-1), count = command[2], keys = command.slice(3, 3 + count), args = command.slice(3 + count);
  assert.equal(keys.length, 7);
  assert.equal(args[5 * 3], 60000); assert.equal(args[6 * 3], 200000);
  counts.set(keys[5], 60000);
  const before = new Map(counts);
  assert.equal((await consumeTelemetryRateLimit(req, payload(), { env, now: 61000, fetchImpl })).allowed, false);
  assert.deepEqual(counts, before, "a rejected global budget cannot consume any installation or IP budget");
  counts.set(keys[5], 0); counts.set(keys[6], 200000);
  const daily = await consumeTelemetryRateLimit(req, payload(), { env, now: 61000, fetchImpl });
  assert.equal(daily.allowed, false); assert.equal(daily.retryAfterSeconds, 86339);
});

clockTest("Redis failures/timeouts fall back to bounded local limits without losing all telemetry", async () => {
  resetTelemetryRateLimitForTests();
  const logs = [], env = { KV_REST_API_URL: "https://example.invalid/redis", KV_REST_API_TOKEN: "private" };
  const options = { env, now: 1000, fetchImpl: async () => { throw new Error("PRIVATE_STORE_ERROR"); }, log: (...args) => logs.push(args) };
  for (let i = 0; i < 180; i++) assert.equal((await consumeTelemetryRateLimit({}, payload(), options)).allowed, true);
  assert.equal((await consumeTelemetryRateLimit({}, payload(), options)).allowed, false);
  assert.equal(logs.length, 1); assert.doesNotMatch(JSON.stringify(logs), /PRIVATE_STORE_ERROR/);
  resetTelemetryRateLimitForTests();
  const timeout = await consumeTelemetryRateLimit({}, payload(), { ...options, timeoutMs: 10, fetchImpl: async () => new Promise(() => {}) });
  assert.equal(timeout.allowed, true); assert.equal(timeout.tracking, "local");
  resetTelemetryRateLimitForTests();
});

test("follow-up totals use a closed payload and only the count RPC", async t => {
  relayEnv(t);
  const edge = await edgeHarness();
  global.fetch = async (_, options) => edge.send(options.body);
  const headers = { "content-type": "application/json", "x-cap-context-client": "cap-context-extension/1" };
  const { attempt_id, install_id, destination_platform } = payload();
  const base = { attempt_id, install_id, destination_platform, follow_up_count: 0 };
  for (const n of [0, 5, 12]) {
    const res = response();
    await relay({ method: "POST", headers, body: { ...base, follow_up_count: n } }, res);
    assert.equal(res.code, 204);
    assert.equal(edge.calls.at(-1).name, "record_follow_up_count");
    assert.deepEqual(edge.calls.at(-1).args, { p_attempt_id: attempt_id, p_install_id: install_id,
      p_destination_platform: destination_platform, p_count: n });
  }
  for (const extra of [{ text: "private" }, { diagnostics: {} }, { status: "succeeded" },
    ...[-1, 2.5, "5", null, 2147483648].map(follow_up_count => ({ follow_up_count }))]) {
    const res = response(), body = { ...base, ...extra };
    await relay({ method: "POST", headers, body }, res);
    assert.equal(res.code, 400);
    assert.equal((await edge.send(body)).status, 400);
  }
  assert.equal(edge.calls.length, 3);
});

test("first success eligibility and closed feedback payload cross the private relay", async t => {
  relayEnv(t);
  const edge = await edgeHarness();
  global.fetch = async (_, options) => edge.send(options.body, Object.fromEntries(new Headers(options.headers)));
  const headers = { "content-type": "application/json", "x-cap-context-client": "cap-context-extension/1",
    "x-check-feedback": "1" };
  const { attempt_id, install_id } = payload();
  const result = response();
  await relay({ method: "POST", headers, body: payload() }, result);
  assert.equal(result.headers["x-summary-feedback"], "1");
  assert.equal(edge.calls.at(-1).name, "can_rate_summary");
  const base = { attempt_id, install_id, rating: 5 };
  const saved = response();
  await relay({ method: "POST", headers, body: base }, saved);
  assert.equal(saved.code, 204);
  assert.equal(edge.calls.at(-1).name, "record_summary_feedback");
  assert.deepEqual(edge.calls.at(-1).args, { p_attempt_id: attempt_id, p_install_id: install_id, p_rating: 5 });
  const detailed = { ...base, rating: 2, reasons: ["instructions", "other"] };
  const submitted = response();
  await relay({ method: "POST", headers, body: detailed }, submitted);
  assert.equal(submitted.code, 204);
  assert.equal(edge.calls.at(-1).name, "record_summary_reasons");
  assert.deepEqual(edge.calls.at(-1).args.p_reasons, detailed.reasons);
  for (const extra of [{ rating: 4 }, { text: "private" }, ...[[], ["other", "other"], ["free text"], null, "incorrect"].map(reasons => ({ reasons }))]) {
    const res = response(), body = { ...detailed, ...extra };
    await relay({ method: "POST", headers, body }, res);
    assert.equal(res.code, 400);
    assert.equal((await edge.send(body)).status, 400);
  }
  const conflict = await edgeHarness({ error: { code: "23514" } });
  global.fetch = async (_, options) => conflict.send(options.body, Object.fromEntries(new Headers(options.headers)));
  const rejected = response();
  await relay({ method: "POST", headers, body: { ...base, rating: 2 } }, rejected);
  assert.equal(rejected.code, 422);
  assert.equal(rejected.body.code, "invalid_payload");
  for (const extra of [{ text: "private" }, { user_no: 1 }, { diagnostics: {} }, { model: "local-direct" },
    ...[0, 6, 2.5, "5", null].map(rating => ({ rating }))]) {
    const res = response(), body = { ...base, ...extra };
    await relay({ method: "POST", headers, body }, res);
    assert.equal(res.code, 400);
    assert.equal((await edge.send(body)).status, 400);
  }
});


test("a delayed approval survives a missing terminal header and a later success", async t => {
  relayEnv(t);
  const { attempt_id, install_id } = payload();
  const first = payload();
  const check = { kind: "summary_feedback_check", attempt_id, install_id };
  let approved = false, laterSuccess = false, rated = false, unknown = false;
  const edge = await edgeHarness({
    feedbackCheck: async () => {
      if (unknown) return { error: { code: "fixture_unavailable" } };
      if (laterSuccess) return { data: false };
      await new Promise(resolve => setTimeout(resolve, 550));
      approved = true; // The database completed after the optional deadline.
      return { data: true };
    },
    lookup: (table, columns, filters) => {
      assert.equal(columns, "user_no", "recovery reads only the minimum identity");
      if (table === "transfers") {
        assert.deepEqual(filters, { attempt_id: filters.attempt_id, install_id: filters.install_id,
          status: "succeeded", summary_rating_eligible: true });
        return { data: approved && filters.attempt_id === attempt_id && filters.install_id === install_id ? { user_no: 49 } : null };
      }
      assert.equal(table, "summary_feedback");
      assert.deepEqual(filters, { user_no: 49 });
      return { data: rated ? { user_no: 49 } : null };
    }
  });
  const forwarded = [];
  global.fetch = async (_, options) => {
    forwarded.push(JSON.parse(options.body));
    return edge.send(options.body, Object.fromEntries(new Headers(options.headers)));
  };
  const headers = { "content-type": "application/json", "x-cap-context-client": "cap-context-extension/1", "x-check-feedback": "1" };
  const send = async body => { const res = response(); await relay({ method: "POST", headers, body }, res); return res; };
  const responseWithoutAck = await send(first);
  assert.equal(responseWithoutAck.code, 204);
  assert.equal(responseWithoutAck.headers["x-summary-feedback"], undefined);
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(approved, true);
  laterSuccess = true;
  const recovered = await send(check);
  assert.equal(recovered.code, 204);
  assert.equal(recovered.headers["x-summary-feedback"], "1");
  assert.equal(recovered.headers["access-control-expose-headers"], "X-Summary-Feedback");
  assert.deepEqual(forwarded.at(-1), check, "no location, diagnostics or transfer data on the lookup");
  assert.equal(edge.calls.filter(call => call.name === "record_transfer_event").length, 1);
  for (const alternate of [{ ...check, attempt_id: "33333333-3333-4333-8333-333333333333" },
    { ...check, install_id: "44444444-4444-4444-8444-444444444444" }]) {
    assert.equal((await send(alternate)).headers["x-summary-feedback"], "0", "never inherit another attempt's approval");
  }
  rated = true;
  assert.equal((await send(check)).headers["x-summary-feedback"], "0", "already-rated installation stays ineligible");
  unknown = true;
  assert.equal((await send(check)).headers["x-summary-feedback"], undefined, "a database error is NOT rejection");
  assert.equal((await send({ ...check, text: "not accepted" })).code, 400);
  assert.equal((await edge.send({ ...check, text: "not accepted" })).status, 400);
});
