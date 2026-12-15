const test = require("node:test");
const assert = require("node:assert/strict");
const branch = "codex/opencode-summary-preview";
function load(env, ref) {
  process.env.VERCEL_ENV = env;
  process.env.VERCEL_GIT_COMMIT_REF = ref;
  delete require.cache[require.resolve("../lib/opencode-preview")];
  return require("../lib/opencode-preview");
}

test("only the experiment can call OpenCode, never a fallback or a second attempt", async t => {
  t.after(() => { delete require.cache[require.resolve("../lib/opencode-preview")]; });
  process.env.OPENCODE_API_KEY = "fake";
  assert.equal(load("production", branch).active, false);
  assert.equal(load("preview", "other").active, false);
  const preview = load("preview", branch);
  assert.equal(preview.active, true);
  delete process.env.OPENCODE_API_KEY;
  assert.throws(preview.route, { statusCode: 503 });
  process.env.OPENCODE_API_KEY = "fake";
  const { createSummaryWithFallback, getSummaryProfile, getGeneratedModelSelection } = require("../api/summarize").__test;
  assert.equal(getGeneratedModelSelection("x".repeat(350000)).model, preview.model);
  assert.notEqual(getGeneratedModelSelection("x".repeat(350001)).model, preview.model);
  const conversation = "An example conversation. ".repeat(200);
  const fetch = t.mock.method(global, "fetch", async () => new Response("{}", { status: 503 }));
  await assert.rejects(createSummaryWithFallback({ conversation, profile: getSummaryProfile(conversation),
    openrouterApiKey: "unused", geminiApiKey: "unused" }), { providerStatus: 503 });
  assert.equal(fetch.mock.callCount(), 1);
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, "https://opencode.ai/inference/openai/v1/chat/completions");
  assert.equal(JSON.parse(options.body).model, "deepseek-v4.1-flash-free");
});
