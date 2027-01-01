const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const test = require("node:test");
const { clockTest } = require("./helpers/clock");
const handler = require("../api/large-summary");
const protocol = require("../api/large-summary-protocol");
const { acquireRequestSlot, resetRequestSecurityForTests } = require("../api/request-security");

const secret = "large-summary-test-secret-32-characters-minimum";
const transferId = "11111111-1111-4111-8111-111111111111";
const metadata = { version: 1, phase: "part", transferId, index: 0, total: 2, totalChars: 1200000, offset: 0 };
const telemetry = { attempt_id: transferId, install_id: "22222222-2222-4222-8222-222222222222",
  attempted_at: "2026-10-29T01:00:00.000Z", source_platform: "deepseek", destination_platform: "claude",
  character_count: metadata.totalChars, status: "started", last_stage: "summary_request_started", failure_reason: null, extension_version: "1.4.34" };
const usefulSummary = "The project keeps the accepted implementation, preserves every outstanding requirement, and continues the user's latest pending debugging task.";

function request(body, headers = {}) {
  return { method: "POST", body, headers: { origin: "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "content-type": "application/json", "x-cap-context-client": "cap-context-extension/1", "x-forwarded-for": "203.0.113.144", ...headers } };
}

function response() {
  const res = new EventEmitter();
  Object.assign(res, { statusCode: 200, headers: {}, destroyed: false, writableEnded: false,
    status(code) { this.statusCode = code; return this; }, setHeader(name, value) { this.headers[name] = value; },
    json(body) { this.body = body; this.writableEnded = true; return this; }, end() { this.writableEnded = true; return this; } });
  return res;
}

function setup(t, fetchImpl) {
  const env = { ...process.env }, originalFetch = global.fetch;
  process.env.TELEMETRY_SIGNING_KEY = secret;
  process.env.OPENROUTER_API_KEY = "test-primary";
  delete process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_DECISION_API_KEY;
  delete process.env.TOKENHARBOR_API_KEY;
  delete process.env.TOKENHARBOR_BACKUP_API_KEY;
  delete process.env.TOKENHARBOR_ENABLED;
  delete process.env.LARGE_SUMMARY_ENABLED;
  delete process.env.OPENROUTER_ENABLED;
  delete process.env.SUPABASE_TELEMETRY_FUNCTION_URL;
  global.fetch = fetchImpl || (async () => new Response(JSON.stringify({ choices: [{ message: { content: usefulSummary }, finish_reason: "stop" }] }), { status: 200 }));
  handler.__test.resetRateLimit(); resetRequestSecurityForTests();
  t.after(() => {
    global.fetch = originalFetch;
    for (const key of Object.keys(process.env)) if (!Object.hasOwn(env, key)) delete process.env[key];
    Object.assign(process.env, env);
    handler.__test.resetRateLimit(); resetRequestSecurityForTests();
  });
}

function signedParts(now = Date.now()) {
  return [0, 1].map(index => {
    const large = { ...metadata, index, offset: index * 600000 };
    const conversation = (index ? "b" : "a").repeat(600000), summary = `${usefulSummary} Part ${index + 1}.`;
    return { summary, receipt: protocol.signPart({ large, conversation, summary, telemetry }, secret, now) };
  });
}
function finalBody(parts = signedParts()) {
  const { index, offset, ...large } = metadata;
  return { large: { ...large, phase: "final" }, parts, telemetry };
}

test("large summary rejects malformed envelopes, private extras, excess parts and wire sizes", () => {
  const valid = { conversation: "a".repeat(600000), large: metadata, telemetry };
  assert.equal(protocol.validateRequest(request(valid)).ok, true);
  for (const body of [
    { ...valid, arbitrary: "private" }, { ...valid, large: { ...metadata, token: "private" } },
    { ...valid, large: { ...metadata, totalChars: 1000000 } }, { ...valid, large: { ...metadata, total: 17 } },
    { ...valid, large: { ...metadata, index: 2 } }, { ...valid, large: { ...metadata, offset: 1000000 } },
    { ...valid, conversation: "a".repeat(750001) }, { ...valid, telemetry: { ...telemetry, attempt_id: telemetry.install_id } },
    { ...valid, telemetry: { ...telemetry, character_count: 1 } }, { ...valid, telemetry: { ...telemetry, summary_proof: "a".repeat(64) } }
  ]) assert.equal(protocol.validateRequest(request(body)).ok, false);
  assert.equal(protocol.validateRequest(request(valid, { "content-length": "3000001" })).status, 413);
  assert.equal(protocol.validateRequest(request({ ...valid, conversation: "\\".repeat(750000) }, { "content-type": "text/plain" })).status, 415);
  assert.equal(protocol.validateRequest(request(finalBody([]))).ok, false);
});

test("the new 2M part ceiling applies only to transfers above 4M and respects both wire limits", async t => {
  let calls = 0;
  setup(t, async () => { calls++; throw new Error("Should never run"); });
  const large = { ...metadata, total: 4, totalChars: 8000000 };
  const valid = { conversation: "a".repeat(2000000), large };
  assert.equal(protocol.validateRequest(request(valid)).ok, true);
  for (const body of [
    { ...valid, large: { ...large, totalChars: 8000001 } },
    { ...valid, large: { ...large, total: 8, totalChars: 4000000 } },
    { ...valid, large: { ...large, total: 3 } },
    { ...valid, conversation: "a".repeat(2000001) },
    { ...valid, conversation: "漢".repeat(2000000) }
  ]) assert.equal(protocol.validateRequest(request(body)).ok, false);
  const res = response();
  await handler(request({ conversation: "\\".repeat(1000000), large: { ...large, total: 8 } }), res);
  assert.equal(res.statusCode, 413);
  assert.equal(res.body.code, "request_too_large");
  assert.equal(calls, 0);
});

for (const failover of [false, true]) test(`8M source reaches the provider in four intact parts and one ordered, signed merge (${failover ? "secondary TH key" : "NVIDIA"})`, async t => {
  const { summarize } = require("../extension/large-transfer");
  const chunks = Array.from("ABCD", label => (label + ": preserve this decision.\r\n").padEnd(2000000, label));
  const source = chunks.join("");
  const context = { ...telemetry, character_count: source.length };
  const calls = [], stages = [];
  setup(t, async (_url, options) => {
    const { messages, max_tokens } = JSON.parse(options.body);
    const text = JSON.parse(messages[1].content).conversation;
    const isPart = text.length === 2000000;
    const credential = options.headers.Authorization;
    calls.push({ text, max_tokens, credential });
    if (failover && credential === "Bearer primary") return new Response("", { status: 401 });
    if (isPart && text.startsWith("A")) await new Promise(resolve => setImmediate(resolve));
    const content = usefulSummary + (isPart ? " Marker " + text[0] + "." : " Final.");
    return new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }] }));
  });
  if (failover) {
    delete process.env.OPENROUTER_API_KEY;
    process.env.TOKENHARBOR_API_KEY = "primary";
    process.env.TOKENHARBOR_BACKUP_API_KEY = "backup";
  }
  const result = await summarize({ conversation: source, transferId, async post(payload) {
    const res = response();
    stages.push(payload.large.phase);
    await handler(request({ ...payload, telemetry: context }), res);
    assert.equal(res.statusCode, 200);
    if (failover) assert.equal(res.body.timing.keySlot, "backup");
    if (payload.large.phase === "part") {
      assert.ok(res.body.receipt);
      assert.equal(res.body.summaryProofV3, undefined);
    }
    return res.body;
  } });
  assert.deepEqual(stages, ["part", "part", "part", "part", "final"]);
  assert.equal(calls.length, failover ? 10 : 5);
  const accepted = failover ? calls.filter(call => call.credential === "Bearer backup") : calls;
  assert.deepEqual(accepted.slice(0, 4).map(call => call.text), chunks);
  if (failover) assert.deepEqual(calls.filter(call => call.credential === "Bearer primary").map(call => call.text), accepted.map(call => call.text));
  assert.match(accepted[4].text, /Marker A\.[\s\S]*Marker B\.[\s\S]*Marker C\.[\s\S]*Marker D\./);
  assert.equal(accepted[4].max_tokens, failover ? 24192 : 16000);
  assert.match(result.summary, /Final\./);
  const { verifySummaryReceipt } = await import("../supabase/functions/_shared/summary-proof.mjs");
  assert.deepEqual(await verifySummaryReceipt({ ...context, summary_proof: result.summaryProofV3,
    summary_confirmed_at: result.summaryConfirmedAt, model: result.summaryModel }, secret), { model: result.summaryModel });
});

