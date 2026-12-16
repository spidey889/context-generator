const assert = require("node:assert/strict");
const http = require("node:http");
const test = require("node:test");
const { clockTest } = require("./helpers/clock");
const { loadTokenHarborRoute } = require("./helpers/tokenharbor-route");
const handler = require("../api/summarize");
const { createSummaryWithFallback, getSummaryProfile } = handler.__test;

const encoder = new TextEncoder();
const frame = data => `data: ${JSON.stringify(data)}\r\n\r\n`;
const chatChunk = (text, finish_reason = null) => ({ choices: [{ index: 0, delta: { content: text }, finish_reason }] });
function responseFrom(text, chunkBytes = null) {
  const headers = { "content-type": "text/event-stream" };
  // Only the decoder boundary matrix needs three-byte transport chunks.
  // Thinking-tag tests still split tags across distinct provider delta frames.
  if (chunkBytes === null) return new Response(text, { headers });
  const bytes = encoder.encode(text);
  return new Response(new ReadableStream({ start(controller) {
    // Split inside Unicode, CRLF and JSON tokens, rather than one event per read.
    for (let i = 0; i < bytes.length; i += chunkBytes) controller.enqueue(bytes.slice(i, i + chunkBytes));
    controller.close();
  } }), { headers });
}
function configure(t) {
  const values = { OPENROUTER_ENABLED: "true", OPENROUTER_DOTS_ENABLED: "true",
    OPENROUTER_QWEN_ENABLED: "false", OPENROUTER_GEMMA_ENABLED: "false",
    MISTRAL_ENABLED: "true", OPENROUTER_API_KEY: "STREAM_TEST_KEY", GEMINI_API_KEY: undefined,
    MISTRAL_API_KEY: undefined, TELEMETRY_SIGNING_KEY: "STREAM_TEST_SECRET_0123456789abcdef" };
  const saved = Object.keys(values).map(name => [name, process.env[name]]);
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  const fetch = global.fetch;
  t.after(() => {
    global.fetch = fetch;
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });
}
const conversation = "User: Preserve our agreed project state and résumé 🧠.\n".repeat(45);

function answerStream(provider, text = "Preserve the agreed project plan.") {
  return provider === "gemini"
    ? frame({ candidates: [{ index: 0, content: { parts: [{ text }] }, finishReason: "STOP" }] })
    : frame(chatChunk(text, "stop")) + "data: [DONE]\n\n";
}

