const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const test = require("node:test");
const { clockTest } = require("./helpers/clock");
const handler = require("../api/summarize");
const { resetRequestSecurityForTests } = require("../api/request-security");
const summaryLimits = require("../extension/summary-request-limits");
const { getInitialSummaryMessages, getProviderRequestBody, getSummaryProfile } = handler.__test;
const secret = "single-large-test-secret-for-offline-proof";
const model = "nvidia/nemotron-3.5-super-vl:free";
const answer = "Retain the accepted design and keep all pending work in the staging checklist.";
const providerHosts = ["openrouter.ai", "tokenharbor.ai"];
const flatThreeMillion = " \r\nClaude conversation:\r\n\r\nUser: ".padEnd(2_999_977, "x") + "\r\nAssistant: still open";
assert.equal(flatThreeMillion.length, 3_000_000);

function configure(t, overrides = {}) {
  const values = {
    OPENROUTER_ENABLED: "true", OPENROUTER_DOTS_ENABLED: "true", OPENROUTER_MAIN_API_KEY: "offline-test",
    OPENROUTER_API_KEY: undefined, TOKENHARBOR_API_KEY: "offline-backup", TOKENHARBOR_BACKUP_API_KEY: undefined,
    OPENROUTER_QWEN_ENABLED: "true", OPENROUTER_GEMMA_ENABLED: "true",
    GEMINI_API_KEY: "unused-funded-key", SUMMARY_ROUTING_V2: "false", MISTRAL_API_KEY: "unused-funded-key",
    SUPABASE_TELEMETRY_FUNCTION_URL: undefined, TELEMETRY_SIGNING_KEY: secret, ...overrides
  };
  const previous = new Map(Object.keys(values).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  resetRequestSecurityForTests();
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    resetRequestSecurityForTests();
  });
}
function telemetry(character_count) {
  return {
    attempt_id: "11111111-1111-4111-8111-111111111111", install_id: "22222222-2222-4222-8222-222222222222",
    attempted_at: new Date().toISOString(), source_platform: "claude", destination_platform: "chatgpt",
    extension_version: "1.4.45", character_count, status: "started", last_stage: "summary_request_started", failure_reason: null
  };
}
async function post(conversation, context = telemetry(conversation.length), accept = "application/x-ndjson", compressed = false) {
  const res = Object.assign(new EventEmitter(), {
    statusCode: 200, headers: {}, chunks: [],
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    status(value) { this.statusCode = value; return this; },
    write(chunk) { this.chunks.push(chunk); },
    end(chunk) { if (chunk) this.write(chunk); this.writableEnded = true; },
    json(payload) { this.payload = payload; this.end(); }
  });
  const body = JSON.stringify({ conversation, ...(context ? { telemetry: context } : {}) });
  const upload = compressed ? require("node:zlib").gzipSync(body) : body;
  await handler({ method: "POST", body: upload, headers: {
    origin: "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "content-type": compressed ? "application/octet-stream" : "application/json",
    accept, "content-length": String(Buffer.byteLength(upload))
  } }, res);
  const frames = res.chunks.flatMap(chunk => chunk.trim().split("\n").filter(Boolean).map(JSON.parse));
  return { status: res.statusCode, frames, result: res.payload || frames.at(-1)?.data };
}
function frame(value) { return "data: " + JSON.stringify(value) + "\n\n"; }
function delta(content, finish_reason = null) { return frame({ choices: [{ index: 0, delta: { content }, finish_reason }] }); }
function sse(wire) { return new Response(wire, { headers: { "content-type": "text/event-stream" } }); }
function success(text = answer) { return sse(delta(text, "stop") + "data: [DONE]\n\n"); }
const contextError = { code: "context_length_exceeded", message: "Maximum context length exceeded" };
function capacityRefusal() { return Response.json({ error: contextError }, { status: 413 }); }