test("part receipts reject forgery, changed summaries, reordered, gapped, missing, expired or other identities", () => {
  const now = Date.now(), body = finalBody(signedParts(now));
  assert.equal(protocol.verifyParts(body, secret, now), true);
  const mutate = fn => { const value = structuredClone(body); fn(value); return value; };
  for (const changed of [
    mutate(x => { x.parts[0].receipt = x.parts[0].receipt.replace(/.$/, x.parts[0].receipt.endsWith("a") ? "b" : "a"); }),
    mutate(x => { x.parts[0].summary += "forged"; }), mutate(x => x.parts.reverse()),
    mutate(x => { x.parts[1] = { ...x.parts[0] }; }), mutate(x => { x.parts.pop(); }),
    mutate(x => { x.telemetry.install_id = transferId; }), mutate(x => { delete x.telemetry; }),
    mutate(x => { x.large.transferId = telemetry.install_id; }), mutate(x => { x.large.totalChars++; })
  ]) assert.equal(protocol.verifyParts(changed, secret, now), false);
  const gap = structuredClone(body);
  gap.parts[1].receipt = protocol.signPart({ large: { ...metadata, index: 1, offset: 600001 },
    conversation: "b".repeat(600000), summary: gap.parts[1].summary, telemetry }, secret, now);
  assert.equal(protocol.verifyParts(gap, secret, now), false);
  assert.equal(protocol.verifyParts(body, secret, now + protocol.RECEIPT_TTL_MS), false);
  assert.equal(protocol.verifyParts(body, "other-test-secret-long-enough-for-signing", now), false);
  assert.equal(protocol.verifyParts({ ...body, telemetry: { ...telemetry, last_stage: "summary_response_started" } }, secret, now), true,
    "ordinary progress does not change original identity");
});

test("sixteen large jobs leave all ordinary slots free and release capacity after completion", async t => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  let calls = 0;
  setup(t, async () => {
    calls++;
    if (calls <= 16) await pending;
    return new Response(JSON.stringify({ choices: [{ message: { content: usefulSummary }, finish_reason: "stop" }] }));
  });
  const run = async index => {
    const res = response();
    await handler(request({ conversation: "a".repeat(150000), large: { ...metadata, total: 16, totalChars: 2400000, index, offset: index * 150000 } }), res);
    return res.statusCode;
  };
  const jobs = Array.from({ length: 16 }, (_, i) => run(i));
  const ordinary = Array.from({ length: 8 }, () => acquireRequestSlot());
  try {
    assert.ok(ordinary.every(Boolean));
    assert.equal(acquireRequestSlot(), null);
    assert.equal(await run(0), 503);
    assert.equal(calls, 16);
    finish();
    assert.deepEqual(await Promise.all(jobs), Array(16).fill(200));
    assert.equal(await run(0), 200);
    assert.equal(acquireRequestSlot(), null, "Large completions cannot release ordinary slots.");
  } finally {
    finish();
    ordinary.forEach(release => release?.());
    await Promise.allSettled(jobs);
  }
});