// These no-retry deadlines align to whole seconds. Retry and overdue-timer
// regressions below retain their fine clock steps and elapsed-time checks.
for (const provider of ["tokenharbor", "openrouter", "gemini", "mistral"]) {
  const firstAnswerMs = provider === "tokenharbor" ? 45000 : 30000;
  for (const phase of ["headers", "body", "json body"]) {
    clockTest(`${provider} switches after ${firstAnswerMs / 1000} seconds without answer text in ${phase}`, { tickMs: 1000 }, async t => {
      configure(t);
      const requests = [], deltas = [];
      global.fetch = async (url, options) => {
        requests.push({ url, at: Date.now(), signal: options.signal });
        if (requests.length > 1) return responseFrom(answerStream("gemini"));
        if (phase === "headers") return new Promise((_, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true }));
        return new Response(new ReadableStream({ start(controller) {
          const noise = provider === "gemini"
            ? frame({ candidates: [{ content: { parts: [{ thought: true, text: "HIDDEN_THINKING" }, { text: " \n" }] } }] })
            : frame({ choices: [{ index: 0, delta: { role: "assistant", reasoning: "HIDDEN_THINKING" } }] })
              + frame(chatChunk(" \n")) + frame({ choices: [], usage: { total_tokens: 5 } })
              + (["openrouter", "tokenharbor"].includes(provider) ? frame(chatChunk("<th")) + frame(chatChunk("ink>HIDDEN_THINKING</think>")) : "");
          controller.enqueue(encoder.encode(phase === "json body" ? "{" : ": heartbeat\n\n" + noise));
          options.signal.addEventListener("abort", () => controller.error(options.signal.reason), { once: true });
        } }), { headers: { "content-type": phase === "json body" ? "application/json" : "text/event-stream" } });
      };
      const startedAt = Date.now();
      const result = await createSummaryWithFallback({ conversation, profile: getSummaryProfile(conversation),
        openrouterApiKey: provider === "openrouter" ? "test" : undefined,
        tokenharborApiKey: provider === "tokenharbor" ? "test" : undefined,
        geminiApiKey: provider !== "mistral" ? "test" : undefined,
        mistralApiKey: provider === "mistral" ? "test" : undefined,
        requestContext: { onDelta: text => deltas.push(text) } });
      assert.equal(Date.now() - startedAt, firstAnswerMs);
      assert.equal(requests[0].signal.aborted, true);
      assert.equal(requests.length, provider === "mistral" ? 1 : 2, "Silence advances the route without retrying the silent model.");
      assert.equal(result.model, provider === "mistral" ? "local-direct" : provider === "gemini" ? "gemini-3.5-flash-lite" : "gemini-3.6-flash");
      if (requests[1]) assert.equal(requests[1].at - startedAt, firstAnswerMs);
      assert.doesNotMatch(result.summary, /HIDDEN_THINKING/);
      assert.doesNotMatch(deltas.join(""), /HIDDEN_THINKING|<think>/i);
    });
  }

  clockTest(`${provider} keeps its completion budget after an answer starts and clears the silence timer`, { tickMs: 1000 }, async t => {
    configure(t);
    let requests = 0, signal;
    const startedAt = Date.now();
    global.fetch = async (_url, options) => {
      requests++; signal = options.signal;
      return new Response(new ReadableStream({ start(controller) {
        const first = provider === "gemini"
          ? frame({ candidates: [{ content: { parts: [{ text: "Preserve " }] } }] }) : frame(chatChunk("Preserve "));
        controller.enqueue(encoder.encode(first));
        setTimeout(() => { controller.enqueue(encoder.encode(answerStream(provider, "the agreed project plan."))); controller.close(); }, 45000);
        signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
      } }), { headers: { "content-type": "text/event-stream" } });
    };
    const result = await createSummaryWithFallback({ conversation, profile: getSummaryProfile(conversation),
      openrouterApiKey: provider === "openrouter" ? "test" : undefined,
      tokenharborApiKey: provider === "tokenharbor" ? "test" : undefined,
      geminiApiKey: provider === "gemini" ? "test" : undefined,
      mistralApiKey: provider === "mistral" ? "test" : undefined,
      requestContext: { onDelta() {} } });
    assert.equal(Date.now() - startedAt, 45000);
    assert.equal(requests, 1); assert.equal(result.provider, provider);
    assert.match(result.summary, /Preserve the agreed project plan/);
    t.mock.timers.tick(45001);
    assert.equal(signal.aborted, false, "Completed requests leave neither timeout armed.");
  });
}

for (const outcome of ["primary", "backup", "invalid backup", "truncated backup", "cancel", "timeout"]) {
  clockTest("45s overlapping gateways: " + outcome, { tickMs: 1000, maxElapsedMs: 95000 }, async t => {
    configure(t);
    const calls = [], deltas = [], failures = [], start = Date.now();
    const caller = new AbortController();
    global.fetch = async (url, { signal }) => {
      const primary = url.includes("openrouter");
      calls.push({ at: Date.now() - start, signal });
      if (url.includes("googleapis")) return responseFrom(answerStream("gemini"));
      if (!primary && outcome === "cancel") caller.abort();
      if (!primary && outcome === "invalid backup") return responseFrom(answerStream("tokenharbor", ""));
      if (!primary && outcome === "truncated backup") return responseFrom(frame(chatChunk("Only half the project", "length")) + "data: [DONE]\n\n");
      const wins = primary ? ["primary", "invalid backup", "truncated backup"].includes(outcome) : outcome === "backup";
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(encoder.encode(frame(chatChunk(primary ? "Primary " : "Backup "))));
        signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
        if (wins) setTimeout(() => {
          controller.enqueue(encoder.encode(answerStream("openrouter", "completed the project handoff.")));
          controller.close();
        }, primary ? 50000 : 1000);
      }}), { headers: { "content-type": "text/event-stream" } });
    };
    const pending = createSummaryWithFallback({ conversation, profile: getSummaryProfile(conversation),
      openrouterApiKey: "test", tokenharborApiKey: "test", geminiApiKey: "test",
      requestContext: { signal: caller.signal, onDelta: delta => deltas.push(delta), onProviderFailure: event => failures.push(event) } });
    if (outcome === "cancel") {
      await assert.rejects(pending, { name: "AbortError" });
      assert.ok(calls.every(call => call.signal.aborted));
    } else {
      const result = await pending;
      if (outcome === "timeout") {
        assert.equal(result.provider, "gemini");
        assert.equal(calls[2].at, 90000);
      } else {
        const backup = outcome === "backup";
        assert.equal(result.provider, backup ? "tokenharbor" : "openrouter");
        assert.match(result.summary, backup ? /Backup completed/ : /Primary completed/);
        assert.equal(result.fallback.used, backup);
        assert.equal(calls[backup ? 0 : 1].signal.aborted, true);
        assert.equal(calls[backup ? 1 : 0].signal.aborted, false);
        assert.deepEqual(deltas, ["Primary "]);
        assert.equal(failures.length, outcome === "invalid backup" ? 1 : 0);
      }
    }
    assert.deepEqual(calls.map(call => call.at), outcome === "timeout" ? [0, 45000, 90000] : [0, 45000]);
  });
}