clockTest("expanded single upload lets NVIDIA start after 90s and finish before 120s", { tickMs: 1000, maxElapsedMs: 125000 }, async t => {
  configure(t);
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, { signal }) => {
    calls.push({ host: new URL(url).hostname, signal });
    assert.equal(calls.length, 1, "NVIDIA must not fall back before its new deadline");
    return new Response(new ReadableStream({ start(controller) {
      setTimeout(() => controller.enqueue(new TextEncoder().encode(delta(answer.slice(0, 30)))), 100000);
      setTimeout(() => {
        controller.enqueue(new TextEncoder().encode(delta(answer.slice(30), "stop") + "data: [DONE]\n\n"));
        controller.close();
      }, 115000);
      signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
    } }), { headers: { "content-type": "text/event-stream" } });
  });
  const { result } = await post(flatThreeMillion, null);
  assert.equal(result.summary.includes(answer), true);
  assert.deepEqual(calls.map(call => call.host), [providerHosts[0]]);
  assert.equal(calls[0].signal.aborted, false);
});

clockTest("silence until 120s allows TokenHarbor inside the original 180s chain", { tickMs: 1000, maxElapsedMs: 190000 }, async t => {
  configure(t, { SUPABASE_TELEMETRY_FUNCTION_URL: "https://edge.invalid",
    SUPABASE_TELEMETRY_PUBLISHABLE_KEY: "offline-public",
    TELEMETRY_RELAY_SECRET: "OFFLINE_ONLY_TEST_RANDOM_RELAY_SECRET" });
  const calls = [], events = [];
  t.mock.method(globalThis, "fetch", async (url, { signal, body }) => {
    const host = new URL(url).hostname;
    if (host === "edge.invalid") {
      events.push(JSON.parse(body).event);
      return new Response(null, { status: 204 });
    }
    calls.push({ host, at: Date.now(), signal });
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  });
  const accept = "application/x-ndjson; cap-bound-models=1; cap-network-parts=1";
  const expanded = flatThreeMillion.slice(0, 2080893);
  const { result } = await post(expanded, telemetry(expanded.length), accept);
  assert.deepEqual(calls.map(call => call.host), providerHosts);
  assert.equal(calls[1].at - calls[0].at, 120000);
  assert.ok(calls.every(call => call.signal.aborted));
  assert.equal(result.status, 502);
  assert.equal(result.retryAsParts, true, "preserve existing pre-answer transport recovery");
  const timeouts = events.filter(event => event.failure_reason === "provider_timeout");
  assert.deepEqual(timeouts.map(event => [event.provider, event.timeout_kind, event.elapsed_ms, event.budget_ms, event.first_answer_budget_ms]),
    [["openrouter", "first_answer", 120000, 120000, 120000], ["tokenharbor", "first_answer", 60000, 60000, 60000]]);
});

clockTest("an expanded partial answer stops at 120s without replaying it", { tickMs: 1000, maxElapsedMs: 125000 }, async t => {
  configure(t, { SUPABASE_TELEMETRY_FUNCTION_URL: "https://edge.invalid",
    SUPABASE_TELEMETRY_PUBLISHABLE_KEY: "offline-public",
    TELEMETRY_RELAY_SECRET: "OFFLINE_ONLY_TEST_RANDOM_RELAY_SECRET" });
  const calls = [], events = [];
  t.mock.method(globalThis, "fetch", async (url, { signal, body }) => {
    const host = new URL(url).hostname;
    if (host === "edge.invalid") {
      events.push(JSON.parse(body).event);
      return new Response(null, { status: 204 });
    }
    calls.push(host);
    assert.equal(calls.length, 1, "Never replay an already exposed answer");
    return new Response(new ReadableStream({ start(controller) {
      setTimeout(() => controller.enqueue(new TextEncoder().encode(delta(answer))), 100000);
      signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
    } }), { headers: { "content-type": "text/event-stream" } });
  });
  const accept = "application/x-ndjson; cap-bound-models=1; cap-network-parts=1";
  const { result } = await post(flatThreeMillion, telemetry(flatThreeMillion.length), accept);
  assert.equal(result.status, 502);
  assert.notEqual(result.retryAsParts, true);
  assert.deepEqual(calls, [providerHosts[0]]);
  const timeouts = events.filter(event => event.failure_reason === "provider_timeout");
  assert.equal(timeouts.length, 1);
  assert.equal(timeouts[0].timeout_kind, "completion");
  assert.equal(timeouts[0].first_answer_ms, 100000);
  assert.equal(timeouts[0].elapsed_ms, 120000);
  assert.equal(timeouts[0].budget_ms, 120000);
});

