const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const test = require("node:test");
const { clockTest } = require("./helpers/clock");
const handler = require("../api/summarize");

const FLASH = "gemini-3.6-flash";
const LITE = "gemini-3.5-flash-lite";
const HYDROGEN = "gemini-4-hydrogen";
const NVIDIA = "nvidia/nemotron-3.5-super-vl:free";
const DEEPSEEK = "deepseek-v4.1-flash:free";
const MISTRAL = "ministral-14b-2512";
const CONVERSATION = "User: Windows passed. Linux is pending. Do not deploy.\n".repeat(220);
const FLASH_ANSWER = "Windows passed. Linux checks are pending. Deployment remains blocked.";
const HYDROGEN_ANSWER = "Deployment remains blocked. Windows passed; Linux checks are pending.";
const PRIVATE_THOUGHT = "this private mock thought must not be relayed";
const BUDGET_URL = "https://funded-budget.invalid";
const TELEMETRY_URL = "https://telemetry.invalid";
const KEY = "fixture-only-google-key";
const SIGNING_KEY = "fixture-only-signing-secret-000000000000";
const ID = "11111111-1111-4111-8111-111111111111";
let ip = 0;

async function advanceGeminiClock(t, milliseconds) {
  for (let elapsed = 0; elapsed < milliseconds; elapsed += 100) {
    await new Promise(setImmediate);
    t.mock.timers.tick(100);
  }
  // End simulated routing time here. Real receipt signing uses an OS worker
  // queue, and host load should not eat the provider's fake clock budget.
  await new Promise(setImmediate);
}