for (const scenario of ["primary limited", "backup limited", "both limited", "second key", "slow setup"]) {
  clockTest("overlap recovery: " + scenario, { tickMs: 1000, maxElapsedMs: 96000 }, async t => {
    configure(t);
    const start = Date.now(), calls = [], resets = [];
    if (scenario === "slow setup") {
      const stringify = JSON.stringify;
      let delayed = false;
      t.mock.method(JSON, "stringify", function(value, ...args) {
        if (!delayed && value?.messages && value?.model) {
          delayed = true;
          t.mock.timers.tick(1000);
        }
        return stringify(value, ...args);
      });
    }
    global.fetch = async (url, { signal }) => {
      calls.push(Date.now() - start);
      if (url.includes("googleapis")) return responseFrom(answerStream("gemini"));
      const primary = url.includes("openrouter");
      if (!primary && scenario === "primary limited") return new Response("", { status: 403 });
      if (!primary && scenario === "second key" && calls.length === 2) {
        await new Promise(resolve => setTimeout(resolve, 5000));
        return new Response("", { status: 403 });
      }
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(encoder.encode(frame(chatChunk(primary ? "Primary " : "Backup "))));
        signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
        if (scenario === "slow setup" || (!primary && scenario === "second key")) return;
        setTimeout(() => {
          const reason = scenario === "second key" ? "stop" : "length";
          const text = primary && scenario === "backup limited" ? "" : "preserve the agreed project plan.";
          if (text) controller.enqueue(encoder.encode(frame(chatChunk(text, reason)) + "data: [DONE]\n\n"));
          controller.close();
        }, primary ? 60000 : 1000);
      }}), { headers: { "content-type": "text/event-stream" } });
    };
    const result = await createSummaryWithFallback({ conversation, profile: getSummaryProfile(conversation),
      openrouterApiKey: "test", tokenharborApiKey: "test", geminiApiKey: "test",
      tokenharborBackupApiKey: scenario === "second key" ? "other" : undefined,
      requestContext: { onDelta() {}, onStart: () => resets.push(Date.now() - start) } });
    if (scenario === "slow setup") {
      assert.deepEqual(calls, [1000, 45000, 90000]);
      return;
    }
    assert.equal(result.provider, scenario === "backup limited" || scenario === "both limited" ? "tokenharbor" : "openrouter");
    if (scenario === "second key") assert.equal(result.tokenharborMs, 15000);
    else assert.ok(result.qualityFlags.includes("token_limit"));
    assert.deepEqual(resets, [0]);
    assert.deepEqual(calls, scenario === "second key" ? [0, 45000, 50000] : [0, 45000]);
  });
}

clockTest("silent OpenRouter advances at 30s, then DeepSeek gets its own 45s before Gemini", { tickMs: 1000, maxElapsedMs: 90000 }, async t => {
  configure(t);
  const requests = [];
  const startedAt = Date.now();
  global.fetch = async (url, options) => {
    const model = JSON.parse(options.body).model;
    requests.push({ model, at: Date.now() - startedAt, signal: options.signal });
    if (url.includes("openrouter") || url.includes("tokenharbor")) return new Promise((_, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true }));
    return responseFrom(answerStream("gemini"));
  };
  const result = await createSummaryWithFallback({ conversation, profile: getSummaryProfile(conversation),
    tokenharborApiKey: "test-main", tokenharborBackupApiKey: "test-backup", openrouterApiKey: "test-openrouter", geminiApiKey: "test-gemini",
    requestContext: { onDelta() {} } });
  assert.deepEqual(requests.map(({ model, at }) => ({ model, at })), [
    { model: "nvidia/nemotron-3.5-super-vl:free", at: 0 },
    { model: "deepseek-v4.1-flash:free", at: 30000 },
    { model: undefined, at: 75000 }
  ]);
  assert.equal(requests[0].signal.aborted, true);
  assert.equal(requests[1].signal.aborted, true);
  assert.equal(requests[2].signal.aborted, false);
  assert.equal(result.model, "gemini-3.6-flash");
  assert.equal(result.tokenharborMs, 45000);
  assert.equal(result.openrouterMs, 30000);
});

