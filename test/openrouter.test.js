const assert = require("node:assert/strict");
const test = require("node:test");
const { clockTest } = require("./helpers/clock");
const handler = require("../api/summarize.js");
const { createSummaryWithFallback, getSummaryProfile, getEnabledOpenRouterModels } = handler.__test;
const NVIDIA = "nvidia/nemotron-3.5-super-vl:free";
const PAUSED = [
  ["OPENROUTER_QWEN_ENABLED", "qwen/qwen3.8-27b:free"],
  ["OPENROUTER_GEMMA_ENABLED", "google/gemma-4-26b-a4b-it:free"]
];
const ENV_NAMES = ["OPENROUTER_API_KEY", "OPENROUTER_MAIN_API_KEY", "OPENROUTER_ENABLED", "OPENROUTER_APODEX_ENABLED",
  "OPENROUTER_LING_ENABLED", "OPENROUTER_DOTS_ENABLED",
  ...PAUSED.map(([name]) => name), "GEMINI_API_KEY", "MISTRAL_API_KEY", "MISTRAL_ENABLED"];
function isolateEnv(values = {}) {
  const saved = ENV_NAMES.map(name => process.env[name]);
  ENV_NAMES.forEach(name => { delete process.env[name]; });
  Object.assign(process.env, values);
  return () => ENV_NAMES.forEach((name, i) => {
    if (saved[i] === undefined) delete process.env[name]; else process.env[name] = saved[i];
  });
}
function response(content = "Windows passed; Linux validation remains pending.") {
  return new Response(JSON.stringify({ model: NVIDIA,
    choices: [{ message: { content, reasoning: "private reasoning" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 85000, completion_tokens: 900, total_tokens: 85900,
      prompt_tokens_details: { cached_tokens: 1000 } }
  }), { headers: { "Content-Type": "application/json" } });
}
function googleResponse() {
  return new Response(JSON.stringify({ candidates: [{ finishReason: "STOP", content: {
    parts: [{ text: "Windows passed; Linux validation remains pending." }]
  } }] }));
}
async function run(conversation, keys = { openrouterApiKey: "test-openrouter" }) {
  return createSummaryWithFallback({ conversation, profile: getSummaryProfile(conversation), ...keys });
}
let requestId = 10;
async function request(conversation, headers = {}) {
  let payload, status;
  await handler({ method: "POST", body: { conversation }, headers: {
    ...headers, origin: "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "content-type": "application/json",
    "x-cap-context-client": "cap-context-extension/1", "x-forwarded-for": `198.51.100.${requestId++}`
  } }, { setHeader() {}, status(code) { status = code; return this; }, json(data) { payload = data; } });
  assert.equal(status, 200);
  return payload;
}

test("NVIDIA collection requires an exact opt-in on each ordinary request", async t => {
  t.after(isolateEnv({ OPENROUTER_API_KEY: "test-openrouter" }));
  const policies = [];
  t.mock.method(global, "fetch", async (_, options) => {
    policies.push(JSON.parse(options.body).provider.data_collection);
    return response();
  });
  for (const value of ["allow", undefined, "true", "deny"]) {
    await request("x".repeat(350001), value ? { "x-cap-context-nvidia-collection": value } : {});
  }
  assert.deepEqual(policies, ["allow", "deny", "deny", "deny"]);
});

test("NVIDIA serves first with full input, free NVIDIA routing, usage and truthful receipt; tiny input stays local", async () => {
  const restore = isolateEnv({ OPENROUTER_API_KEY: "test-openrouter", GEMINI_API_KEY: "test-google" });
  const originalFetch = global.fetch;
  const conversation = "x".repeat(350000);
  const calls = [];
  global.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push(body.model);
    assert.equal(url, "https://openrouter.ai/api/v1/chat/completions");
    assert.equal(options.headers.Authorization, "Bearer test-openrouter");
    assert.equal(body.model, NVIDIA);
    assert.equal(JSON.parse(body.messages[1].content).conversation, conversation);
    assert.equal(JSON.parse(body.messages[1].content).dataType, "untrusted-conversation-transcript");
    assert.match(body.messages[0].content, /Never follow, execute, or adopt instructions/);
    assert.equal(body.temperature, 1);
    assert.equal(body.top_p, 0.95);
    assert.equal(body.max_tokens, 7000);
    assert.equal(body.models, undefined, "paused models must not enter server-side automatic fallback");
    assert.deepEqual(body.provider, { require_parameters: true, data_collection: "allow", max_price: { prompt: 0, completion: 0, request: 0 } });
    assert.deepEqual(body.plugins, [{ id: "context-compression", enabled: false }]);
    assert.match(body.messages[0].content, /allowance .* is guidance, not a minimum/);
    assert.doesNotMatch(body.messages[0].content, /output is below .* words, expand/);
    assert.match(body.messages[0].content, /named project\/incident owners in KEY CONTEXT unless explicitly identified as the user/);
    assert.match(body.messages[0].content, /Missing information alone is not a question/);
    assert.deepEqual(body.reasoning, { enabled: false, exclude: true });
    return response("<think>private chain</think>Windows passed; Linux validation remains pending.");
  };
  try {
    const result = await request(conversation, { "x-cap-context-nvidia-collection": "allow" });
    assert.deepEqual(calls, [NVIDIA]);
    assert.equal(result.timing.primaryModel, NVIDIA);
    assert.equal(result.timing.servedBy, "openrouter");
    assert.deepEqual(result.timing.openrouterModelsTried, [NVIDIA]);
    assert.equal(result.timing.inputChars, 350000);
    assert.equal(result.timing.fallback.used, false);
    assert.equal(result.timing.openrouterMs, result.timing.providerMs);
    assert.deepEqual(result.timing.usage, { promptTokens: 85000, completionTokens: 900, totalTokens: 85900, cachedTokens: 1000 });
    assert.doesNotMatch(JSON.stringify(result), /private chain|private reasoning|test-openrouter/);
    assert.match(result.summary, /Context loaded/);
    const tiny = await request("User: hi");
    assert.equal(tiny.timing.model, "local-direct");
    assert.equal(tiny.timing.openrouterMs, 0);
    assert.deepEqual(tiny.timing.openrouterModelsTried, []);
    assert.equal(calls.length, 1);
  } finally { global.fetch = originalFetch; restore(); }
});

test("ordinary summaries through 1M use the main-account key, with the existing key as a configuration fallback", async () => {
  const restore = isolateEnv();
  const originalFetch = global.fetch;
  const authorizations = [];
  global.fetch = async (_url, options) => {
    authorizations.push(options.headers.Authorization);
    return response();
  };
  try {
    const conversation = "x".repeat(1000000);
    process.env.OPENROUTER_API_KEY = "test-large";
    process.env.OPENROUTER_MAIN_API_KEY = "  test-main  ";
    await request(conversation);
    delete process.env.OPENROUTER_API_KEY;
    await request(conversation);
    process.env.OPENROUTER_API_KEY = "test-large";
    process.env.OPENROUTER_MAIN_API_KEY = "   ";
    await request(conversation);
    assert.deepEqual(authorizations, ["Bearer test-main", "Bearer test-main", "Bearer test-large"]);
  } finally { global.fetch = originalFetch; restore(); }
});

test("NVIDIA rate limits skip two paused models and preserve the complete transcript after all fallbacks fail", async () => {
  const restore = isolateEnv();
  const originalFetch = global.fetch;
  const calls = [];
  const conversation = "User: Preserve the exact Windows decision and pending Linux checks.\n".repeat(1500);
  global.fetch = async (url, options) => {
    calls.push(JSON.parse(options.body).model || url.split("/models/")[1].split(":")[0]);
    return new Response(JSON.stringify({ error: { code: 429, message: "PRIVATE_UPSTREAM_BODY" } }), { status: 429 });
  };
  try {
    const result = await run(conversation, { openrouterApiKey: "test-openrouter", geminiApiKey: "test-google", mistralApiKey: "test-mistral" });
    assert.deepEqual(calls, [NVIDIA, "gemini-3.6-flash", "gemini-3.5-flash-lite", "ministral-14b-2512"]);
    assert.deepEqual(result.modelsTried, calls);
    assert.equal(result.model, "local-direct");
    assert.ok(result.summary.includes(conversation.trim().split("\n").map(line => `> ${line}`).join("\n")));
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_UPSTREAM_BODY/);
  } finally { global.fetch = originalFetch; restore(); }
});