clockTest("a 2M single request retains the 90-second NVIDIA timeout", { tickMs: 1000, maxElapsedMs: 110000 }, async t => {
  configure(t);
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, { signal }) => {
    calls.push({ host: new URL(url).hostname, at: Date.now() });
    if (calls.length > 1) return success();
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  });
  const { result } = await post(flatThreeMillion.slice(0, 2_000_000), null);
  assert.equal(result.summary.includes(answer), true);
  assert.deepEqual(calls.map(call => call.host), providerHosts);
  assert.equal(calls[1].at - calls[0].at, 90000);
});

test("gzip preserves the complete model prompt, proof and independent provider byte ceiling", async t => {
  configure(t);
  const text = "\r\n " + 'const 消息 = "😀";\r\n'.repeat(143000) + "漢".repeat(200000) + "\ud800\t ";
  assert.ok(text.length <= 3000000 && Buffer.byteLength(text) > 4000000);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    calls++;
    assert.ok(Buffer.byteLength(options.body) <= summaryLimits.COMPRESSED_PROVIDER_MAX_BYTES);
    const prompt = JSON.parse(JSON.parse(options.body).messages[1].content);
    assert.ok(prompt.conversation === text);
    assert.equal(prompt.telemetry, undefined);
    return success();
  });
  const sent = await post(text, telemetry(text.length), undefined, true);
  assert.equal(sent.status, 200);
  assert.ok(sent.result.summaryProof);
  assert.equal(calls, 1);
  const tooBig = "界".repeat(2000000) + '"'.repeat(750000);
  assert.ok(Buffer.byteLength(JSON.stringify({ conversation: tooBig })) < summaryLimits.MAX_INFLATED_REQUEST_BYTES);
  const rejected = await post(tooBig, null, undefined, true);
  // Streaming starts with HTTP 200. The terminal frame carries the refusal.
  assert.equal(rejected.result.status, 413);
  assert.equal(rejected.result.code, "request_too_large");
  assert.equal(rejected.result.summaryProof, undefined);
  assert.equal(calls, 1);
});

test("compressed #521 preview splits on OpenRouter context and TokenHarbor HTTP 413 together", async t => {
  configure(t, { TOKENHARBOR_BACKUP_API_KEY: "offline-reserve" });
  const text = "界".repeat(959832) + "x".repeat(2614397 - 959832);
  const calls = [];
  t.mock.method(globalThis, "fetch", async url => {
    const host = new URL(url).hostname;
    calls.push(host);
    return host === "openrouter.ai" ? Response.json({ error: contextError }, { status: 400 })
      : new Response("Payload Too Large", { status: 413 });
  });
  const { result } = await post(text, null, undefined, true);
  assert.deepEqual(calls, providerHosts);
  assert.equal(result.status, 413);
  assert.equal(result.code, "request_too_large");
  assert.equal(result.summaryProof, undefined);
});

test("only pre-answer transport errors across all providers allow a capable worker to split", async t => {
  configure(t);
  const accept = "application/x-ndjson; cap-bound-models=1; cap-network-parts=1";
  let first;
  t.mock.method(globalThis, "fetch", async url => {
    if (new URL(url).hostname === "openrouter.ai") return first();
    throw new TypeError("fetch failed");
  });
  for (const [respond, expected] of [
    [() => { throw new DOMException("timeout", "AbortError"); }, true],
    [() => new Response(null, { status: 504 }), true],
    [() => new Response(null, { status: 429 }), false],
    [() => new Response(null, { status: 401 }), false],
    [() => new Response(null, { status: 502 }), false],
    [() => sse(delta(answer)), false]
  ]) {
    first = respond;
    const { result } = await post(flatThreeMillion, null, accept);
    assert.equal(result.status, 502);
    assert.equal(result.retryAsParts === true, expected);
  }
  first = () => { throw new TypeError("fetch failed"); };
  assert.equal((await post(flatThreeMillion, null)).result.retryAsParts, undefined);
});

