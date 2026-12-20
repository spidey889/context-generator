const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const ANALYSIS_SOURCE = fs.readFileSync(path.join(__dirname, "..", "analysis", "index.html"), "utf8");

test("analysis shows the latest metadata and a visible notice when raw text exceeded storage", () => {
  const elements = new Map([['rawScrapedText', {}], ['rawScrapePanel', {}]]);
  const context = { app: { innerHTML: "" }, copyDetailsButton: {},
    rawScrapeButton: { setAttribute() {} }, rawScrapeOpen: true,
    document: { getElementById: id => elements.get(id) },
    numberFormatter: new Intl.NumberFormat("en-US"), dateFormatter: new Intl.DateTimeFormat("en-US") };
  const start = ANALYSIS_SOURCE.indexOf("function renderStats(stats)");
  vm.runInNewContext(ANALYSIS_SOURCE.slice(start, ANALYSIS_SOURCE.indexOf("</script>", start)), context);
  const receipt = { transferId: "newest-run", status: "completed", totalMs: 50,
    completedAt: "2026-10-29T12:00:00.000Z", capture: { sentChars: 4000000 }, rawScrapedTextOmitted: "storage_limit" };
  context.renderStats(receipt);
  assert.match(context.app.innerHTML, /newest-run/);
  assert.match(context.app.innerHTML, /<span>Status<\/span><strong>Completed<\/strong>/);
  assert.match(context.app.innerHTML, /4,000,000/);
  assert.match(context.app.innerHTML, /<p class="raw-note" role="status">Chat text too large to save locally\.<\/p>/);
  assert.equal(context.copyDetailsButton.disabled, false);
  assert.equal(context.rawScrapeButton.disabled, true);
  assert.equal(elements.get('rawScrapePanel').hidden, true);
  context.renderStats({ ...receipt, rawScrapedTextOmitted: undefined, rawScrapedText: "Exact <captured> text" });
  assert.doesNotMatch(context.app.innerHTML, /Chat text too large/);
  assert.equal(context.rawScrapeButton.disabled, false);
  assert.equal(elements.get('rawScrapedText').textContent, "Exact <captured> text");
  context.renderStats({ ...receipt, rawScrapedTextOmitted: undefined });
  assert.doesNotMatch(context.app.innerHTML, /Chat text too large/);
  context.renderStats({ ...receipt, status: "paste_incomplete", timeline: [{ label: "draft may be incomplete", totalMs: 50 }] });
  assert.match(context.app.innerHTML, /<span>Status<\/span><strong>Completed<\/strong>/);
  assert.match(context.app.innerHTML, /<strong>transfer complete<\/strong>/);
  assert.doesNotMatch(context.app.innerHTML, /draft may be incomplete/i);
});

test("Latest Run calls a slow body wait what it is, and does not invent a JSON split", () => {
  const context = {
    app: { innerHTML: "" }, copyDetailsButton: {}, rawScrapeButton: { setAttribute() {} },
    document: { getElementById: () => ({}) },
    numberFormatter: new Intl.NumberFormat("en-US"), dateFormatter: new Intl.DateTimeFormat("en-US")
  };
  const start = ANALYSIS_SOURCE.indexOf("function renderStats(stats)");
  vm.runInNewContext(ANALYSIS_SOURCE.slice(start, ANALYSIS_SOURCE.indexOf("</script>", start)), context);
  const summary = { source: "backend", fetchMs: 7146, responseBodyMs: 15597, responseWaitMs: 15589,
    responseDecodeParseMs: 8, backendTotalMs: 13262 };
  context.renderStats({ summary });
  assert.match(context.app.innerHTML, /Through response headers: 7\.1s/);
  assert.match(context.app.innerHTML, /Body through completion: 16s/);
  assert.match(context.app.innerHTML, /Waiting for body reads: 16s/);
  assert.match(context.app.innerHTML, /Decoding and JSON parsing: 8ms/);
  assert.match(context.app.innerHTML, /Backend total \(overlaps\): 13s/);

  context.renderStats({ summary: { source: "backend", fetchMs: 7146, responseBodyMs: 15597, backendTotalMs: 13262 } });
  assert.match(context.app.innerHTML, /Body through completion/);
  assert.doesNotMatch(context.app.innerHTML, /Waiting for body reads|Decoding and JSON parsing/);

  for (const noResponse of [{ ...summary, cacheHit: true }, { source: "backend", parseMs: 15597 }]) {
    context.renderStats({ summary: noResponse });
    assert.doesNotMatch(context.app.innerHTML, /Summary response|Decoding and JSON parsing/);
  }
});