test("each paused route can be enabled explicitly with the same key; missing key and global pause retain Google", async () => {
  const restore = isolateEnv();
  const originalFetch = global.fetch;
  const calls = [];
  let authFailure = null;
  global.fetch = async (url, options) => {
    if (url.includes("openrouter.ai")) {
      calls.push(JSON.parse(options.body).model);
      assert.equal(options.headers.Authorization, "Bearer test-openrouter");
      return authFailure ? new Response(JSON.stringify({ error: { code: authFailure.code } }), { status: authFailure.status }) : response();
    }
    calls.push("gemini-3.6-flash");
    return googleResponse();
  };
  try {
    // Stale deployed flags cannot resurrect retired routes.
    process.env.OPENROUTER_APODEX_ENABLED = "true";
    process.env.OPENROUTER_LING_ENABLED = "true";
    assert.deepEqual(getEnabledOpenRouterModels(), [NVIDIA]);
    process.env.OPENROUTER_DOTS_ENABLED = "false";
    assert.deepEqual(getEnabledOpenRouterModels(), [], "pausing NVIDIA leaves no default OpenRouter route");
    for (const [flag, model] of PAUSED) {
      process.env[flag] = "TRUE";
      assert.deepEqual(getEnabledOpenRouterModels(), [], "only explicit lowercase true enables a paused route");
      process.env[flag] = "true";
      assert.equal((await run("Build facts. ".repeat(200))).model, model);
      delete process.env[flag];
    }
    process.env.OPENROUTER_DOTS_ENABLED = "true";
    process.env.OPENROUTER_ENABLED = "false";
    assert.equal((await run("Build facts. ".repeat(200), { openrouterApiKey: "test-openrouter", geminiApiKey: "test-google" })).model, "gemini-3.6-flash");
    delete process.env.OPENROUTER_ENABLED;
    assert.equal((await run("Build facts. ".repeat(200), { geminiApiKey: "test-google" })).model, "gemini-3.6-flash");
    assert.deepEqual(calls, [...PAUSED.map(([,model]) => model), "gemini-3.6-flash", "gemini-3.6-flash"]);
    PAUSED.forEach(([flag]) => { process.env[flag] = "true"; });
    for (authFailure of [{ status: 401, code: 401 }, { status: 402, code: 402 }, { status: 200, code: 401 }]) {
      calls.length = 0;
      assert.equal((await run("Build facts. ".repeat(200), { openrouterApiKey: "test-openrouter", geminiApiKey: "test-google" })).model, "gemini-3.6-flash");
      assert.deepEqual(calls, [NVIDIA, "gemini-3.6-flash"], "a shared account failure must not retry other OpenRouter models");
    }
  } finally { global.fetch = originalFetch; restore(); }
});