test("parts use only one NVIDIA OpenRouter request and return no completed-summary proof", async t => {
  const calls = [];
  setup(t, async (url, options) => {
    calls.push({ url, options });
    return new Response(JSON.stringify({ choices: [{ message: { content: usefulSummary }, finish_reason: "stop" }] }), { status: 200 });
  });
  process.env.OPENROUTER_MAIN_API_KEY = "test-normal-only";
  const res = response();
  await handler(request({ conversation: "a".repeat(600000), large: metadata, telemetry }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://openrouter.ai/api/v1/chat/completions");
  const provider = JSON.parse(calls[0].options.body);
  assert.equal(provider.model, "nvidia/nemotron-3.5-super-vl:free");
  assert.equal(provider.stream, true);
  assert.equal(provider.temperature, 1);
  assert.equal(provider.top_p, 0.95);
  assert.deepEqual(provider.reasoning, { enabled: false, exclude: true });
  assert.deepEqual(provider.plugins, [{ id: "context-compression", enabled: false }]);
  assert.deepEqual(provider.provider, { require_parameters: true, data_collection: "allow", max_price: { prompt: 0, completion: 0, request: 0 } });
  assert.equal(calls[0].options.headers.Authorization, "Bearer test-primary");
  assert.ok(Buffer.byteLength(calls[0].options.body) <= 3800000);
  assert.ok(res.body.receipt);
  assert.equal(res.body.summaryProofV3, undefined);
  assert.equal(res.body.summaryModel, undefined);
});

test("large streams acknowledge the request before waiting for a model without exposing partial summaries", async t => {
  const chunks = [], res = response();
  let started, finish;
  const pending = new Promise(resolve => { started = resolve; });
  setup(t, async () => {
    started();
    return new Promise(resolve => { finish = () => resolve(new Response(JSON.stringify({
      choices: [{ message: { content: usefulSummary }, finish_reason: "stop" }]
    }))); });
  });
  res.write = chunk => chunks.push(chunk);
  res.flushHeaders = () => { res.headersSent = true; };
  const work = handler(request({ conversation: "a".repeat(600000), large: metadata },
    { accept: "application/x-ndjson" }), res);
  try {
    await pending;
    assert.equal(res.headersSent, true, "The client must not wait for a heartbeat or model output to receive headers.");
    assert.deepEqual(chunks.map(chunk => JSON.parse(chunk)), [{ type: "reset" }]);
  } finally { finish(); await work; }
  const events = chunks.map(chunk => JSON.parse(chunk));
  assert.deepEqual(events.map(event => event.type), ["reset", "result"]);
  assert.ok(events[1].data.summary.startsWith(usefulSummary));
  assert.ok(events[1].data.receipt);
});

test("only a verified complete final consolidation receives one original-transfer summary proof", async t => {
  const calls = [];
  setup(t, async (url, options) => {
    assert.equal(options.headers.Authorization, "Bearer test-primary");
    calls.push(JSON.parse(options.body));
    return new Response(JSON.stringify({ choices: [{ message: { content: usefulSummary }, finish_reason: "stop" }] }), { status: 200 });
  });
  process.env.OPENROUTER_MAIN_API_KEY = "test-normal-only";
  const res = response(), body = finalBody();
  await handler(request(body), res);
  assert.equal(res.statusCode, 200);
  assert.equal(calls.length, 1);
  assert.equal(res.body.timing.promptVersion, "mixed_v2");
  assert.equal(res.body.timing.classification.reason, "unavailable");
  assert.equal(res.body.timing.finishReason, "stop");
  assert.match(calls[0].messages[1].content, /Conversation part 1 of 2/);
  assert.match(calls[0].messages[1].content, /Conversation part 2 of 2/);
  assert.equal(res.body.receipt, undefined);
  assert.match(res.body.summaryProofV3, /^[0-9a-f]{64}$/);
  assert.equal(res.body.summaryModel, "nvidia/nemotron-3.5-super-vl:free");
  const { verifySummaryReceipt } = await import("../supabase/functions/_shared/summary-proof.mjs");
  assert.deepEqual(await verifySummaryReceipt({ ...telemetry, summary_proof: res.body.summaryProofV3,
    summary_confirmed_at: res.body.summaryConfirmedAt, model: res.body.summaryModel }, secret), { model: res.body.summaryModel });
  assert.equal(await verifySummaryReceipt({ ...telemetry, install_id: transferId, summary_proof: res.body.summaryProofV3,
    summary_confirmed_at: res.body.summaryConfirmedAt, model: res.body.summaryModel }, secret), null);
});

test("forged final receipts stop before any provider work", async t => {
  let calls = 0; setup(t, async () => { calls++; throw new Error("Should never run"); });
  const body = finalBody(); body.parts[0].summary += "changed";
  const res = response(); await handler(request(body), res);
  assert.equal(res.statusCode, 400); assert.equal(res.body.code, "invalid_parts"); assert.equal(calls, 0);
});

test("large beta disablement and absence of enabled provider credentials stop before provider work", async t => {
  let calls = 0; setup(t, async () => { calls++; throw new Error("No provider work allowed"); });
  const body = { conversation: "a".repeat(600000), large: metadata };
  process.env.TOKENHARBOR_API_KEY = "test-backup";
  process.env.LARGE_SUMMARY_ENABLED = "false";
  const disabled = response(); await handler(request(body), disabled); assert.equal(disabled.statusCode, 503);
  delete process.env.LARGE_SUMMARY_ENABLED;
  process.env.OPENROUTER_ENABLED = "false";
  process.env.TOKENHARBOR_ENABLED = "false";
  const gatewayDisabled = response(); await handler(request(body), gatewayDisabled); assert.equal(gatewayDisabled.statusCode, 503);
  delete process.env.OPENROUTER_ENABLED;
  delete process.env.OPENROUTER_API_KEY;
  const missing = response(); await handler(request(body), missing); assert.equal(missing.statusCode, 503);
  assert.equal(calls, 0, "Disabled TokenHarbor credentials cannot substitute for NVIDIA.");
});

test("a failed NVIDIA part falls back once to DeepSeek with the same complete input", async t => {
  const calls = [];
  setup(t, async (url, options) => {
    calls.push({ url, options, body: JSON.parse(options.body) });
    return calls.length === 1 ? new Response("private provider error", { status: 429 })
      : new Response(JSON.stringify({ choices: [{ message: { content: usefulSummary }, finish_reason: "stop" }] }));
  });
  process.env.TOKENHARBOR_API_KEY = "test-backup";
  process.env.TOKENHARBOR_BACKUP_API_KEY = "must-not-try-another-key";
  const res = response(), conversation = "a".repeat(600000);
  await handler(request({ conversation, large: metadata, telemetry }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, "https://tokenharbor.ai/v1/chat/completions");
  assert.equal(calls[1].options.headers.Authorization, "Bearer test-backup");
  assert.equal(calls[1].body.model, "deepseek-v4.1-flash:free");
  assert.deepEqual(calls[1].body.messages, calls[0].body.messages);
  assert.equal(calls[1].body.provider, undefined, "OpenRouter-specific policy must not leak into TokenHarbor.");
  assert.equal(calls[1].body.max_tokens, calls[0].body.max_tokens + 8192);
  assert.equal(calls[1].body.temperature, 0.1);
  assert.equal(calls[1].body.stream, true);
  assert.ok(res.body.receipt);
  assert.equal(res.body.summaryProofV3, undefined);
  assert.deepEqual(res.body.timing.modelsTried, [calls[0].body.model, calls[1].body.model]);
  assert.deepEqual(res.body.timing.tokenharborModelsTried, [calls[1].body.model]);
  assert.equal(res.body.timing.fallback.used, true);
  assert.equal(res.body.timing.provider, "tokenharbor");
  assert.equal(JSON.stringify(res.body).includes("private provider error"), false);
});

test("mixed-provider parts remain verifiable and a DeepSeek final proof binds the actual serving model", async t => {
  const calls = [];
  setup(t, async (_url, options) => {
    calls.push(JSON.parse(options.body));
    const body = calls.at(-1), text = JSON.parse(body.messages[1].content).conversation;
    // First part and final win on DeepSeek; the second part wins on NVIDIA.
    const secondPart = text.startsWith("b"), nvidia = body.model.startsWith("nvidia/");
    return nvidia !== secondPart ? new Response("", { status: 503 })
      : new Response(JSON.stringify({ choices: [{ message: { content: usefulSummary }, finish_reason: "stop" }] }));
  });
  process.env.TOKENHARBOR_API_KEY = "test-backup";
  const parts = [];
  for (const index of [0, 1]) {
    const res = response();
    await handler(request({ conversation: (index ? "b" : "a").repeat(600000),
      large: { ...metadata, index, offset: index * 600000 }, telemetry }), res);
    assert.equal(res.statusCode, 200);
    parts.push({ summary: res.body.summary, receipt: res.body.receipt });
  }
  const body = finalBody(parts), res = response();
  assert.equal(protocol.verifyParts(body, secret), true);
  await handler(request(body), res);
  assert.equal(res.statusCode, 200);
  assert.equal(calls.length, 6, "Each part/final has at most one call to each configured free provider.");
  assert.deepEqual(calls[4].messages, calls[5].messages);
  assert.equal(res.body.summaryModel, "deepseek-v4.1-flash:free");
  const { verifySummaryReceipt } = await import("../supabase/functions/_shared/summary-proof.mjs");
  const receipt = { ...telemetry, summary_proof: res.body.summaryProofV3, summary_confirmed_at: res.body.summaryConfirmedAt };
  assert.deepEqual(await verifySummaryReceipt({ ...receipt, model: res.body.summaryModel }, secret), { model: res.body.summaryModel });
  assert.equal(await verifySummaryReceipt({ ...receipt, model: "nvidia/nemotron-3.5-super-vl:free" }, secret), null);
});

test("the first valid NVIDIA result wins; absent or disabled NVIDIA uses the configured DeepSeek key", async t => {
  const calls = [];
  setup(t, async (_url, options) => {
    calls.push({ body: JSON.parse(options.body), auth: options.headers.Authorization });
    return new Response(JSON.stringify({ choices: [{ message: { content: usefulSummary }, finish_reason: "stop" }] }));
  });
  process.env.TOKENHARBOR_BACKUP_API_KEY = "test-backup-slot";
  const body = { conversation: "a".repeat(600000), large: metadata };
  const primary = response(); await handler(request(body), primary);
  assert.equal(primary.statusCode, 200); assert.equal(calls.length, 2);
  assert.equal(primary.body.timing.model, "nvidia/nemotron-3.5-super-vl:free");
  assert.equal(primary.body.timing.fallback.attempted, true);
  assert.equal(primary.body.timing.fallback.used, false);
  delete process.env.OPENROUTER_API_KEY;
  const missing = response(); await handler(request(body), missing);
  assert.equal(missing.statusCode, 200); assert.equal(calls[2].body.model, "deepseek-v4.1-flash:free");
  assert.equal(calls[2].auth, "Bearer test-backup-slot");
  process.env.OPENROUTER_API_KEY = "test-primary";
  process.env.OPENROUTER_ENABLED = "false";
  const disabled = response(); await handler(request(body), disabled);
  assert.equal(disabled.statusCode, 200); assert.equal(calls[3].body.model, "deepseek-v4.1-flash:free");
});

test("an unavailable TokenHarbor primary uses its distinct backup once with the same input", async t => {
  const calls = [];
  setup(t, async (url, options) => {
    calls.push({ url, auth: options.headers.Authorization, body: JSON.parse(options.body) });
    if (url.includes("openrouter")) return new Response("", { status: 502 });
    if (options.headers.Authorization === "Bearer limited-primary") return new Response("PRIVATE_QUOTA", { status: 401 });
    return new Response(JSON.stringify({ choices: [{ message: { content: usefulSummary }, finish_reason: "stop" }] }));
  });
  process.env.TOKENHARBOR_API_KEY = "limited-primary";
  process.env.TOKENHARBOR_BACKUP_API_KEY = "working-backup";
  const res = response();
  await handler(request({ conversation: "a".repeat(600000), large: metadata, telemetry }), res);
  assert.equal(res.statusCode, 200);
  const token = calls.filter(call => call.url.includes("tokenharbor"));
  assert.deepEqual(token.map(call => call.auth), ["Bearer limited-primary", "Bearer working-backup"]);
  assert.deepEqual(token[0].body, token[1].body);
  assert.equal(calls.length, 3);
  assert.equal(res.body.timing.keySlot, "backup");
  assert.ok(res.body.timing.providerFailures.some(entry => entry.provider === "tokenharbor" && entry.key_slot === "primary" && entry.http_status === 401 && entry.budget_ms > 0));
  assert.ok(res.body.receipt);
  assert.doesNotMatch(JSON.stringify(res.body), /limited-primary|working-backup|PRIVATE_QUOTA/);
});

test("OpenRouter quota with a forbidden peer keeps Retry-After in the streamed result", async t => {
  setup(t, async url => String(url).includes("openrouter")
    ? new Response("", { status: 429, headers: { "Retry-After": "75" } })
    : new Response("", { status: 403 }));
  process.env.TOKENHARBOR_API_KEY = "forbidden";
  const res = response(), chunks = [];
  res.write = chunk => chunks.push(chunk);
  res.flushHeaders = () => { res.headersSent = true; };
  await handler(request({ conversation: "a".repeat(600000), large: metadata },
    { accept: "application/x-ndjson" }), res);
  const result = JSON.parse(chunks.at(-1)).data;
  assert.equal(result.status, 429);
  assert.equal(result.code, "rate_limited");
  assert.equal(result.retryAfterMs, 75000);
  assert.equal(result.receipt, undefined);
  assert.deepEqual(result.providerFailures.map(row => row.http_status).sort(), [403, 429]);
});

test("only explicit context overflow on every active route requests smaller parts above 4M", async t => {
  const large = { ...metadata, total: 4, totalChars: 8000000 };
  const body = { conversation: "A1".repeat(1000000), large };
  let peer = { error: { code: "context_length_exceeded", message: "PRIVATE_INPUT" } };
  setup(t, async url => url.includes("openrouter")
    ? Response.json({ error: { code: 400, message: "This model's maximum context length is 1000000 tokens. PRIVATE_INPUT" } }, { status: 400 })
    : Response.json(peer));
  process.env.TOKENHARBOR_API_KEY = "mock";
  const res = response(), chunks = [];
  res.write = chunk => chunks.push(chunk);
  await handler(request(body, { accept: "application/x-ndjson" }), res);
  const result = JSON.parse(chunks.at(-1)).data;
  assert.equal(result.status, 413);
  assert.equal(result.contextLengthExceeded, true);
  assert.equal(result.receipt, undefined);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_INPUT/);
  const legacy = response();
  await handler(request({ conversation: "x".repeat(600000), large: metadata }), legacy);
  assert.equal(legacy.statusCode, 502);
  assert.equal(legacy.body.contextLengthExceeded, undefined);
  peer = { error: { code: 403 } };
  const mixed = response();
  await handler(request(body), mixed);
  assert.equal(mixed.statusCode, 502);
  assert.equal(mixed.body.contextLengthExceeded, undefined);
  peer = { choices: [{ message: { content: usefulSummary }, finish_reason: "stop" }] };
  const winner = response();
  await handler(request(body), winner);
  assert.equal(winner.statusCode, 200);
  assert.ok(winner.body.receipt);
});

test("a transient peer failure still permits fast recovery during OpenRouter quota limits", async t => {
  setup(t, async url => new Response("", { status: String(url).includes("openrouter") ? 429 : 503 }));
  process.env.TOKENHARBOR_API_KEY = "transient";
  const res = response();
  await handler(request({ conversation: "a".repeat(600000), large: metadata }), res);
  assert.equal(res.statusCode, 502);
  assert.equal(res.body.retryAfterMs, undefined);
});

test("rate-limited TokenHarbor primary never consumes the backup, including subsequent warm requests", async t => {
  const calls = [];
  setup(t, async (_url, options) => { calls.push(options.headers.Authorization); return new Response("", { status: 429 }); });
  delete process.env.OPENROUTER_API_KEY;
  process.env.TOKENHARBOR_API_KEY = "limited-primary";
  process.env.TOKENHARBOR_BACKUP_API_KEY = "limited-backup";
  const body = { conversation: "a".repeat(600000), large: metadata };
  const first = response(); await handler(request(body), first);
  assert.equal(first.statusCode, 429);
  assert.equal(first.headers["Retry-After"], "60");
  const failures = first.body.providerFailures.filter(entry => entry.failure_reason !== "provider_skipped");
  assert.equal(failures.length, 1);
  assert.deepEqual(failures.map(entry => entry.key_slot), ["primary"]);
  assert.ok(first.body.providerFailures.every(entry => Object.keys(entry).every(key =>
    ["provider", "key_slot", "request_attempt", "budget_ms", "failure_reason", "skip_reason", "phase", "elapsed_ms", "http_status", "summary_phase", "part_index", "part_total"].includes(key))));
  assert.deepEqual(calls, ["Bearer limited-primary"]);
  const second = response(); await handler(request(body), second);
  assert.equal(second.statusCode, 429);
  assert.ok(second.body.retryAfterMs > 0 && second.body.retryAfterMs <= 60000);
  assert.deepEqual(second.body.providerFailures.map(entry => [entry.provider, entry.skip_reason]),
    [["openrouter", "missing_key"], ["tokenharbor", "credential_cooldown"]]);
  assert.equal(calls.length, 1, "Do not repeatedly hit known rate-limited keys or use the second account while they cool down.");
  assert.equal(second.body.receipt, undefined);
  process.env.TOKENHARBOR_API_KEY = "fresh-primary";
  global.fetch = async (_url, options) => {
    calls.push(options.headers.Authorization);
    return new Response(JSON.stringify({ choices: [{ message: { content: usefulSummary }, finish_reason: "stop" }] }));
  };
  const rotated = response(); await handler(request(body), rotated);
  assert.equal(rotated.statusCode, 200);
  assert.equal(calls[1], "Bearer fresh-primary", "An environment rotation must not inherit another key's cooldown.");
});

test("TokenHarbor rotates only distinct credentials after eligible operational errors", async t => {
  let calls = 0;
  setup(t, async () => { calls++; return new Response("", { status: 429 }); });
  delete process.env.OPENROUTER_API_KEY;
  process.env.TOKENHARBOR_API_KEY = process.env.TOKENHARBOR_BACKUP_API_KEY = "same-key";
  const body = { conversation: "a".repeat(600000), large: metadata };
  await handler(request(body), response());
  assert.equal(calls, 1);
  for (const status of [400, 401, 402, 403, 413, 429, 503]) {
    handler.__test.resetRateLimit(); calls = 0;
    process.env.TOKENHARBOR_API_KEY = "primary"; process.env.TOKENHARBOR_BACKUP_API_KEY = "backup";
    global.fetch = async () => { calls++; return new Response("", { status }); };
    await handler(request(body), response());
    assert.equal(calls, [401, 503].includes(status) ? 2 : 1, `HTTP ${status} key policy`);
  }
});

test("cancellation before an eligible TokenHarbor failure cannot spend the backup key", async t => {
  let calls = 0;
  const res = response();
  setup(t, async () => {
    calls++;
    res.destroyed = true; res.emit("close");
    return new Response("", { status: 401 });
  });
  delete process.env.OPENROUTER_API_KEY;
  process.env.TOKENHARBOR_API_KEY = "primary"; process.env.TOKENHARBOR_BACKUP_API_KEY = "backup";
  await handler(request({ conversation: "a".repeat(600000), large: metadata }), res);
  assert.equal(calls, 1);
  assert.equal(res.body?.receipt, undefined);
});

test("concurrent parts respect a newly observed primary cooldown before any retry or alternate-key dispatch", async t => {
  const calls = [];
  let firstDispatched;
  const started = new Promise(resolve => { firstDispatched = resolve; });
  setup(t, async (_url, options) => {
    calls.push(options.headers.Authorization);
    if (calls.length === 1) {
      firstDispatched();
      throw new TypeError("fetch failed");
    }
    return new Response("", { status: 429, headers: { "Retry-After": "90" } });
  });
  delete process.env.OPENROUTER_API_KEY;
  process.env.TOKENHARBOR_API_KEY = "primary"; process.env.TOKENHARBOR_BACKUP_API_KEY = "backup";
  const body = { conversation: "a".repeat(600000), large: metadata };
  const first = response(), second = response();
  const pending = handler(request(body), first);
  await started;
  await handler(request({ ...body, large: { ...metadata, index: 1, offset: 600000 } }), second);
  await pending;
  assert.equal(second.statusCode, 429);
  assert.equal(first.statusCode, 429);
  assert.ok(first.body.retryAfterMs > 0);
  assert.deepEqual(calls, ["Bearer primary", "Bearer primary"]);
});

clockTest("the TokenHarbor backup shares the original deadline after operational failure", { tickMs: 1000, maxElapsedMs: 85000 }, async t => {
  const calls = [];
  setup(t, async (_url, options) => {
    calls.push(options.headers.Authorization);
    if (options.headers.Authorization === "Bearer primary") return new Response("", { status: 401 });
    return new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true }));
  });
  delete process.env.OPENROUTER_API_KEY;
  process.env.TOKENHARBOR_API_KEY = "primary"; process.env.TOKENHARBOR_BACKUP_API_KEY = "backup";
  const body = { conversation: "a".repeat(600000), large: metadata }, first = response(), start = Date.now();
  await handler(request(body), first);
  assert.equal(first.statusCode, 504);
  assert.deepEqual(calls, ["Bearer primary", "Bearer backup"]);
  assert.ok(Date.now() - start <= 75000);
  global.fetch = async (_url, options) => {
    calls.push(options.headers.Authorization);
    return new Response(JSON.stringify({ choices: [{ message: { content: usefulSummary }, finish_reason: "stop" }] }));
  };
  const second = response(); await handler(request(body), second);
  assert.equal(second.statusCode, 200);
  assert.equal(calls[2], "Bearer primary", "Operational failure does not permanently disable the primary.");
});