test("analysis receipt shows the served model and does not report it as failed", () => {
  const { getModelFallbackLabel, formatModelDisplayName, formatBackendLabel } = loadModelHelpers();
  const summary = {
    primaryModel: "gemini-3.6-flash",
    model: "ministral-14b-2512",
    modelsTried: ["gemini-3.6-flash", "gemini-3.5-flash-lite", "ministral-14b-2512"],
    fallback: { used: true, model: "ministral-14b-2512" }
  };

  for (const [model, label] of [
    ["claude-haiku-5.5:free", "Haiku 5.5 (free)"],
    ["deepseek-v4.1-flash:free", "DeepSeek V4.1 Flash (Free)"],
    ["nvidia/nemotron-3.5-super-vl:free", "NVIDIA Nemotron 3.5 Super VL (Free)"],
    ["qwen/qwen3.8-27b:free", "Qwen3.8 27B"],
    ["dots-studio/dots-3-note-preview:free", "Dots3-Note Preview"],
    ["google/gemma-4-26b-a4b-it:free", "Gemma 4 26B A4B"],
    ["inclusionai/ling-3.1-flash", "Space Bunny 2"],
    ["gemini-3.6-flash", "Gemini 3.6 Flash"],
    ["gemini-3.5-flash-lite", "Gemini 3.5 Flash-Lite"],
    ["ministral-14b-2512", "Ministral 3 14B"],
    ["local-direct", "Local carry"]
  ]) assert.equal(formatModelDisplayName(model), label);
  assert.equal(formatModelDisplayName("unsupported-model"), "n/a");
  assert.equal(formatBackendLabel({ servedBy: "openrouter" }), "OpenRouter");
  assert.equal(formatBackendLabel({ servedBy: "tokenharbor" }), "TokenHarbor");
  assert.equal(getModelFallbackLabel({ model: "inclusionai/ling-3.1-flash", modelsTried: ["inclusionai/ling-3.1-flash"] }), "Space Bunny 2 served first\nNo fallback needed");
  assert.equal(getModelFallbackLabel({ model: "gemini-3.6-flash", modelsTried: ["inclusionai/ling-3.1-flash", "gemini-3.6-flash"] }), "Tried this run\nSpace Bunny 2 — failed\nGemini 3.6 Flash — served");
  assert.equal(formatBackendLabel({ servedBy: "gemini" }), "Google Gemini");
  assert.equal(formatBackendLabel({ servedBy: "mistral" }), "Mistral");
  assert.equal(formatBackendLabel({ servedBy: "local-direct" }), "Local");
  assert.equal(formatBackendLabel({ servedBy: "unsupported-provider" }), "n/a");
  assert.equal(
    getModelFallbackLabel(summary),
    "Tried this run\nGemini 3.6 Flash — failed\nGemini 3.5 Flash-Lite — failed\nMinistral 3 14B — served"
  );
  assert.doesNotMatch(getModelFallbackLabel(summary), /Ministral 3 14B — failed/);

  // The same helpers also format local carries and longer failure chains.
  assert.equal(getModelFallbackLabel({ model: "unsupported-model", modelsTried: ["unsupported-model"] }), "Not recorded - run a new transfer");
  assert.equal(getModelFallbackLabel({ model: "local-direct", servedBy: "local-direct", modelsTried: [] }), "Local fallback served\nNo provider model needed");
  assert.equal(getModelFallbackLabel({ model: "local-direct", servedBy: "local-direct", profile: "direct", modelsTried: [], fallback: { used: false } }), "Local carry served\nNo provider model needed");
  assert.equal(getModelFallbackLabel({ model: "gemini-3.6-flash", modelsTried: ["gemini-3.6-flash"] }), "Gemini 3.6 Flash served first\nNo fallback needed");
  assert.equal(
    getModelFallbackLabel({
      model: "local-direct",
      modelsTried: ["gemini-3.6-flash", "gemini-3.5-flash-lite", "ministral-14b-2512", "local-direct"],
      fallback: { used: true, model: "local-direct" }
    }),
    [
      "Tried this run",
      "Gemini 3.6 Flash — failed",
      "Gemini 3.5 Flash-Lite — failed",
      "Ministral 3 14B — failed",
      "Local carry — served"
    ].join("\n")
  );
});