test("DeepSeek can finish thinking after 30s within its existing 45s slice", async t => {
  configure(t);
  const { createSummaryWithFallback: createDeepSeekSummary } = loadTokenHarborRoute("deepseek-v4.1-flash:free");
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  let calls = 0;
  const deltas = [];
  global.fetch = async (url, options) => {
    calls++;
    if (url.includes("openrouter")) return new Response("", { status: 429 });
    if (calls === 2) {
      assert.equal(JSON.parse(options.body).model, "deepseek-v4.1-flash:free");
      t.mock.timers.setTime(Date.now() + 35000);
    }
    return responseFrom(frame({ choices: [{ index: 0, delta: { reasoning_content: "PRIVATE_THINKING" } }] })
      + answerStream("tokenharbor", "The green triangle is ready for inspection."));
  };
  const result = await createDeepSeekSummary({ conversation, profile: getSummaryProfile(conversation),
    tokenharborApiKey: "test", openrouterApiKey: "test", requestContext: { onDelta: delta => deltas.push(delta) } });
  assert.equal(calls, 2, "After OpenRouter rejection DeepSeek keeps its own thinking allowance");
  assert.equal(result.model, "deepseek-v4.1-flash:free");
  assert.match(result.summary, /green triangle/);
  assert.doesNotMatch(JSON.stringify({ result, deltas }), /PRIVATE_THINKING/);
});

test("a late answer cannot beat an overdue silence timer", async t => {
  configure(t);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  let requests = 0;
  global.fetch = async () => {
    if (++requests === 1) t.mock.timers.setTime(Date.now() + 30000);
    return responseFrom(answerStream("gemini"));
  };
  const result = await createSummaryWithFallback({ conversation, profile: getSummaryProfile(conversation),
    geminiApiKey: "test", requestContext: { onDelta() {} } });
  assert.equal(requests, 2);
  assert.equal(result.model, "gemini-3.5-flash-lite");
});