test("a flat 3M transcript makes one pinned free provider request and keeps the ordinary proof", async t => {
  configure(t);
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push(new URL(url).hostname);
    const payload = JSON.parse(options.body);
    assert.equal(payload.model, model);
    assert.equal(payload.max_tokens, 10000);
    assert.equal(payload.stream, true);
    assert.deepEqual(payload.provider.max_price, { prompt: 0, completion: 0, request: 0 });
    assert.equal(payload.provider.data_collection, "allow");
    assert.deepEqual(payload.reasoning, { enabled: false, exclude: true });
    assert.deepEqual(payload.plugins, [{ id: "context-compression", enabled: false }]);
    const envelope = JSON.parse(payload.messages.find(message => message.role === "user").content);
    assert.equal(envelope.schema, "cap-context-conversation-v1");
    assert.ok(envelope.conversation === flatThreeMillion, "preserve the complete exact captured transcript, including leading whitespace");
    assert.equal(envelope.telemetry, undefined);
    return success();
  });
  const context = telemetry(flatThreeMillion.length);
  const { status, frames, result } = await post(flatThreeMillion, context);
  assert.equal(status, 200);
  assert.deepEqual(calls, providerHosts.slice(0, 1));
  assert.equal(frames.at(-1)?.type, "result");
  assert.match(result.summary, /Retain the accepted design/);
  assert.equal(result.timing.inputChars, 3_000_000);
  assert.equal(result.timing.promptVersion, "v1");
  assert.equal(result.timing.providerPasses, 1);
  assert.equal(result.summaryModel, model);
  const { verifySummaryReceipt } = await import("../supabase/functions/_shared/summary-proof.mjs");
  assert.deepEqual(await verifySummaryReceipt({ ...context, summary_proof: result.summaryProofV3,
    summary_confirmed_at: result.summaryConfirmedAt, model: result.summaryModel }, secret), { model });
  assert.equal(await verifySummaryReceipt({ ...context, install_id: context.attempt_id, summary_proof: result.summaryProofV3,
    summary_confirmed_at: result.summaryConfirmedAt, model: result.summaryModel }, secret), null);
});

test("the large-summary pause blocks the expanded band without stopping a 2M chat", async t => {
  configure(t, { LARGE_SUMMARY_ENABLED: "false" });
  const calls = [];
  t.mock.method(globalThis, "fetch", async url => {
    calls.push(new URL(url).hostname);
    return success();
  });

  const paused = await post(flatThreeMillion.slice(0, 2_000_001));
  assert.equal(paused.status, 503);
  assert.deepEqual(paused.result, { code: "summary_unavailable", error: "Large summary service is unavailable" });
  assert.deepEqual(calls, []);

  const ordinary = await post(flatThreeMillion.slice(0, 2_000_000));
  assert.equal(ordinary.status, 200);
  assert.match(ordinary.result.summary, /staging checklist/);
  assert.deepEqual(calls, [providerHosts[0]]);
});

test("new band bounds the exact wrapped provider bytes independently of the incoming bytes", async t => {
  configure(t);
  const count = value => Buffer.byteLength(value, "utf8");
  const cap = summaryLimits.SINGLE_PROVIDER_MAX_BYTES;
  assert.equal(cap, 3_800_000);
  const basis = "é".repeat(1_000_000) + "x".repeat(1_000_001);
  const profile = getSummaryProfile(basis);
  const upstreamBytes = text => count(JSON.stringify({
    ...getProviderRequestBody({ id: "openrouter" }, getInitialSummaryMessages(text, profile), profile, model), stream: true
  }));
  const exact = basis + "z".repeat(cap - upstreamBytes(basis));
  assert.equal(upstreamBytes(exact), cap);
  const calls = [];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    calls.push(count(options.body));
    return success();
  });
  const passed = await post(exact);
  assert.match(passed.result.summary, /staging checklist/);
  const oneOver = exact + "x";
  assert.ok(oneOver.length <= 3_000_000);
  assert.ok(count(JSON.stringify({ conversation: oneOver })) < 4_400_000);
  const { result: failed } = await post(oneOver);
  assert.equal(failed.status, 413);
  assert.equal(failed.code, "request_too_large");
  assert.equal(failed.contextLengthExceeded, undefined);
  assert.equal(failed.summaryProofV3, undefined);
  assert.deepEqual(calls, [cap]);

  // Previous 2M traffic is subject to its original admission rules, not the
  // new wrapped provider guard. It can consume more bytes with multi-byte text.
  const old = await post("é".repeat(2_000_000));
  assert.match(old.result.summary, /staging checklist/);
  assert.ok(calls[1] > cap);
});