function fixture(t, {
  environment = "production", flag = null, legacyFlag, boundModels = true, streaming = true, finish = {},
  denyReservation = 0, callRoutes = {}, free = false, mistral = false,
  telemetry = false, reserveDelay = {}, transcript = { conversation: CONVERSATION }
} = {}) {
  const env = {
    VERCEL_ENV: environment, GEMINI_PARALLEL_PREVIEW_ENABLED: flag ?? undefined,
    GEMINI_HYDROGEN_HEDGE_ENABLED: legacyFlag, GEMINI_API_KEY: KEY,
    OPENROUTER_ENABLED: free ? "true" : "false",
    OPENROUTER_DOTS_ENABLED: "true", OPENROUTER_QWEN_ENABLED: "false", OPENROUTER_GEMMA_ENABLED: "false",
    OPENROUTER_MAIN_API_KEY: free ? "fixture-only-openrouter" : undefined, OPENROUTER_API_KEY: undefined,
    TOKENHARBOR_API_KEY: free ? "fixture-only-tokenharbor" : undefined, TOKENHARBOR_BACKUP_API_KEY: undefined,
    MISTRAL_API_KEY: mistral ? "fixture-only-mistral" : undefined, MISTRAL_ENABLED: "true",
    KV_REST_API_URL: BUDGET_URL, KV_REST_API_TOKEN: "fixture-only-budget", FUNDED_SUMMARY_IP_DAILY_UNITS: "2000000",
    FUNDED_SUMMARY_GLOBAL_DAILY_UNITS: "10000000", SUPABASE_TELEMETRY_FUNCTION_URL: telemetry ? TELEMETRY_URL : undefined,
    SUPABASE_TELEMETRY_PUBLISHABLE_KEY: "fixture-only-publishable", TELEMETRY_RELAY_SECRET: "fixture-only-relay-secret-000000000000000",
    TELEMETRY_SIGNING_KEY: SIGNING_KEY
  };
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  const apply = values => Object.entries(values).forEach(([key, value]) => {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  });
  apply(env);
  t.after(() => apply(saved));
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "warn", () => {});
  t.mock.method(console, "error", () => {});

  const startedAt = Date.now();
  const calls = [], reservations = [], aborted = [], logs = [], unknown = [], events = [];
  let inFlight = 0, highWater = 0;
  t.mock.method(global, "fetch", async (url, options) => {
    const body = JSON.parse(options.body);
    if (url === BUDGET_URL) {
      // Production shares Redis with the traffic monitor. Its counter must
      // never consume a simulated provider reservation or delay its reply.
      if (body[0] === "EVAL" && body[4] === "cap-context:traffic:v1:summary") return Response.json({ result: 1 });
      reservations.push({ time: Date.now() - startedAt, units: body[5] });
      const number = reservations.length;
      if (reserveDelay[number]) await new Promise(resolve => setTimeout(resolve, reserveDelay[number]));
      return Response.json({ result: [denyReservation].flat().includes(number) ? 0 : 1 });
    }
    if (url === TELEMETRY_URL) {
      logs.push(body);
      return new Response(null, { status: 204 });
    }
    const model = url.match(/^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models\/([^:]+):/)?.[1] || body.model;
    if (!model || !Object.hasOwn(callRoutes, model)) {
      unknown.push({ model, url });
      throw new Error("Network prohibited in Gemini pilot fixture");
    }
    const spec = callRoutes[model];
    const call = { model, time: Date.now() - startedAt, url, body, options };
    calls.push(call);
    highWater = Math.max(highWater, ++inFlight);
    let completed = false;
    const done = () => {
      if (completed) return;
      completed = true;
      options.signal.removeEventListener("abort", onAbort);
      inFlight--;
    };
    let stop;
    const onAbort = () => {
      if (completed) return;
      aborted.push(model);
      done();
      stop?.();
    };
    options.signal.addEventListener("abort", onAbort, { once: true });
    if (streaming && spec.text && model.startsWith("gemini-")) {
      return new Response(new ReadableStream({
        start(controller) {
          const push = part => controller.enqueue(new TextEncoder().encode("data: " + JSON.stringify(part) + "\n\n"));
          push({ candidates: [{ content: { parts: [{ thought: true, text: PRIVATE_THOUGHT }] } }] });
          const preview = setTimeout(() => {
            push({ candidates: [{ content: { parts: [{ text: spec.text }] } }] });
          }, 100);
          const complete = setTimeout(() => {
            push({ candidates: [{ finishReason: finish[model] ?? "STOP" }] });
            done();
            controller.close();
          }, spec.ms);
          stop = () => {
            clearTimeout(preview);
            clearTimeout(complete);
            controller.error(options.signal.reason);
          };
        }
      }), { headers: { "content-type": "text/event-stream" } });
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        done();
        if (spec.status) return resolve(Response.json({ error: { code: spec.status, message: "private fake error" } }, { status: spec.status }));
        if (spec.invalidJson) return resolve(new Response("{"));
        if (model.startsWith("gemini-")) return resolve(Response.json({ candidates: [{
          content: { parts: [{ thought: true, text: PRIVATE_THOUGHT }, { text: spec.text }] },
          finishReason: finish[model] ?? "STOP"
        }] }));
        resolve(Response.json({ choices: [{ message: { content: spec.text }, finish_reason: "stop" }] }));
      }, spec.ms);
      stop = () => { clearTimeout(timer); reject(options.signal.reason); };
    });
  });

  const res = new EventEmitter();
  res.writableEnded = false;
  Object.assign(res, {
    statusCode: 200,
    setHeader() {},
    status(code) { this.statusCode = code; return this; },
    json(data) { events.push({ type: "result", data }); this.writableEnded = true; },
    write(chunk) { if (chunk.trim()) events.push(JSON.parse(chunk)); },
    end(chunk) { if (chunk) this.json(JSON.parse(chunk)); this.writableEnded = true; }
  });
  const transfer = {
    attempt_id: ID, install_id: ID, attempted_at: new Date(startedAt).toISOString(),
    source_platform: "chatgpt", destination_platform: "claude",
    extension_version: "40.0.1", status: "started", last_stage: "capture_started"
  };
  const request = handler({
    method: "POST", body: { ...transcript, ...(telemetry ? { telemetry: transfer } : {}) }, headers: {
      Origin: "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "content-type": "application/json", "x-cap-context-client": "cap-context-extension/1",
      "x-forwarded-for": "192.0.2." + ++ip, accept: `${streaming ? "application/x-ndjson" : "application/json"}${boundModels ? "; cap-bound-models=1" : ""}`
    }
  }, res);
  return {
    res, events, request, calls, aborted, reservations, logs, transfer,
    get highWater() { return highWater; },
    result(expectedModels, winner, expectedAnswer) {
      assert.deepEqual(unknown, []);
      assert.deepEqual(calls.map(call => call.model), expectedModels);
      const final = events.filter(event => event.type === "result");
      assert.equal(final.length, 1, "one final response, with no later overwrite");
      assert.equal(final[0].data.timing.model, winner);
      assert.deepEqual(final[0].data.timing.modelsTried,
        expectedModels.filter((model, index) => expectedModels.indexOf(model) === index));
      if (expectedAnswer) assert.ok(final[0].data.summary.includes(expectedAnswer));
      assert.doesNotMatch(JSON.stringify(events), /this private mock thought|private fake error/);
      return final[0].data;
    }
  };
}