test("all provider routes stream one request, preserving Unicode, usage and answer-only text", async t => {
  configure(t);
  for (const provider of ["tokenharbor", "openrouter", "gemini", "mistral"]) {
    const deltas = [], calls = [];
    global.fetch = async (url, options) => {
      calls.push({ url, body: JSON.parse(options.body) });
      return responseFrom(provider === "gemini"
        ? frame({ candidates: [{ index: 0, content: { parts: [{ text: "HIDDEN_THINKING", thought: true }, { text: "Preserve résumé 🧠. " }] } }] })
          + frame({ candidates: [{ index: 0, content: { parts: [{ text: "Continue the agreed work." }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 12, thoughtsTokenCount: 3, totalTokenCount: 65 } })
        : ": processing\r\n\r\n" + frame({ choices: [{ index: 0, delta: { reasoning: "HIDDEN_THINKING" } }] })
          + frame(chatChunk("Preserve résumé 🧠. ")) + frame(chatChunk("Continue the agreed work.", "stop"))
          + frame({ choices: [], usage: { prompt_tokens: 50, completion_tokens: 12, total_tokens: 62 } }) + "data: [DONE]\r\n\r\n", 3);
    };
    const result = await createSummaryWithFallback({ conversation, profile: getSummaryProfile(conversation),
      openrouterApiKey: provider === "openrouter" ? "test" : undefined,
      tokenharborApiKey: provider === "tokenharbor" ? "test" : undefined,
      geminiApiKey: provider === "gemini" ? "test" : undefined,
      mistralApiKey: provider === "mistral" ? "test" : undefined,
      requestContext: { onDelta: text => deltas.push(text) } });
    assert.equal(calls.length, 1, provider);
    assert.equal(result.provider, provider);
    assert.equal(deltas.join(""), "Preserve résumé 🧠. Continue the agreed work.");
    assert.doesNotMatch(result.summary, /HIDDEN_THINKING/);
    assert.equal(result.usage.promptTokens, 50);
    assert.equal(result.usage.completionTokens, provider === "gemini" ? 15 : 12);
    if (provider === "gemini") assert.match(calls[0].url, /:streamGenerateContent\?alt=sse$/);
    else assert.equal(calls[0].body.stream, true);
  }
});

test("gateway previews exclude split thinking blocks and their near-completion headings", async t => {
  configure(t);
  for (const provider of ["tokenharbor", "openrouter"]) {
    const deltas = [];
    global.fetch = async () => responseFrom(frame(chatChunk("<th"))
      + frame(chatChunk("ink>PRIVATE_THINKING\n📦 KEY CONTEXT\nHidden plan\n🔁 NEXT STEP\n</TH"))
      + frame(chatChunk("INK>Preserve résumé 🧠. <thi"))
      + frame(chatChunk("nk>SECOND_PRIVATE_BLOCK</think>Keep <thing> literal. "))
      + answerStream(provider, "Continue the agreed work."));
    const result = await createSummaryWithFallback({ conversation, profile: getSummaryProfile(conversation),
      tokenharborApiKey: provider === "tokenharbor" ? "test" : undefined,
      openrouterApiKey: provider === "openrouter" ? "test" : undefined,
      requestContext: { onDelta: text => deltas.push(text) } });
    const answer = "Preserve résumé 🧠. Keep <thing> literal. Continue the agreed work.";
    assert.equal(result.provider, provider);
    assert.equal(deltas.join(""), answer, "Thinking must not leak or trigger the worker's near-completion hint");
    assert.ok(result.summary.includes(answer));
    assert.doesNotMatch(JSON.stringify({ deltas, summary: result.summary }), /PRIVATE|<think>|Hidden plan/i);
  }
});

test("Mistral mixed string and text-block deltas preserve the answer without reasoning", async t => {
  configure(t);
  const deltas = [];
  let calls = 0;
  global.fetch = async () => {
    calls++;
    return responseFrom(frame(chatChunk("Preserve "))
      + frame(chatChunk([
        { type: "thinking", thinking: [{ type: "text", text: "HIDDEN_THINKING" }] },
        { type: "text", text: "résumé 🧠. " },
        { type: "text", text: "Deployment must wait for Linux tests." }
      ], "stop"))
      + frame({ choices: [], usage: { prompt_tokens: 50, completion_tokens: 12, total_tokens: 62 } })
      + "data: [DONE]\r\n\r\n");
  };
  const result = await createSummaryWithFallback({ conversation, profile: getSummaryProfile(conversation),
    mistralApiKey: "test", requestContext: { onDelta: text => deltas.push(text) } });
  const answer = "Preserve résumé 🧠. Deployment must wait for Linux tests.";
  assert.equal(calls, 1);
  assert.equal(result.provider, "mistral");
  assert.equal(deltas.join(""), answer);
  assert.ok(result.summary.includes(answer));
  assert.doesNotMatch(result.summary, /HIDDEN_THINKING/);
  assert.equal(result.usage.totalTokens, 62);
});

clockTest("failed and truncated streams cannot become summaries; retry resets and complete local recovery survive", async t => {
  configure(t);
  let calls = 0, resets = 0;
  const requestTimes = [];
  global.fetch = async () => {
    requestTimes.push(Date.now());
    return ++calls === 1
      ? responseFrom(frame(chatChunk("REJECTED_PARTIAL")) + frame({ error: { code: 503, message: "PRIVATE_PROVIDER_ERROR" } }))
      : responseFrom(frame(chatChunk("Keep the accepted project plan.", "stop")) + "data: [DONE]\n\n");
  };
  const result = await createSummaryWithFallback({ conversation, profile: getSummaryProfile(conversation), openrouterApiKey: "test",
    requestContext: { onDelta() {}, onStart: () => resets++ } });
  assert.equal(calls, 2);
  assert.equal(resets, 2);
  assert.equal(requestTimes[1] - requestTimes[0], 450, "Retry backoff is preserved in simulated time.");
  assert.doesNotMatch(result.summary, /REJECTED_PARTIAL|PRIVATE_PROVIDER_ERROR/);
  for (const stream of [frame(chatChunk("TRUNCATED")), "data: {broken}\n\n",
    frame(chatChunk("TRUNCATED", "stop")), frame({ error: { code: 403 } })]) {
    global.fetch = async () => responseFrom(stream);
    const recovered = await createSummaryWithFallback({ conversation, profile: getSummaryProfile(conversation),
      mistralApiKey: "test", requestContext: { onDelta() {} } });
    assert.equal(recovered.model, "local-direct");
    assert.ok(recovered.summary.includes(conversation.trim().split("\n").map(line => `> ${line}`).join("\n")));
    assert.doesNotMatch(recovered.summary, /TRUNCATED/);
  }
});

test("a stalled streamed provider remains bounded by the existing deadline", async t => {
  configure(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-10-08T10:00:00Z") });
  let aborted = false, requests = 0;
  global.fetch = async (_url, options) => {
    requests++;
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(encoder.encode(frame(chatChunk("UNACCEPTED_PARTIAL"))));
      options.signal.addEventListener("abort", () => { aborted = true; controller.error(options.signal.reason); }, { once: true });
    } }), { headers: { "content-type": "text/event-stream" } });
  };
  const result = await createSummaryWithFallback({ conversation, profile: getSummaryProfile(conversation), mistralApiKey: "test",
    requestContext: { onDelta: () => t.mock.timers.setTime(Date.now() + 90000) } });
  assert.equal(aborted, true);
  assert.equal(requests, 1);
  assert.equal(result.model, "local-direct");
  assert.doesNotMatch(result.summary, /UNACCEPTED_PARTIAL/);
});