for (const phase of ["part", "final"]) clockTest(`large ${phase} retries only genuine primary network failure, then the backup uses remaining 75s lane`,
  { tickMs: 50, maxElapsedMs: 80000 }, async t => {
    const calls = [], events = [];
    t.mock.method(console, "info", (name, value) => { if (name === "cap_context_tokenharbor_key") events.push(value); });
    setup(t, async (_url, options) => {
      calls.push({ key: options.headers.Authorization, body: options.body });
      if (options.headers.Authorization === "Bearer primary") throw new TypeError("fetch failed");
      return Response.json({ choices: [{ message: { content: usefulSummary }, finish_reason: "stop" }] });
    });
    delete process.env.OPENROUTER_API_KEY;
    process.env.TOKENHARBOR_API_KEY = "primary"; process.env.TOKENHARBOR_BACKUP_API_KEY = "backup";
    const body = phase === "part" ? { conversation: "a".repeat(600000), large: metadata, telemetry } : finalBody();
    const res = response();
    await handler(request(body), res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(calls.map(c => c.key), ["Bearer primary", "Bearer primary", "Bearer backup"]);
    assert.ok(calls.every(c => c.body === calls[0].body));
    assert.ok(events.some(e => e.summary_phase === phase && e.key_slot === "primary" && e.request_attempt === 2 && e.budget_ms <= 30000));
    assert.ok(events.some(e => e.summary_phase === phase && e.key_slot === "backup" && e.outcome === "completed" && e.budget_ms < 75000));
    assert.ok(phase === "part" ? res.body.receipt : res.body.summaryProofV3);
  });

test("an accepted NVIDIA result cancels a pending TokenHarbor primary before any backup dispatch", async t => {
  const calls = [];
  setup(t, async (url, options) => {
    calls.push(options.headers.Authorization);
    if (url.includes("openrouter")) {
      await new Promise(resolve => setImmediate(resolve));
      return Response.json({ choices: [{ message: { content: usefulSummary }, finish_reason: "stop" }] });
    }
    assert.equal(options.headers.Authorization, "Bearer primary");
    await new Promise(resolve => options.signal.addEventListener("abort", resolve, { once: true }));
    return new Response("", { status: 401 });
  });
  process.env.TOKENHARBOR_API_KEY = "primary"; process.env.TOKENHARBOR_BACKUP_API_KEY = "backup";
  const res = response();
  await handler(request({ conversation: "a".repeat(600000), large: metadata }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.timing.provider, "openrouter");
  assert.deepEqual(calls, ["Bearer test-primary", "Bearer primary"]);
});

test("rejected or truncated NVIDIA output falls back, while exhausted lanes produce no receipt or unbounded retry", async t => {
  let calls = 0;
  setup(t);
  process.env.TOKENHARBOR_API_KEY = "test-backup";
  process.env.TOKENHARBOR_BACKUP_API_KEY = "must-not-retry";
  const body = { conversation: "a".repeat(600000), large: metadata };
  for (const rejected of [
    { message: { content: "I cannot help with this request." }, finish_reason: "stop" },
    { message: { content: usefulSummary }, finish_reason: "length" }
  ]) {
    global.fetch = async () => {
      calls++;
      return new Response(JSON.stringify({ choices: [calls % 2 ? rejected : { message: { content: usefulSummary }, finish_reason: "stop" }] }));
    };
    const res = response(); await handler(request(body), res);
    assert.equal(res.statusCode, 200); assert.equal(res.body.timing.provider, "tokenharbor");
  }
  assert.equal(calls, 4);
  global.fetch = async () => { calls++; return new Response("private failure", { status: 503 }); };
  const failed = response(); await handler(request(body), failed);
  assert.equal(calls, 7); assert.equal(failed.statusCode, 502);
  assert.equal(failed.body.receipt, undefined); assert.equal(failed.body.summaryProofV3, undefined);
});

clockTest("DeepSeek gets enough time to finish when NVIDIA stalls, inside the shared 75-second deadline", { tickMs: 1000, maxElapsedMs: 80000 }, async t => {
  const calls = [];
  setup(t, async (url, options) => {
    calls.push({ url, signal: options.signal, at: Date.now() });
    if (calls.length === 1) return new Promise((_resolve, reject) => options.signal.addEventListener("abort",
      () => reject(new DOMException("Timeout", "AbortError")), { once: true }));
    await new Promise(resolve => setTimeout(resolve, 50000));
    return new Response(JSON.stringify({ choices: [{ message: { content: usefulSummary }, finish_reason: "stop" }] }));
  });
  process.env.TOKENHARBOR_API_KEY = "test-backup";
  const res = response(), start = Date.now();
  await handler(request({ conversation: "a".repeat(600000), large: metadata }), res);
  assert.equal(res.statusCode, 200); assert.equal(calls.length, 2);
  assert.equal(calls[0].signal.aborted, true);
  assert.ok(calls[1].at - start < 1000, "The backup must not wait for the primary to exhaust its budget.");
  assert.ok(Date.now() - start >= 50000 && Date.now() - start < 75000);
  assert.equal(res.body.timing.provider, "tokenharbor");
  assert.ok(res.body.receipt);
});

clockTest("two silent models cannot exceed the shared deadline or certify partial work", { tickMs: 1000, maxElapsedMs: 80000 }, async t => {
  let calls = 0;
  setup(t, async (_url, options) => {
    calls++;
    return new Promise((_resolve, reject) => options.signal.addEventListener("abort",
      () => reject(new DOMException("Timeout", "AbortError")), { once: true }));
  });
  process.env.TOKENHARBOR_API_KEY = "test-backup";
  const res = response(), start = Date.now();
  await handler(request({ conversation: "a".repeat(600000), large: metadata }), res);
  assert.equal(calls, 2); assert.equal(res.statusCode, 504);
  assert.equal(res.body.receipt, undefined); assert.ok(Date.now() - start <= 75000);
});

test("provider failure and refusal never become signed partial summaries or retries", async t => {
  let calls = 0; setup(t, async () => { calls++; return new Response("private error body", { status: 503 }); });
  const body = { conversation: "a".repeat(600000), large: metadata };
  const res = response(); await handler(request(body), res);
  assert.equal(res.statusCode, 502); assert.equal(calls, 1); assert.equal(res.body.receipt, undefined);
  global.fetch = async () => { calls++; return new Response(JSON.stringify({ choices: [{ message: { content: "I cannot help with this request." } }] }), { status: 200 }); };
  const refused = response(); await handler(request(body), refused);
  assert.equal(refused.statusCode, 502); assert.equal(calls, 2); assert.equal(refused.body.receipt, undefined);
});

test("native client cancellation aborts both upstream routes without retries", async t => {
  let started, calls = 0;
  const signals = [];
  const pending = new Promise(resolve => { started = resolve; });
  setup(t, async (_url, options) => {
    calls++; signals.push(options.signal); started();
    return new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => reject(new DOMException("Cancelled", "AbortError")), { once: true }));
  });
  process.env.TOKENHARBOR_API_KEY = "test-backup";
  const res = response();
  const work = handler(request({ conversation: "a".repeat(600000), large: metadata }), res);
  await pending; res.destroyed = true; res.emit("close"); await work;
  assert.ok(signals.every(signal => signal.aborted)); assert.equal(res.body?.receipt, undefined);
  assert.equal(calls, 2);
});