test("Latest Run distinguishes the cancelled Gemini peer in either dispatch order from a real failure", () => {
  const { getModelFallbackLabel } = loadModelHelpers();
  const flash = "gemini-3.6-flash", hydrogen = "gemini-4-hydrogen";
  for (const [winner, peer, label, winnerLabel] of [
    [hydrogen, flash, "Gemini 3.6 Flash", "Gemini 4 Hydrogen"],
    [flash, hydrogen, "Gemini 4 Hydrogen", "Gemini 3.6 Flash"]
  ]) {
    const receipt = { model: winner, modelsTried: ["inclusionai/ling-3.1-flash", flash, hydrogen] };
    for (const [outcome, detail] of [["cancelled", "cancelled after the other model finished"], ["failed", "failed"], ["completed", "completed; not used"]]) {
      assert.equal(getModelFallbackLabel({ ...receipt, geminiRacePeer: { model: peer, outcome } }),
        ["Tried this run", "Space Bunny 2 — failed", `${label} — ${detail}`, `${winnerLabel} — served`].join("\n"));
    }
    assert.doesNotMatch(getModelFallbackLabel({ ...receipt, geminiRacePeer: { model: peer, outcome: "<unknown>" } }), /<unknown>|cancelled/);
  }
});

function loadModelHelpers() {
  const start = ANALYSIS_SOURCE.indexOf("function getModelFallbackLabel(summary)");
  const end = ANALYSIS_SOURCE.indexOf("function formatTurnSummary(capture)", start);
  assert.ok(start >= 0 && end > start, "model helper block should remain available");
  const context = {};
  vm.runInNewContext(
    `${ANALYSIS_SOURCE.slice(start, end)}; helpers = { getModelFallbackLabel, formatModelDisplayName, formatBackendLabel };`,
    context
  );
  return context.helpers;
}

test("capture notes describe exclusions and fallback without implying completeness or exposing unknown values", () => {
  const start = ANALYSIS_SOURCE.indexOf("function formatCaptureDiagnostics(capture)");
  const end = ANALYSIS_SOURCE.indexOf("function formatTurnSummary(capture)", start);
  const format = vm.runInNewContext(`${ANALYSIS_SOURCE.slice(start, end)}; formatCaptureDiagnostics;`);
  assert.equal(format({}), "Not recorded - run a new transfer");
  const notes = format({ method: "dom", diagnostics: { excludedContentTypes: ["uploads", "PRIVATE_FILE_SENTINEL", "tools"], jsonFallbackReason: "incomplete" } });
  assert.match(notes, /Conversation response incomplete; used normal capture/);
  assert.match(notes, /Skipped: tool output/);
  assert.doesNotMatch(notes, /uploaded files/);
  assert.match(notes, /Separate editor-only changes are not checked/);
  assert.doesNotMatch(notes, /PRIVATE_|complete capture/);
  const failedFallback = format({ method: null, diagnostics: { jsonFallbackReason: "timeout" } });
  assert.match(failedFallback, /Fast capture timed out; tried normal capture/);
  assert.doesNotMatch(failedFallback, /used normal capture/);
  const empty = format({ diagnostics: { excludedContentTypes: [], jsonFallbackReason: "PRIVATE_ERROR_SENTINEL" } });
  assert.match(empty, /No excluded types recorded/);
  assert.doesNotMatch(empty, /PRIVATE_/);
  const uploadsOnly = format({ diagnostics: { excludedContentTypes: ["uploads"] } });
  assert.equal(uploadsOnly, "Separate editor-only changes are not checked");
});