test("production races both Gemini models without a flag, including the legacy worker response", { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const f = fixture(t, { environment: "production", flag: null, boundModels: false, telemetry: true, callRoutes: {
    [FLASH]: { ms: 5000, text: FLASH_ANSWER }, [HYDROGEN]: { ms: 500, text: HYDROGEN_ANSWER }
  } });
  await advanceGeminiClock(t, 6000);
  await f.request;
  const data = f.result([FLASH, HYDROGEN], undefined, HYDROGEN_ANSWER);
  assert.deepEqual(f.calls.map(c => c.time), [0, 0]);
  assert.equal(f.reservations.length, 2);
  assert.deepEqual(f.aborted, [FLASH]);
  assert.deepEqual(data.timing.geminiRacePeer, { model: FLASH, outcome: "cancelled" });
  assert.equal(data.summaryModel, HYDROGEN);
  assert.equal(data.summaryProofV3, undefined, "pre-scope worker must queue proof/time without a model");
  const receipt = { ...f.transfer, last_stage: "summary_completed", summary_proof: data.summaryProofV2,
    summary_confirmed_at: data.summaryConfirmedAt };
  const { verifySummaryReceipt } = await import("../supabase/functions/_shared/summary-proof.mjs");
  assert.deepEqual(await verifySummaryReceipt(receipt, SIGNING_KEY), { model: HYDROGEN });
});

for (const [name, flag, legacyFlag, boundModels] of [
  ["preview switch missing", null, undefined, true],
  ["retired delayed-pilot flag", null, "true", true],
  ["preview without a bound-receipt worker", "true", undefined, false]
]) {
  clockTest(name + " keeps an isolated preview sequential", { tickMs: 100 }, async t => {
    const f = fixture(t, { environment: "preview", flag, legacyFlag, boundModels, streaming: false, callRoutes: {
      [FLASH]: { ms: 22000, status: 429 }, [LITE]: { ms: 800, text: FLASH_ANSWER }
    } });
    await f.request;
    f.result([FLASH, LITE], LITE, FLASH_ANSWER);
    assert.equal(f.highWater, 1);
    assert.equal(f.reservations.length, 2);
    assert.deepEqual(f.calls.map(call => call.time), [0, 22000]);
  });
}

clockTest("an explicitly enabled preview can race when the client binds receipts", { tickMs: 100 }, async t => {
  const f = fixture(t, { environment: "preview", flag: "true", streaming: false, callRoutes: {
    [FLASH]: { ms: 500, text: FLASH_ANSWER }, [HYDROGEN]: { ms: 200, text: HYDROGEN_ANSWER }
  } });
  await f.request;
  const data = f.result([FLASH, HYDROGEN], HYDROGEN, HYDROGEN_ANSWER);
  assert.deepEqual(data.timing.geminiRacePeer, { model: FLASH, outcome: "cancelled" });
});