test("one HTTP call delivers real deltas before completion and the signed final result after completion", async t => {
  configure(t);
  let upstreamCalls = 0, release;
  const finish = new Promise(resolve => { release = resolve; });
  global.fetch = async () => {
    upstreamCalls++;
    return new Response(new ReadableStream({ async start(controller) {
      controller.enqueue(encoder.encode(frame(chatChunk("Preserve résumé 🧠. "))));
      await finish;
      controller.enqueue(encoder.encode(frame(chatChunk("Continue the agreed work.", "stop")) + "data: [DONE]\n\n"));
      controller.close();
    } }), { headers: { "content-type": "text/event-stream" } });
  };
  let apiCalls = 0;
  const server = http.createServer(async (req, res) => {
    apiCalls++;
    let body = ""; for await (const chunk of req) body += chunk;
    req.body = body;
    res.status = code => { res.statusCode = code; return res; };
    res.json = payload => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(payload)); };
    await handler(req, res);
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { release(); server.closeAllConnections(); server.close(); });
  let notePreview;
  const preview = new Promise(resolve => { notePreview = resolve; });
  let wire = "", completed = false;
  const complete = new Promise((resolve, reject) => {
    const request = http.request({ hostname: "127.0.0.1", port: server.address().port, method: "POST", headers: {
      "content-type": "application/json", accept: "application/x-ndjson", "x-cap-context-client": "cap-context-extension/1",
      "x-forwarded-for": "203.0.113.244"
    } }, response => {
      response.setEncoding("utf8");
      response.on("data", chunk => { wire += chunk; if (wire.includes('"type":"delta"')) notePreview(); });
      response.on("end", () => { completed = true; resolve(); });
      response.on("error", reject);
    });
    request.on("error", reject);
    request.end(JSON.stringify({ conversation, telemetry: {
      attempt_id: "11111111-1111-4111-8111-111111111111", install_id: "22222222-2222-4222-8222-222222222222",
      attempted_at: new Date().toISOString(), source_platform: "claude", destination_platform: "chatgpt", extension_version: "1.4.11",
      character_count: conversation.length, status: "started", last_stage: "summary_request_started", failure_reason: null
    } }));
  });
  await Promise.race([preview, complete.then(() => { throw new Error(`No streamed preview: ${wire}`); })]);
  assert.equal(completed, false);
  assert.ok(!wire.includes('"type":"result"'));
  release(); await complete;
  const events = wire.trim().split("\n").map(JSON.parse);
  const final = events.at(-1);
  assert.equal(final.type, "result");
  assert.match(final.data.summary, /Preserve résumé 🧠\. Continue the agreed work/);
  assert.ok(final.data.summaryProofV3);
  assert.equal(apiCalls, 1);
  assert.equal(upstreamCalls, 1);
});