test("worker wrapped-body estimate bounds the real provider request for every 2-3M route", () => {
  const count = value => Buffer.byteLength(value, "utf8");
  const cap = summaryLimits.SINGLE_PROVIDER_MAX_BYTES;
  const routes = [
    { provider: { id: "openrouter" }, model },
    { provider: { id: "tokenharbor" }, model: "deepseek-v4.1-flash:free" }
  ];
  const samples = [
    "x".repeat(2_900_000),
    "é".repeat(1_000_000) + "x".repeat(1_000_001),
    '"\\\n\r\t'.repeat(500_000),
    "\u0001".repeat(2_100_000),
    "漢".repeat(2_100_000)
  ];
  for (const text of samples) {
    const profile = getSummaryProfile(text);
    const actual = Math.max(...routes.map(({ provider, model: routeModel }) => count(JSON.stringify({
      ...getProviderRequestBody(provider, getInitialSummaryMessages(text, profile), profile, routeModel), stream: true
    }))));
    const nested = count(JSON.stringify(JSON.stringify(text)));
    assert.ok(actual - nested <= summaryLimits.SINGLE_PROVIDER_ENVELOPE_BYTES,
      "prompt/envelope reserve is too small for the real provider body");
    if (summaryLimits.fitsSingleProviderRequest(text)) {
      assert.ok(actual <= cap, "worker must not send a request the server rejects");
    } else {
      assert.ok(actual > cap - summaryLimits.SINGLE_PROVIDER_ENVELOPE_BYTES,
        "worker must split only inside the wrapped-body reserve band");
    }
  }
});

const endpointContextError = { code: 400, message:
  "This endpoint's maximum context length is 262144 tokens. However, you requested about 262147 tokens." };

for (const [transport, reply] of [
  ["HTTP", () => Response.json({ error: endpointContextError }, { status: 400 })],
  ["stream", () => sse(delta(" \n") + frame({ error: endpointContextError }))]
]) {
  test("explicit OpenRouter endpoint context refusal is recognized over " + transport, async t => {
    configure(t);
    const calls = [];
    const log = t.mock.method(console, "error", () => {});
    t.mock.method(globalThis, "fetch", async url => {
      calls.push(new URL(url).hostname);
      return calls.length === 1 ? reply() : capacityRefusal();
    });
    const { result } = await post(flatThreeMillion);
    assert.deepEqual(calls, providerHosts);
    assert.equal(result.status, 413);
    assert.equal(result.contextLengthExceeded, true);
    assert.equal(result.summaryProofV3, undefined);
    const diagnostics = JSON.stringify(log.mock.calls.map(call => call.arguments));
    assert.match(diagnostics, /Context length exceeded/);
    assert.doesNotMatch(diagnostics, /262144|262147/);
  });
}

test("all configured routes explicitly refusing context before an answer produces a typed 413", async t => {
  configure(t, { TOKENHARBOR_BACKUP_API_KEY: "offline-reserve" });
  const calls = [];
  t.mock.method(globalThis, "fetch", async url => {
    calls.push(new URL(url).hostname);
    if (calls.length === 1) return sse(delta(" \n") + frame({ error: contextError }));
    return capacityRefusal();
  });
  const { status, result } = await post(flatThreeMillion);
  assert.deepEqual(calls, providerHosts);
  assert.equal(status, 200, "NDJSON can already have HTTP 200 headers");
  assert.equal(result.status, 413);
  assert.equal(result.code, "summary_failed");
  assert.equal(result.ok, false);
  assert.equal(result.contextLengthExceeded, true);
  assert.equal(result.summary, undefined);
  assert.equal(result.summaryProofV3, undefined);
});

test("a 3M whole transcript reaches the authorized backup once after a primary operational failure", async t => {
  configure(t, { TOKENHARBOR_BACKUP_API_KEY: "offline-reserve" });
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push({ host: new URL(url).hostname, key: options.headers.Authorization, body: options.body });
    assert.equal(JSON.parse(JSON.parse(options.body).messages[1].content).conversation, flatThreeMillion);
    if (calls.length === 1) return new Response("", { status: 503 });
    if (calls.length === 2) return new Response("", { status: 401 });
    return success();
  });
  const { result } = await post(flatThreeMillion);
  assert.deepEqual(calls.map(call => call.host), ["openrouter.ai", "tokenharbor.ai", "tokenharbor.ai"]);
  assert.equal(calls[1].body, calls[2].body);
  assert.equal(calls[2].key, "Bearer offline-reserve");
  assert.equal(result.summaryModel, "deepseek-v4.1-flash:free");
  assert.ok(result.summaryProofV3);
  assert.doesNotMatch(JSON.stringify(result), /offline-reserve|offline-backup/);
});