for (const winner of [FLASH, HYDROGEN]) {
  test(winner + " can win the simultaneous pair and sign only the accepted result", { timeout: 5000 }, async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    const f = fixture(t, { telemetry: true, callRoutes: {
      [FLASH]: { ms: winner === FLASH ? 4500 : 51000, text: FLASH_ANSWER },
      [HYDROGEN]: { ms: winner === HYDROGEN ? 4500 : 51000, text: HYDROGEN_ANSWER }
    } });
    await advanceGeminiClock(t, 5000);
    await f.request;
    const answer = winner === FLASH ? FLASH_ANSWER : HYDROGEN_ANSWER;
    const loser = winner === FLASH ? HYDROGEN : FLASH;
    const data = f.result([FLASH, HYDROGEN], winner, answer);
    assert.deepEqual(data.timing.geminiRacePeer, { model: loser, outcome: "cancelled" });
    assert.ok(!data.summary.includes(winner === FLASH ? HYDROGEN_ANSWER : FLASH_ANSWER));
    assert.deepEqual(f.calls.map(c => c.time), [0, 0], "no intentional delay between lanes");
    assert.equal(data.timing.geminiMs, 4500);
    assert.equal(data.timing.providerMs, 4500);
    assert.equal(f.highWater, 2);
    assert.deepEqual(f.aborted, [loser]);
    assert.deepEqual(f.events.map(e => e.type), ["reset", "result"], "no mixed or unfinished preview text");
    for (const call of f.calls) {
      assert.equal(call.options.headers["x-goog-api-key"], KEY);
      assert.equal(call.body.store, false);
      assert.equal(JSON.parse(call.body.contents[0].parts[0].text).conversation, CONVERSATION);
      assert.match(call.url, /:streamGenerateContent\?alt=sse$/);
    }
    assert.deepEqual(f.reservations.map(r => r.units), f.calls.map(c =>
      Buffer.byteLength(c.options.body) + c.body.generationConfig.maxOutputTokens));
    assert.equal(f.calls[1].body.generationConfig.thinkingConfig.thinkingLevel, "LOW");
    assert.equal(f.calls[1].body.generationConfig.maxOutputTokens, f.calls[0].body.generationConfig.maxOutputTokens);
    assert.deepEqual(f.calls[0].body.systemInstruction, f.calls[1].body.systemInstruction);
    assert.deepEqual(f.calls[0].body.contents, f.calls[1].body.contents);
    assert.equal(data.summaryModel, winner);
    const { verifySummaryReceipt } = await import("../supabase/functions/_shared/summary-proof.mjs");
    const receipt = { ...f.transfer, summary_proof: data.summaryProofV3, summary_confirmed_at: data.summaryConfirmedAt };
    assert.deepEqual(await verifySummaryReceipt(receipt, SIGNING_KEY), { model: winner });
    assert.equal(await verifySummaryReceipt({ ...receipt, model: loser }, SIGNING_KEY), null);
    assert.equal(f.logs.some(log => log.event.model === loser && log.event.request_attempt === 1), false,
      "intentional loser cancellation is not a provider failure");
  });
}

for (const kind of ["429", "temporary", "malformed", "refusal", "token cap"]) {
  clockTest("a fast " + kind + " cannot beat the other valid Gemini candidate", { tickMs: 100 }, async t => {
    const first = { ms: 1000, ...(kind === "429" ? { status: 429 } : kind === "temporary" ? { status: 503 }
      : kind === "malformed" ? { invalidJson: true }
      : { text: kind === "refusal" ? "I cannot provide that summary." : FLASH_ANSWER }) };
    const f = fixture(t, { streaming: false, finish: { [FLASH]: kind === "token cap" ? "MAX_TOKENS" : "STOP" }, callRoutes: {
      [FLASH]: first, [HYDROGEN]: { ms: 5000, text: HYDROGEN_ANSWER }
    } });
    await f.request;
    const data = f.result([FLASH, HYDROGEN], HYDROGEN, HYDROGEN_ANSWER);
    assert.deepEqual(data.timing.geminiRacePeer, { model: FLASH, outcome: "failed" });
    assert.equal(f.highWater, 2);
    assert.deepEqual(f.calls.map(c => c.time), [0, 0]);
    assert.equal(f.reservations.length, 2, "no retry or third model");
  });
}

clockTest("unavailable Hydrogen entitlement does not stop the funded Flash peer", { tickMs: 100 }, async t => {
  const f = fixture(t, { streaming: false, callRoutes: {
    [FLASH]: { ms: 900, text: FLASH_ANSWER }, [HYDROGEN]: { ms: 100, status: 403 }
  } });
  await f.request;
  const data = f.result([FLASH, HYDROGEN], FLASH, FLASH_ANSWER);
  assert.deepEqual(data.timing.geminiRacePeer, { model: HYDROGEN, outcome: "failed" });
  assert.deepEqual(f.calls.map(c => c.time), [0, 0]);
  assert.equal(f.reservations.length, 2, "no third request after the entitled peer succeeds");
});

for (const [denied, winner] of [[1, HYDROGEN], [2, FLASH]]) {
  clockTest("one denied reservation still allows a valid peer", { tickMs: 100 }, async t => {
    const f = fixture(t, { denyReservation: denied, callRoutes: {
      [FLASH]: { ms: 2100, text: FLASH_ANSWER }, [HYDROGEN]: { ms: 1000, text: HYDROGEN_ANSWER }
    } });
    await f.request;
    f.result([winner], winner, winner === FLASH ? FLASH_ANSWER : HYDROGEN_ANSWER);
    assert.equal(f.reservations.length, 2);
    assert.equal(f.highWater, 1);
  });
}