clockTest("the large endpoint finishes at its deadline even when upstream adapters ignore abort", { tickMs: 1000, maxElapsedMs: 80000 }, async t => {
  let calls = 0;
  setup(t, () => { calls++; return new Promise(() => {}); });
  process.env.TOKENHARBOR_API_KEY = "test-backup";
  const res = response(), start = Date.now();
  await handler(request({ conversation: "a".repeat(600000), large: metadata }), res);
  assert.equal(calls, 2);
  assert.equal(res.statusCode, 504);
  assert.equal(res.body.code, "summary_timeout");
  assert.equal(res.body.receipt, undefined);
  assert.ok(Date.now() - start <= 75000);
});

test("strict large result checks identify each rejection cause", () => {
  const route = { model: "model", provider: { id: "openrouter" } };
  const candidate = { model: "model", provider: "openrouter", summary: usefulSummary, finishReason: "stop" };
  assert.equal(handler.__test.strictResultFailure(candidate, route), null);
  for (const [changes, reason] of [[{ model: "other" }, "large_model_mismatch"], [{ provider: "other" }, "large_provider_mismatch"],
    [{ finishReason: "length" }, "large_token_limit"], [{ summary: " " }, "large_empty_result"],
    [{ summary: "x".repeat(protocol.MAX_SUMMARY_CHARS + 1) }, "large_output_limit"]])
    assert.equal(handler.__test.strictResultFailure({ ...candidate, ...changes }, route), reason);
});

