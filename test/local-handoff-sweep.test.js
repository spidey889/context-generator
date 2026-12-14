const test = require("node:test");
const assert = require("node:assert/strict");
const { hasLocalSweep } = require("../scripts/local-handoff-sweep");

test("a stalled local handoff needs a real transform and a full line after the gap", () => {
  const frame = (at, progress) => [{ at, progress }, { state: "upcoming", progress: 0 }, { state: "upcoming" }];
  const capture = { index: 0, duration: 100, at: 2, from: "scaleX(0.0404)", to: "scaleX(1)" };
  const gap = [frame(0, 0.0404), frame(102, 0.99991), frame(120, 1)];
  assert.ok(hasLocalSweep(gap, [capture], 0, 100));
  assert.ok(hasLocalSweep([frame(0, 0.04), frame(360, 0.04), frame(450, 1)], [capture], 0, 100));
  assert.ok(!hasLocalSweep(gap, [], 0, 100), "an instant jump cannot pass");
  for (const invalid of [{ index: 1 }, { duration: 10 }, { to: "scaleX(0.8)" }]) {
    assert.ok(!hasLocalSweep(gap, [{ ...capture, ...invalid }], 0, 100));
  }
  assert.ok(!hasLocalSweep([frame(0, 0.04), frame(130, 0.04)], [capture], 0, 100));
  assert.ok(!hasLocalSweep([frame(0, 0.04), frame(50, 0.04), frame(105, 1)], [capture], 0, 100));
  assert.ok(hasLocalSweep([frame(42, 0.45)], [], 0, 100));
});

test("summary motion needs completed capture and an upcoming paste", () => {
  const frame = (capture, paste) => [{ progress: capture }, { progress: 0.45 }, { state: paste }];
  assert.ok(hasLocalSweep([frame(1, "upcoming")], [], 1, 160));
  assert.ok(!hasLocalSweep([frame(0.7, "upcoming")], [], 1, 160));
  assert.ok(!hasLocalSweep([frame(1, "active")], [], 1, 160));
});