clockTest("a refusal of both Gemini reservations dispatches no paid work", { tickMs: 100 }, async t => {
  const f = fixture(t, { denyReservation: [1, 2], mistral: true });
  await f.request;
  f.result([], "local-direct");
  assert.equal(f.reservations.length, 2);
});

clockTest("one refused reservation and one failed candidate leave exact local carry", { tickMs: 100 }, async t => {
  const f = fixture(t, { denyReservation: 2, mistral: true, callRoutes: { [FLASH]: { ms: 900, status: 429 } } });
  await f.request;
  f.result([FLASH], "local-direct", "> User: Windows passed. Linux is pending. Do not deploy.");
  assert.equal(f.reservations.length, 2, "quota denial keeps subsequent funded work closed");
});

clockTest("a winner while its peer reservation is pending never starts that peer", { tickMs: 100 }, async t => {
  const f = fixture(t, { streaming: false, reserveDelay: { 2: 400 }, callRoutes: {
    [FLASH]: { ms: 200, text: FLASH_ANSWER }
  } });
  await f.request;
  await new Promise(resolve => setTimeout(resolve, 500)); // allow the reserved work to settle
  assert.equal(f.result([FLASH], FLASH, FLASH_ANSWER).timing.geminiRacePeer, undefined);
  assert.equal(f.highWater, 1);
  assert.equal(f.reservations.length, 2, "an atomic reservation that might have committed is not refunded");
});

test("the rejected Hydrogen and fallback Lite have distinct fixed diagnostic positions", { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const f = fixture(t, { telemetry: true, mistral: true, finish: { [HYDROGEN]: "MAX_TOKENS" }, callRoutes: {
    [FLASH]: { ms: 2100, status: 429 }, [HYDROGEN]: { ms: 1000, text: HYDROGEN_ANSWER },
    [LITE]: { ms: 500, status: 429 }, [MISTRAL]: { ms: 100, text: FLASH_ANSWER }
  } });
  await advanceGeminiClock(t, 3100);
  await f.request;
  f.result([FLASH, HYDROGEN, LITE, MISTRAL], MISTRAL, FLASH_ANSWER);
  const failures = f.logs.filter(log => log.event.request_attempt === 1);
  assert.deepEqual(failures.map(({ event }) => [event.model, event.route_index, event.failure_reason]), [
    [HYDROGEN, 2, "provider_output_rejected"], [FLASH, 1, "provider_http_error"], [LITE, 3, "provider_http_error"]
  ]);
  assert.equal(failures[0].event.failure_detail, "stream_incomplete");
  assert.equal(failures[0].event.finish_reason, "length");
  assert.doesNotMatch(JSON.stringify(f.logs), /Deployment remains blocked|this private mock thought|fixture-only-google-key/);
  assert.deepEqual(f.calls.map(c => c.time), [0, 0, 2100, 2600]);
  assert.equal(f.highWater, 2, "Lite and Mistral are never additional concurrent work");
});

clockTest("silent pair times out together then tries Lite once", { tickMs: 100 }, async t => {
  const f = fixture(t, { callRoutes: {
    [FLASH]: { ms: 91000, status: 429 }, [HYDROGEN]: { ms: 91000, status: 429 },
    [LITE]: { ms: 100, text: FLASH_ANSWER }
  } });
  await f.request;
  f.result([FLASH, HYDROGEN, LITE], LITE, FLASH_ANSWER);
  assert.deepEqual(f.calls.map(c => c.time), [0, 0, 30000]);
  assert.deepEqual(f.aborted, [FLASH, HYDROGEN]);
  assert.equal(f.highWater, 2);
});

clockTest("silent legacy request keeps the ordinary absolute chain deadline", { tickMs: 1000, maxElapsedMs: 271000 }, async t => {
  const otherwiseStuck = { ms: 150000, status: 429 };
  const f = fixture(t, { streaming: false, mistral: true, callRoutes: {
    [FLASH]: otherwiseStuck, [HYDROGEN]: otherwiseStuck, [LITE]: otherwiseStuck, [MISTRAL]: otherwiseStuck
  } });
  const start = Date.now();
  await f.request;
  f.result([FLASH, HYDROGEN, LITE, MISTRAL], "local-direct");
  assert.equal(Date.now() - start, 270000);
  assert.deepEqual(f.calls.map(c => c.time), [0, 0, 90000, 180000]);
  assert.deepEqual(f.aborted, [FLASH, HYDROGEN, LITE, MISTRAL]);
});