test("large requests with no credentials durably record both skipped providers", async t => {
  const observations = [];
  setup(t, async (url, options) => {
    assert.equal(url, "https://edge.invalid/failures", "No upstream request is allowed without a key");
    observations.push(JSON.parse(options.body).event);
    return new Response(null, { status: 204 });
  });
  delete process.env.OPENROUTER_API_KEY;
  Object.assign(process.env, { SUPABASE_TELEMETRY_FUNCTION_URL: "https://edge.invalid/failures",
    SUPABASE_TELEMETRY_PUBLISHABLE_KEY: "test-public", TELEMETRY_RELAY_SECRET: secret });
  const res = response();
  await handler(request({ conversation: "a".repeat(600000), large: metadata, telemetry }), res);
  assert.equal(res.statusCode, 503);
  assert.deepEqual(observations.map(entry => [entry.provider, entry.skip_reason, entry.request_attempt]),
    [["openrouter", "missing_key", 0], ["tokenharbor", "missing_key", 0]]);
  assert.ok(observations.every(entry => entry.summary_phase === "part" && entry.part_index === 0 && entry.part_total === 2));
});

test("strict rejection durably logs the original part or final step exactly once", async t => {
  const observations = [];
  setup(t, async (url, options) => {
    if (url === "https://edge.invalid/failures") {
      const envelope = JSON.parse(options.body);
      if (envelope.kind === "provider_failure") observations.push(envelope.event);
      return new Response(null, { status: 204 });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: usefulSummary }, finish_reason: "length" }] }),
      { headers: { "x-request-id": "req_large_12345678" } });
  });
  Object.assign(process.env, { SUPABASE_TELEMETRY_FUNCTION_URL: "https://edge.invalid/failures",
    SUPABASE_TELEMETRY_PUBLISHABLE_KEY: "test-public", TELEMETRY_RELAY_SECRET: secret });
  for (const body of [{ conversation: "a".repeat(600000), large: metadata, telemetry }, finalBody()]) {
    const res = response();
    await handler(request(body), res);
    assert.equal(res.statusCode, 502);
    assert.equal(res.body.receipt, undefined);
    assert.equal(res.body.summaryProofV3, undefined);
  }
  const failures = observations.filter(entry => entry.failure_reason !== "provider_skipped");
  assert.equal(failures.length, 2);
  for (const [index, entry] of failures.entries()) {
    assert.equal(entry.failure_detail, "large_token_limit");
    assert.equal(entry.summary_phase, index ? "final" : "part");
    assert.equal(entry.part_index, index ? 2 : 0);
    assert.equal(entry.part_total, 2);
    assert.equal(entry.upstream_request_id, "req_large_12345678");
    assert.ok(require("../supabase/functions/_shared/provider-failure").validate(entry));
  }
  assert.ok(!JSON.stringify(observations).includes(usefulSummary));
});