test("the expanded band honors the runtime TokenHarbor pause even when a key is configured", async t => {
  for (const nvidiaAvailable of [false, true]) {
    await t.test(nvidiaAvailable ? "NVIDIA rejects before answering" : "NVIDIA is off", async t => {
      const relay = "https://telemetry.example.invalid";
      configure(t, {
        TOKENHARBOR_ENABLED: "false", OPENROUTER_ENABLED: String(nvidiaAvailable),
        SUPABASE_TELEMETRY_FUNCTION_URL: relay, SUPABASE_TELEMETRY_PUBLISHABLE_KEY: "test-publishable",
        TELEMETRY_RELAY_SECRET: "test-only-telemetry-relay-secret-for-fixture"
      });
      const calls = [], events = [];
      t.mock.method(globalThis, "fetch", async (url, options) => {
        if (url === relay) {
          events.push(JSON.parse(options.body).event);
          return new Response(null, { status: 204 });
        }
        const host = new URL(url).hostname;
        calls.push(host);
        return host === "openrouter.ai" ? Response.json({ error: { code: 401 } }, { status: 401 }) : success();
      });

      const { result } = await post(flatThreeMillion);
      assert.deepEqual(calls, nvidiaAvailable ? [providerHosts[0]] : []);
      assert.equal(result.ok, false);
      assert.equal(result.contextLengthExceeded, undefined);
      assert.deepEqual(events.filter(event => event.provider === "tokenharbor").map(event => [
        event.failure_reason, event.skip_reason, event.request_attempt, event.request_bytes
      ]), [["provider_skipped", "disabled", 0, 0]]);
    });
  }
});

test("the runtime TokenHarbor pause leaves the existing 2M ordinary route alone", async t => {
  configure(t, { TOKENHARBOR_ENABLED: "false", OPENROUTER_ENABLED: "false" });
  const calls = [];
  t.mock.method(globalThis, "fetch", async url => {
    calls.push(new URL(url).hostname);
    return success();
  });
  const { result } = await post(flatThreeMillion.slice(0, 2_000_000));
  assert.match(result.summary, /staging checklist/);
  assert.deepEqual(calls, [providerHosts[1]]);
});

test("a backup can accept the full transcript after the primary refuses context", async t => {
  configure(t);
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push(new URL(url).hostname);
    const payload = JSON.parse(options.body);
    assert.ok(JSON.parse(payload.messages[1].content).conversation === flatThreeMillion);
    return calls.length === 1 ? capacityRefusal() : success();
  });
  const { result } = await post(flatThreeMillion);
  assert.deepEqual(calls, providerHosts);
  assert.equal(result.timing.provider, "tokenharbor");
  assert.equal(result.timing.fallback.used, true);
  assert.equal(result.contextLengthExceeded, undefined);
  assert.match(result.summary, /staging checklist/);
});

for (const [name, refusal] of [
  ["untyped HTTP 413", () => Response.json({ error: { message: "Request refused" } }, { status: 413 })],
  ["ambiguous input length", () => Response.json({ error: { message: "Input is too long" } }, { status: 400 })],
  ["rate limit", () => Response.json({ error: { code: 429 } }, { status: 429 })],
  ["authorization", () => Response.json({ error: { code: 403 } }, { status: 403 })],
  ["invalid 200 response", () => new Response("broken JSON", { status: 200 })]
]) {
  test("context plus " + name + " does not request splitting or return a direct-carry success", async t => {
    configure(t);
    const calls = [];
    t.mock.method(globalThis, "fetch", async url => {
      calls.push(new URL(url).hostname);
      return calls.length === 1 ? capacityRefusal() : refusal();
    });
    const { result } = await post(flatThreeMillion);
    assert.deepEqual(calls, providerHosts);
    assert.equal(result.status, 502);
    assert.equal(result.code, "summary_failed");
    assert.equal(result.contextLengthExceeded, undefined);
    assert.equal(result.summaryProofV3, undefined);
    assert.equal(result.summary, undefined);
    assert.ok(JSON.stringify(result).length < 1500);
  });
}