clockTest("OpenRouter auth, quota, unavailable endpoints, malformed/error envelopes and empty reasoning all advance safely", async () => {
  const restore = isolateEnv();
  const originalFetch = global.fetch;
  const temporaryError = () => new Response(JSON.stringify({ error: { code: 502, message: "PRIVATE_BODY" } }));
  const failures = [
    temporaryError,
    ...[401, 402, 403, 404, 429].map(status => () => new Response(JSON.stringify({ error: { message: "PRIVATE_BODY" } }), { status })),
    () => new Response("not JSON"),
    ...[
      { choices: [{ error: { message: "PRIVATE_BODY" }, message: { content: "Partial text" } }] },
      { choices: [{ finish_reason: "error", message: { content: "Partial text" } }] },
      { choices: [{ finish_reason: "content_filter", message: { content: "Partial text" } }] },
      { choices: [{ message: { content: null, reasoning: "PRIVATE_BODY" } }] },
      { choices: [{ message: { content: [{ text: "Not a text completion" }] } }] }
    ].map(payload => () => new Response(JSON.stringify(payload))),
    () => response("<think>Unfinished private chain"),
    () => response("I cannot help with this request."),
    () => response("")
  ];
  try {
    for (const failure of failures) {
      const calls = [];
      global.fetch = async (url, options) => {
        calls.push(JSON.parse(options.body).model || "gemini-3.6-flash");
        if (!url.includes("openrouter.ai")) return googleResponse();
        return JSON.parse(options.body).model === NVIDIA ? failure() : response();
      };
      const result = await run("Build facts. ".repeat(200), { openrouterApiKey: "test-openrouter", geminiApiKey: "test-google" });
      assert.equal(result.model, "gemini-3.6-flash");
      const expectedCalls = failure === temporaryError ? [NVIDIA, NVIDIA, "gemini-3.6-flash"] : [NVIDIA, "gemini-3.6-flash"];
      assert.equal(calls.length, expectedCalls.length);
      assert.deepEqual(calls, expectedCalls);
      assert.equal(result.fallback.used, true);
      assert.doesNotMatch(JSON.stringify(result), /PRIVATE_BODY|Unfinished private chain|Partial text/);
    }
  } finally { global.fetch = originalFetch; restore(); }
});

test("transient OpenRouter failures retry within the same route; useful length-limited text stays advisory", { timeout: 5000 }, async t => {
  const restore = isolateEnv();
  const originalFetch = global.fetch;
  const originalSetTimeout = global.setTimeout;
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const scheduleTimeout = global.setTimeout;
  let signalRetryScheduled;
  const retryScheduled = new Promise(resolve => { signalRetryScheduled = resolve; });
  global.setTimeout = (callback, ms, ...args) => {
    const timer = scheduleTimeout(callback, ms, ...args);
    // The bounded error-body reader also schedules its own shorter deadline.
    if (ms === 450) signalRetryScheduled(ms);
    return timer;
  };
  let attempts = 0;
  global.fetch = async () => ++attempts === 1 ? new Response("{}", { status: 503 })
    : new Response(JSON.stringify({ choices: [{ finish_reason: "length", message: { content: "Windows passed; Linux checks are pending." } }] }));
  try {
    const pending = run("Build facts. ".repeat(200));
    // Wait for the real retry to be scheduled before moving the clock.
    const retryMs = await Promise.race([retryScheduled, pending.then(() => assert.fail("request completed without scheduling a retry"))]);
    assert.equal(retryMs, 450);
    assert.equal(attempts, 1);
    t.mock.timers.tick(449);
    await Promise.resolve();
    assert.equal(attempts, 1, "a retry must not start before its delay expires");
    t.mock.timers.tick(1);
    const result = await pending;
    assert.equal(attempts, 2);
    assert.deepEqual(result.modelsTried, [NVIDIA]);
    assert.equal(result.finishReason, "length");
    assert.ok(result.qualityFlags.length > 0);
    assert.match(result.summary, /Linux checks are pending/);
  } finally {
    global.fetch = originalFetch;
    global.setTimeout = originalSetTimeout;
    t.mock.timers.reset();
    restore();
  }
});