clockTest("free success avoids all Gemini work even when the production race is available", { tickMs: 100 }, async t => {
  const f = fixture(t, { free: true, callRoutes: { [NVIDIA]: { ms: 2000, text: FLASH_ANSWER } } });
  await f.request;
  f.result([NVIDIA], NVIDIA, FLASH_ANSWER);
  assert.deepEqual(f.reservations, []);
});

clockTest("the two Gemini models start together only after free routes fail", { tickMs: 100 }, async t => {
  const f = fixture(t, { free: true, callRoutes: {
    [NVIDIA]: { ms: 100, status: 429 }, [DEEPSEEK]: { ms: 200, status: 429 },
    [FLASH]: { ms: 500, text: FLASH_ANSWER }, [HYDROGEN]: { ms: 1000, text: HYDROGEN_ANSWER }
  } });
  await f.request;
  f.result([NVIDIA, DEEPSEEK, FLASH, HYDROGEN], FLASH, FLASH_ANSWER);
  assert.deepEqual(f.calls.map(c => c.time), [0, 100, 300, 300]);
  assert.equal(f.reservations.length, 2);
});

clockTest("the exact 350,000-character boundary qualifies and the race has no production switch", { tickMs: 100 }, async t => {
  const f = fixture(t, { environment: "production", flag: "false", streaming: false,
    transcript: { conversation: "x".repeat(350000) }, callRoutes: {
      [FLASH]: { ms: 1000, text: FLASH_ANSWER }, [HYDROGEN]: { ms: 1500, text: HYDROGEN_ANSWER }
    } });
  await f.request;
  assert.equal(f.result([FLASH, HYDROGEN], FLASH, FLASH_ANSWER).timing.inputChars, 350000);
  assert.deepEqual(f.calls.map(c => c.time), [0, 0]);
  assert.equal(f.reservations.length, 2);
});

clockTest("inputs above 350,000 characters keep the free-only path", { tickMs: 100 }, async t => {
  const f = fixture(t, { free: true, streaming: false, transcript: { conversation: "x".repeat(350001) }, callRoutes: {
    [NVIDIA]: { ms: 1000, status: 429 }, [DEEPSEEK]: { ms: 1000, text: HYDROGEN_ANSWER }
  } });
  await f.request;
  f.result([NVIDIA, DEEPSEEK], DEEPSEEK, HYDROGEN_ANSWER);
  assert.deepEqual(f.reservations, []);
});

clockTest("trailing structured text cannot bypass the race's input cutoff", { tickMs: 100 }, async t => {
  const f = fixture(t, { streaming: false, transcript: {
    platform: "ChatGPT", messages: [{ role: "user", text: CONVERSATION + " ".repeat(350001 - CONVERSATION.length) }]
  }, callRoutes: { [FLASH]: { ms: 22000, status: 429 }, [LITE]: { ms: 100, text: FLASH_ANSWER } } });
  await f.request;
  f.result([FLASH, LITE], LITE, FLASH_ANSWER);
  assert.equal(f.highWater, 1);
});

for (const [ms, expectedAborts, reserveDelay] of [[100, [], { 1: 400, 2: 400 }], [5000, [FLASH, HYDROGEN], {}]]) {
  clockTest("disconnect at " + ms + "ms cancels all work and sends no result", { tickMs: 100 }, async t => {
    const f = fixture(t, { reserveDelay, callRoutes: {
      [FLASH]: { ms: 51000, text: FLASH_ANSWER }, [HYDROGEN]: { ms: 20000, text: HYDROGEN_ANSWER }
    } });
    setTimeout(() => f.res.emit("close"), ms);
    await f.request;
    t.mock.timers.tick(32000);
    assert.equal(f.events.some(event => event.type === "result" || event.type === "delta"), false);
    assert.deepEqual(f.aborted, expectedAborts);
    assert.equal(f.reservations.length, 2);
    assert.deepEqual(f.calls.map(c => c.model), expectedAborts);
  });
}