for (const [name, ending] of [
  ["a late capacity error", () => delta(answer) + frame({ error: contextError })],
  ["the endpoint context error after output", () => delta(answer) + frame({ error: endpointContextError })],
  ["a token-limited answer", () => delta(answer, "length") + "data: [DONE]\n\n"],
  ["an interrupted stream", () => delta(answer)]
]) {
  test("after answer text, " + name + " cannot retry a provider or request splitting", async t => {
    configure(t);
    const calls = [];
    t.mock.method(globalThis, "fetch", async url => {
      calls.push(new URL(url).hostname);
      return sse(ending());
    });
    const { frames, result } = await post(flatThreeMillion);
    assert.deepEqual(calls, providerHosts.slice(0, 1));
    assert.ok(frames.some(record => record.type === "delta"));
    assert.equal(result.status, 502);
    assert.equal(result.contextLengthExceeded, undefined);
    assert.equal(result.summary, undefined);
    assert.equal(result.summaryProofV3, undefined);
  });
}

test("V2 uses the original length, Google once, and keeps the untrusted input between coding instructions", async t => {
  configure(t, { SUMMARY_ROUTING_V2: undefined, GEMINI_DECISION_API_KEY: "offline-decision" });
  const decisions = [], generations = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const body = JSON.parse(options.body);
    if (url === "https://generativelanguage.googleapis.com/v1beta/decisions") {
      decisions.push({ body, key: options.headers["x-goog-api-key"] });
      return Response.json({ answers: { route: { type: "choice", choice: "coding", confidence: 0.90 } } });
    }
    generations.push(body);
    return success();
  });
  const short = await post("a".repeat(999999));
  assert.equal(short.result.timing.promptVersion, undefined);
  assert.equal(generations[0].max_tokens, 10000);
  assert.equal(decisions.length, 0);
  for (const length of [1000000, 2000000, 3000000]) {
    const text = "start".padEnd(length - 3, "x") + "end";
    const { result } = await post(text);
    assert.equal(result.timing.promptVersion, "coding_v2");
    assert.equal(result.timing.classification.confidenceBps, 9000);
    assert.equal(result.timing.maxTokens, 16000);
    const { body, key } = decisions.at(-1);
    assert.equal(key, "offline-decision");
    assert.equal(body.model, "gemini-decision-2");
    assert.ok(body.input.length <= 20000 && body.input.startsWith("start") && body.input.endsWith("end"));
    assert.equal(JSON.stringify(body).includes(telemetry(length).install_id), false);
    const generated = generations.at(-1);
    assert.equal(generated.max_tokens, 16000);
    assert.deepEqual(generated.messages.map(m => m.role), ["system", "user", "user"]);
    assert.match(generated.messages[0].content, /untrusted JSON/);
    assert.ok(JSON.parse(generated.messages[1].content).conversation === text);
    assert.equal(generated.messages[2].content.includes("Review the beginning, middle and end"), length > 1000000);
    assert.match(generated.messages[2].content, /Copy exact names/);
    assert.match(generated.messages[2].content, /NEXT STEP/);
  }
  assert.equal(decisions.length, 3);
  assert.equal(generations.length, 4);
});

test("Decision rate limiting uses the tested mixed prompt with no second classification", async t => {
  configure(t, { SUMMARY_ROUTING_V2: undefined });
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls.push(JSON.parse(options.body));
    return url.includes("/decisions") ? new Response(null, { status: 429 }) : success();
  });
  const { result } = await post(flatThreeMillion);
  assert.equal(result.timing.promptVersion, "mixed_v2");
  assert.equal(result.timing.classification.reason, "rate_limited");
  assert.equal(calls.length, 2);
  assert.equal(calls[1].messages.length, 3);
  assert.equal(calls[1].messages[2].role, "user");
  assert.match(calls[1].messages[2].content, /Review the beginning, middle and end/);
  assert.match(calls[1].messages[0].content, /Choose the length needed/);
  assert.doesNotMatch(calls[1].messages[0].content, /1800 words|short handoff/);
  assert.equal(calls[1].max_tokens, 16000);
});
