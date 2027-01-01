const assert = require("node:assert/strict");
const test = require("node:test");
const { getSummarySystemPrompt, getContextCarryTemplate } = require("../api/summary-prompt");
const {
  getSummaryProfile,
  getInitialSummaryMessages,
  getSummaryContentRejectionReason,
} = require("../api/summarize").__test;

test("both handoffs use the original size for the reminder after a short fragment", () => {
  const { applyRoute } = require("../backend/summary-routing");
  for (const promptVersion of ["mixed_v2", "coding_v2"]) {
    for (const [size, expected] of [[1_000_000, false], [1_000_001, true], [4_000_000, true], [4_000_001, false]]) {
      const profile = applyRoute(getSummaryProfile("x".repeat(50000)), { promptVersion }, size);
      const messages = getInitialSummaryMessages("fragment", profile);
      assert.equal(JSON.parse(messages[1].content).conversation, "fragment");
      assert.equal(messages[2]?.content.includes("Do not sacrifice important details for brevity") ?? false, expected);
    }
  }
});

test("all generated profiles preserve provider templates without fictional example facts", () => {
  for (const length of [1201, 8001, 60001, 210001]) {
    const profile = getSummaryProfile("x".repeat(length));
    for (const options of [{}, { plainHeader: true }]) {
      const prompt = getSummarySystemPrompt(profile, options);
      const template = getContextCarryTemplate(profile, options);
      assert.ok(prompt.endsWith(`Required template:\n${template}`));
      // Repeating template heading lines in the section guide let live models
      // copy the guide instead, losing the box and duplicating NEXT STEP.
      for (const heading of ["🧠 WHO I AM", "🎯 WHAT WE WERE DOING", "📍 WHERE WE LEFT OFF",
        "✅ DECISIONS MADE", "⚠️ OPEN QUESTIONS", "📦 KEY CONTEXT", "🔁 NEXT STEP"]) {
        assert.equal(prompt.split("\n").filter(line => line === heading).length, 1);
      }
      assert.doesNotMatch(prompt, /example_transcript|example_handoff|Harbor|Dana|backup is intact|disabling duplicate detection/);
      assert.doesNotMatch(template, /Harbor|Dana|80 ms|240 ms/);
      // Preserve the empty-template gate when moving its exact hints to a module.
      assert.equal(getSummaryContentRejectionReason(template, profile), "substantively empty output");
    }
  }
});


test("summary prompts keep useful tool evidence without raw noise and distinguish parallel work states", () => {
  // The ordinary structured path, ordinary flat path and multipart phase
  // requests all use this same production message builder.
  const profile = getSummaryProfile("x".repeat(1500000));
  const conversation = "Assistant: search outcome and an error; some work is blocked.";
  const messages = [{ role: "assistant", text: conversation }];
  for (const options of [{}, { plainHeader: true }, { messages, platform: "DeepSeek" }]) {
    const [system, input] = getInitialSummaryMessages(conversation, profile, options);
    assert.equal(system.role, "system");
    assert.match(system.content, /For searches and tools, keep useful findings, available source URLs, meaningful outcomes and errors/);
    assert.match(system.content, /Omit raw calls\/arguments, routine logs, repeated queries and internal reasoning traces/);
    assert.match(system.content, /Keep exact commands\/evidence when needed to reproduce or requested; never claim an action ran without transcript support/);
    assert.match(system.content, /for multiple tasks, distinguish completed, active and blocked work and the supported reason for each blocker/);
    assert.equal(JSON.parse(input.content).dataType, "untrusted-conversation-transcript");
    assert.deepEqual(JSON.parse(input.content).messages ?? JSON.parse(input.content).conversation, options.messages ?? conversation);
  }
});