clockTest("large summary total deadline aborts a silent provider without retry or receipt", { tickMs: 1000, maxElapsedMs: 80000 }, async t => {
  let calls = 0, signal;
  setup(t, async (_url, options) => {
    calls++; signal = options.signal;
    return new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => reject(new DOMException("Timeout", "AbortError")), { once: true }));
  });
  const res = response(), started = Date.now();
  await handler(request({ conversation: "a".repeat(600000), large: metadata }), res);
  assert.equal(res.statusCode, 504);
  assert.equal(res.body.code, "summary_timeout");
  assert.equal(signal.aborted, true);
  assert.equal(calls, 1);
  assert.equal(res.body.receipt, undefined);
  assert.ok(Date.now() - started <= 75000);
});

test("large summary keeps extension request admission and CORS boundaries", async t => {
  let calls = 0; setup(t, async () => { calls++; throw new Error("Unexpected provider work"); });
  const get = response(); await handler({ method: "GET", headers: {} }, get); assert.equal(get.statusCode, 405);
  const browser = response(); await handler(request({ conversation: "a", large: metadata }, { origin: "https://example.com" }), browser);
  assert.equal(browser.statusCode, 403);
  const preflight = response(); await handler({ method: "OPTIONS", headers: { origin: "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "access-control-request-method": "POST", "access-control-request-headers": "Content-Type,X-Cap-Context-Client" } }, preflight);
  assert.equal(preflight.statusCode, 204);
  assert.equal(calls, 0);
});

test("nested provider escaping and the separate large-request rate limit stay bounded", async t => {
  setup(t);
  const body = { conversation: "\\".repeat(750000), large: metadata };
  assert.equal(protocol.validateRequest(request(body)).ok, true);
  const res = response(); await handler(request(body), res);
  assert.equal(res.statusCode, 200, "3M escaped bytes plus the envelope fit the provider bound");
  handler.__test.resetRateLimit();
  for (let n = 0; n < 32; n++) assert.equal(handler.__test.consumeRateLimit(request({}), 1000), true);
  assert.equal(handler.__test.consumeRateLimit(request({}), 1000), false);
  assert.equal(handler.__test.consumeRateLimit(request({}), 61000), true);
});

test("short last parts and compact final handoffs retain a remote answer allowance", async t => {
  const requests = [];
  setup(t, async (_url, options) => {
    requests.push(JSON.parse(options.body));
    return new Response(JSON.stringify({ choices: [{ message: { content: usefulSummary }, finish_reason: "stop" }] }), { status: 200 });
  });
  const tail = response();
  const tailText = "The latest request is to continue debugging.";
  await handler(request({ conversation: tailText,
    large: { ...metadata, index: 1, offset: metadata.totalChars - tailText.length } }), tail);
  assert.equal(tail.statusCode, 200);
  const final = response();
  await handler(request(finalBody()), final);
  assert.equal(final.statusCode, 200);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].max_tokens, 16000, "Part budgets follow the original eligible chat.");
  assert.ok(requests.every(body => body.reasoning.enabled === false));
  assert.equal(requests[1].max_tokens, 16000, "Compact part summaries must not shrink the original large chat's final answer allowance.");
});

test("only NVIDIA allows collection on both summary routes", () => {
  const shared = require("../api/summarize").__test;
  const profile = shared.getSummaryProfile("x".repeat(1000000));
  const messages = shared.getInitialSummaryMessages("ordinary chat", profile);
  const model = "nvidia/nemotron-3.5-super-vl:free";
  const ordinary = shared.getProviderRequestBody({ id: "openrouter" }, messages, profile, model);
  assert.equal(ordinary.provider.data_collection, "allow");
  assert.equal(ordinary.temperature, 1);
  assert.equal(ordinary.top_p, 0.95);
  const unrelated = shared.getProviderRequestBody({ id: "openrouter" }, messages, profile,
    "dots-studio/dots-3-note-preview:free");
  assert.equal(unrelated.provider.data_collection, "deny");
  assert.equal(unrelated.temperature, 0.1);
  assert.equal(shared.getConfiguredSummaryRoutes({ openrouterApiKey: "test", largeInput: true })[0].model, model);
});


test("validated consented multipart request records the actual provider dispatch even if the client disconnects", async t => {
  const events = []; let started;
  const dispatched = new Promise(r => { started=r; });
  setup(t, async (url,options) => {
    if (url === "https://example.invalid/telemetry") {
      const envelope=JSON.parse(options.body);
      if(envelope.kind==="multipart_checkpoint") events.push(envelope.event);
      return new Response(null,{status:204});
    }
    started(); return new Promise((_,reject)=> options.signal.addEventListener("abort",()=>reject(options.signal.reason),{once:true}));
  });
  process.env.SUPABASE_TELEMETRY_FUNCTION_URL="https://example.invalid/telemetry";
  process.env.SUPABASE_TELEMETRY_PUBLISHABLE_KEY="test-only";
  process.env.TELEMETRY_RELAY_SECRET="test-only-012345678901234567890123456789";
  const req=request({conversation:"PRIVATE",large:{...metadata,index:1,offset:650000},telemetry});
  req.query={cc_try:"3",other:"PRIVATE"};
  const res=response(),run=handler(req,res);
  await dispatched;
  assert.ok(events.some(e=>e.rank===1 && e.client_try===3 && e.part_index===1));
  assert.ok(events.some(e=>e.openrouter_dispatched));
  res.destroyed=true;res.emit("close");await run;
  assert.equal(events.at(-1).outcome,"disconnected");
  assert.equal(events.at(-1).primary_dispatched,false);
  assert.equal(new Set(events.map(e=>e.request_id)).size,1);
  assert.doesNotMatch(JSON.stringify(events),/PRIVATE|http:|https:|install_id|conversation|attempt_id/);
  events.length=0;
  const disabled=request({conversation:"PRIVATE",large:{...metadata,index:1,offset:650000}});
  process.env.OPENROUTER_ENABLED="false";
  await handler(disabled,response());assert.deepEqual(events,[]);
});
// Exercise the exported Node handler over a real HTTP response. Only the
// provider/sink and Vercel's documented request context are synthetic: the
// installed SDK itself must register an unfinished promise before any response.
test("multipart checkpoint lifetime is registered before response and outlives a slow terminal write", { timeout: 10000 }, async t => {
  const { createServer } = require("node:http");
  const { once } = require("node:events");
  const { AsyncLocalStorage } = require("node:async_hooks");
  const actualFetch = global.fetch, context = new AsyncLocalStorage();
  const key = Symbol.for("@vercel/request-context"), previous = globalThis[key];
  globalThis[key] = { get: () => context.getStore() };
  t.after(() => { if (previous === undefined) delete globalThis[key]; else globalThis[key] = previous; });
  const registered = [], writes = [];
  let releaseTerminal, handlerFinished = false, lifetimeSettled = false;
  const terminalGate = new Promise(resolve => { releaseTerminal = resolve; });
  setup(t, async (url, options) => {
    if (url !== "https://example.invalid/telemetry") return new Response(JSON.stringify({ choices: [{ message: { content: usefulSummary }, finish_reason: "stop" }] }), { status: 200 });
    const envelope = JSON.parse(options.body);
    if (envelope.kind === "multipart_checkpoint") {
      writes.push({ ...envelope.event, registered: registered.length });
      if (envelope.event.outcome) await terminalGate;
    }
    return new Response(null, { status: 204 });
  });
  process.env.SUPABASE_TELEMETRY_FUNCTION_URL = "https://example.invalid/telemetry";
  process.env.SUPABASE_TELEMETRY_PUBLISHABLE_KEY = "test-only";
  process.env.TELEMETRY_RELAY_SECRET = "test-only-012345678901234567890123456789";
  const executions = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    req.body = JSON.parse(Buffer.concat(chunks));
    req.query = Object.fromEntries(new URL(req.url, "http://localhost").searchParams);
    res.status = function (code) { this.statusCode = code; return this; };
    res.json = function (body) { this.setHeader("Content-Type", "application/json"); this.end(JSON.stringify(body)); return this; };
    context.run({ waitUntil(promise) {
      registered.push({ promise, responseStarted: res.headersSent || res.writableEnded });
      promise.then(() => { lifetimeSettled = true; });
    } }, () => {
      // Just like a raw Node HTTP listener, do not await a return value before
      // delivering its response. The request-scoped waitUntil owns the drain.
      executions.push(handler(req, res).then(() => { handlerFinished = true; }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const req = request({ conversation: "synthetic input", large: metadata, telemetry });
    const got = await actualFetch(`http://127.0.0.1:${server.address().port}/api/large-summary?cc_try=3`, {
      method: req.method, headers: req.headers, body: JSON.stringify(req.body) });
    assert.equal(got.status, 200);
    assert.ok((await got.json()).summary.startsWith(usefulSummary));
    await Promise.all(executions);
    assert.equal(handlerFinished, true);
    assert.equal(registered.length, 1);
    assert.equal(registered[0].responseStarted, false);
    assert.equal(lifetimeSettled, false);
    assert.deepEqual(writes.map(e => [e.rank, e.registered, e.client_try]), [[1,1,3],[2,1,3],[3,1,3]]);
    assert.equal(writes.at(-1).outcome, "ok");
    releaseTerminal();
    await registered[0].promise;
    assert.equal(lifetimeSettled, true);
  } finally {
    releaseTerminal();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});
