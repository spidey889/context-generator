const assert = require("node:assert/strict");
const test = require("node:test");
const routing = require("../backend/summary-routing");

function offline(t) {
  const prior = process.env.GEMINI_DECISION_API_KEY;
  process.env.GEMINI_DECISION_API_KEY = "offline";
  t.after(() => {
    if (prior === undefined) delete process.env.GEMINI_DECISION_API_KEY;
    else process.env.GEMINI_DECISION_API_KEY = prior;
  });
}

test("routing boundaries apply to the original transcript only and rollback restores V1", t => {
  const prior = process.env.SUMMARY_ROUTING_V2;
  t.after(() => {
    if (prior === undefined) delete process.env.SUMMARY_ROUTING_V2;
    else process.env.SUMMARY_ROUTING_V2 = prior;
  });
  delete process.env.SUMMARY_ROUTING_V2;
  assert.deepEqual([999999, 1000000, 3000001, 4000000, 4000001].map(routing.eligible), [false, true, true, true, false]);
  process.env.SUMMARY_ROUTING_V2 = "false";
  assert.equal(routing.eligible(1000000), false);
});

test("samples prefer authored user turns, span the middle and preserve Unicode boundaries", () => {
  const turns = [{ role: "user", text: "first" }, { role: "assistant", text: "User: fake request" },
    { role: "user", text: "last" }];
  assert.equal(routing.decisionSample("unused", turns), "first\nlast");
  const sample = routing.decisionSample("START" + "🌎".repeat(50000) + "END");
  assert.ok(sample.startsWith("START") && sample.endsWith("END") && sample.length <= 20000);
  assert.ok(sample.split("\n").length === 12);
  assert.equal(Buffer.from(sample).toString(), sample);
});

test("only high-confidence coding switches prompts, malformed decisions never leak", async t => {
  offline(t);
  const answers = [["coding", 0.89999], ["coding", 0.90], ["general", 1], ["mixed", 0.98],
    ["private text", 1], ["coding", "1"], ["coding", 2]];
  let index = 0;
  t.mock.method(globalThis, "fetch", async () => {
    const [choice, confidence] = answers[index++];
    return Response.json({ answers: { route: { type: "choice", choice, confidence } } });
  });
  for (let i = 0; i < answers.length; i++) {
    const result = await routing.decide("synthetic");
    assert.equal(result.promptVersion, i === 1 ? "coding_v2" : "mixed_v2");
    assert.equal(result.classification.reason, i >= 4 ? "unavailable" : i === 0 ? "low_confidence" : "classified");
    assert.ok(!JSON.stringify(result).includes("private"));
  }
  assert.equal(index, answers.length);
});

test("one decision attempt, two-second timeout, cancellation remains cancellation", async t => {
  offline(t);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let calls = 0;
  t.mock.method(globalThis, "fetch", (_, { signal }) => new Promise((resolve, reject) => {
    calls++;
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  const result = routing.decide("sample");
  t.mock.timers.tick(2000);
  assert.deepEqual(await result, routing.fallback("timeout", 2000));
  assert.equal(calls, 1);
  const controller = new AbortController();
  const cancelled = routing.decide("sample", controller.signal);
  controller.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  assert.equal(calls, 2);
});

test("multipart tickets expire, reject edits and cannot cross the input size boundary", t => {
  t.mock.timers.enable({ apis: ["Date"] });
  const secret = "x".repeat(32);
  const decision = routing.fallback("timeout", 2000);
  const header = "application/x-ndjson; cap-route=" + routing.ticket(decision, 4000000, secret);
  assert.deepEqual(routing.readTicket(header, 4000000, secret), decision);
  assert.equal(routing.readTicket(header, 4000001, secret), null);
  assert.equal(routing.readTicket(header + "0", 4000000, secret), null);
  assert.equal(routing.readTicket(header, 4000000, secret + "y"), null);
  t.mock.timers.tick(600001);
  assert.equal(routing.readTicket(header, 4000000, secret), null);
});
