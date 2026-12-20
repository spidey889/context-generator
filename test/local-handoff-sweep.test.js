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

test("short local handoff checks real 30 ms and 45 ms sweeps when Brave misses intermediate frames", () => {
  // CI rendered only the old and full widths even though the browser exposed
  // both transform transitions. Keep both the fast timings and paint evidence.
  const frames = [
    [{ at: 460.8, progress: 0.0405 }, { state: "upcoming", progress: 0 }, { state: "upcoming" }],
    [{ at: 582.2, progress: 1 }, { state: "upcoming", progress: 0 }, { state: "upcoming" }],
    [{ at: 732.9, progress: 1 }, { state: "active", progress: 0.05 }, { state: "upcoming" }],
    [{ at: 819.8, progress: 1 }, { state: "active", progress: 1 }, { state: "upcoming" }]
  ];
  const sweeps = [
    { index: 0, at: 461.9, duration: 30, from: "scaleX(0.0405)", to: "scaleX(1)" },
    { index: 1, at: 693.6, duration: 45, from: "scaleX(0.05)", to: "scaleX(1)" }
  ];
  for (const [index, duration, previous] of [[0, 30, 100], [1, 45, 160]]) {
    assert.ok(hasLocalSweep(frames, sweeps, index, duration));
    assert.ok(!hasLocalSweep(frames, [], index, duration), "a jump without transition evidence cannot pass");
    assert.ok(!hasLocalSweep(frames, sweeps, index, previous), "old duration cannot pass the fast sweep check");
  }
});

test("summary motion needs completed capture and an upcoming paste", () => {
  const frame = (capture, paste) => [{ progress: capture }, { progress: 0.45 }, { state: paste }];
  assert.ok(hasLocalSweep([frame(1, "upcoming")], [], 1, 160));
  assert.ok(!hasLocalSweep([frame(0.7, "upcoming")], [], 1, 160));
  assert.ok(!hasLocalSweep([frame(1, "active")], [], 1, 160));
});
