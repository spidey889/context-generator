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

test("the preview explains the OpenCode free-tier API restriction instead of hiding it", async t => {
  t.after(() => { delete require.cache[require.resolve("../lib/opencode-preview")]; });
  process.env.OPENCODE_API_KEY = "fake";
  const preview = load("preview", branch);
  const { createSummaryWithFallback, getSummaryProfile } = require("../api/summarize").__test;
  const conversation = "An example conversation. ".repeat(200);
  const fetch = t.mock.method(global, "fetch", async () => new Response(JSON.stringify({
    type: "error",
    error: { type: "FreeUsageLimitError", message: "Free usage limit reached." }
  }), { status: 429 }));
  await assert.rejects(createSummaryWithFallback({ conversation, profile: getSummaryProfile(conversation),
    openrouterApiKey: "unused", geminiApiKey: "unused" }), {
    provider: preview.route().provider.id,
    providerStatus: 429,
    publicMessage: "OpenCode free models work inside OpenCode; OpenCode Go is required for API access."
  });
  assert.equal(fetch.mock.callCount(), 1);
});

test("five concurrent preview requests share one binary extraction and retry after failure", async t => {
  const fs = require("node:fs");
  const { Readable, Writable } = require("node:stream");
  const { gzipSync } = require("node:zlib");
  const { getBinary } = require("../lib/opencode-hi").__test;
  t.mock.method(fs.promises, "mkdtemp", async () => "/tmp/mock");
  t.mock.method(fs.promises, "rm", async () => {});
  const reads = t.mock.method(fs, "createReadStream", () => Readable.from([gzipSync("cli")]));
  reads.mock.mockImplementationOnce(() => Readable.from(["invalid"]));
  t.mock.method(fs, "createWriteStream", () => new Writable({ write(chunk, encoding, done) { done(); } }));
  await assert.rejects(getBinary());
  const paths = await Promise.all(Array.from({length: 5}, () => getBinary()));
  assert.equal(new Set(paths).size, 1);
  assert.equal(reads.mock.callCount(), 2);
});

test("fixed 4M CLI sample leaves the public conversation limit intact", () => {
  const sample = require("../lib/opencode-sample")(0, 4000000);
  assert.equal(sample.chars, 4000000);
  assert.ok(sample.prompt.indexOf("Lantern") > 1900000);
  assert.ok(sample.prompt.indexOf("Rowan") > 3900000);
  assert.equal(require("../api/request-security").MAX_CONVERSATION_CHARS, 1000000);
});
