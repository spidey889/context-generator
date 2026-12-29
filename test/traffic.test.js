const test = require("node:test");
const assert = require("node:assert/strict");
const { observeSummary, trafficFlags, SPIKE_KEYS } = require("../backend/traffic");
const { consumeTelemetryRateLimit } = require("../api/telemetry-rate-limit");

const env = { VERCEL_ENV: "production", KV_REST_API_URL: "https://example.invalid", KV_REST_API_TOKEN: "test-token" };

test("summary monitoring is detached, bounded and contains no request data", async t => {
  const commands = [], pending = [];
  const info = t.mock.method(console, "info", () => {});
  const warn = t.mock.method(console, "warn", () => {});
  const req = { headers: { origin: "chrome-extension://" + "b".repeat(32) }, body: { conversation: "private" } };
  const send = async (_, options) => {
    const command = JSON.parse(options.body);
    commands.push(command);
    assert.ok(options.signal);
    return Response.json({ result: command.at(-1) });
  };
  const options = { env, send, now: 120000, defer: promise => pending.push(promise) };
  observeSummary(req, "summary", { ...options, env: { ...env, VERCEL_ENV: "preview" } });
  assert.equal(pending.length, 0);
  for (const route of ["summary", "multipart"]) assert.equal(observeSummary(req, route, options), undefined);
  await Promise.all(pending);
  assert.deepEqual(commands.map(command => command.slice(3)), SPIKE_KEYS.map((key, i) => [key + ":2", key, [30, 100][i]]));
  assert.equal(warn.mock.callCount(), 2);
  assert.equal(info.mock.callCount(), 2);
  observeSummary(req, "summary", { ...options, send: async () => { throw new Error("private"); } });
  await Promise.all(pending);
  assert.doesNotMatch(JSON.stringify([commands, ...[warn, info].map(log => log.mock.calls.map(call => call.arguments))]),
    /private|bbbbbbbb|test-token/);
});

test("spike hints are separate from the original seven budgets and never block admission", async () => {
  const fetchImpl = async (_, options) => {
    const [, , count, ...args] = JSON.parse(options.body);
    assert.equal(count, 9);
    assert.deepEqual(args.slice(7, count), SPIKE_KEYS);
    assert.equal(args.slice(count).length, 7 * 3);
    return Response.json({ result: [1, 0, 60, 300, 1, 1] });
  };
  const result = await consumeTelemetryRateLimit({}, { install_id: "test" }, { env, fetchImpl });
  assert.equal(result.allowed, true);
  assert.equal(trafficFlags({}, result.usage),
    "install_telemetry_spike,global_telemetry_spike,global_summary_spike,global_multipart_spike");
  assert.equal(trafficFlags({}, { installMinute: 59, globalMinute: 299 }), "");
});
