const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");
const large = require("../extension/large-transfer");
const { clockTest } = require("./helpers/clock");
const transferId = "4bad0000-0000-4000-8000-000000000001";

test("large partitions cover exact Unicode/CRLF input once and stay below both JSON wire bounds", () => {
  const legacyBoundary = "x".repeat(3999999) + " ";
  for (const input of [legacyBoundary, "\ud83d\ude00\r\n".repeat(1000000), "\0\"\\".repeat(1333333) + "z"]) {
    const parts = large.split(input);
    assert.equal(parts.map(part => part.conversation).join(""), input);
    assert.ok(parts.length >= 2 && parts.length <= 16);
    if (input === legacyBoundary) {
      // Also exercises the exact 4M legacy boundary; the next test starts at 4M+1.
      assert.equal(parts.length, 8);
      assert.ok(parts.every(part => part.conversation.trim().length > 8000));
    }
    let offset = 0;
    for (const part of parts) {
      assert.equal(part.offset, offset);
      offset += part.conversation.length;
      assert.ok(part.conversation.length <= 500000);
      assert.ok(Buffer.byteLength(JSON.stringify({ conversation: part.conversation })) <= 2700000);
      assert.ok(Buffer.byteLength(JSON.stringify(JSON.stringify({ conversation: part.conversation }))) <= 3500000);
      assert.doesNotMatch(part.conversation, /[\uD800-\uDBFF]$/);
      assert.doesNotMatch(part.conversation, /^[\uDC00-\uDFFF]/);
    }
  }
  for (const input of ["x".repeat(1000000), "x".repeat(8000001)])
    assert.throws(() => large.split(input), error => error.code === "conversation_too_large");
});

test("above 4M, only the new path uses 2M parts, preserving boundaries and both wire budgets", () => {
  for (const [length, count] of [[4000001, 3], [6000000, 3], [6000001, 4], [7999999, 4], [8000000, 4]]) {
    const input = "a".repeat(length - 1) + " ";
    const parts = large.split(input);
    assert.equal(parts.length, count);
    assert.ok(parts.every(p => p.conversation.length <= 2000000 && p.conversation.trim().length > 8000));
    assert.equal(parts.map(p => p.conversation).join(""), input);
  }
  for (const input of ["a".repeat(1999999) + "🌍" + "b".repeat(1999997) + "\r\n" + "c".repeat(4000000),
    "漢".repeat(8000000), "\\".repeat(8000000)]) {
    const parts = large.split(input);
    assert.ok(parts.length > 4 && parts.length <= 16);
    assert.equal(parts.map(p => p.conversation).join(""), input);
    let offset = 0;
    for (const part of parts) {
      assert.equal(part.offset, offset);
      offset += part.conversation.length;
      assert.ok(part.conversation.length <= 2000000);
      assert.doesNotMatch(part.conversation, /[\uD800-\uDBFF\r]$/);
      assert.doesNotMatch(part.conversation, /^[\uDC00-\uDFFF\n]/);
      const payload = JSON.stringify({ conversation: part.conversation });
      assert.ok(Buffer.byteLength(payload) <= 2700000);
      assert.ok(Buffer.byteLength(JSON.stringify(payload)) <= 3500000);
    }
  }
});

test("an 8M source requiring over sixteen wire-safe parts stops before dispatch", async () => {
  let requests = 0;
  await assert.rejects(large.summarize({ conversation: "\0".repeat(8000000), transferId,
    async post() { requests++; } }), error => error.code === "request_too_large");
  assert.equal(requests, 0);
});

test("a tiny trailing fragment shares the last two parts without losing whitespace", () => {
  const input = "x".repeat(2000000) + " ";
  const parts = large.split(input);
  assert.equal(parts.length, 5);
  assert.ok(parts.every(p => p.conversation.trim().length > 8000));
  assert.equal(parts.map(p => p.conversation).join(""), input);
});

test("above 4M, rebalance blank tails and small tails left by JSON byte limits", () => {
  for (const [tail, expected] of [[" ".repeat(8001), 3], ["\x1b".repeat(451000), 4], ["\t".repeat(1166640), 3]]) {
    const input = "x".repeat(4000000) + tail;
    const parts = large.split(input);
    assert.equal(parts.length, expected);
    assert.equal(parts.map(part => part.conversation).join(""), input);
    for (const { conversation } of parts) {
      assert.ok(conversation.trim() && conversation.length > 8000 && conversation.length <= 2000000);
      const payload = JSON.stringify({ conversation });
      assert.ok(Buffer.byteLength(payload) <= 2700000);
      assert.ok(Buffer.byteLength(JSON.stringify(payload)) <= 3500000);
    }
  }
});

test("above 4M, an unavoidable blank part stops the entire transfer before dispatch", async () => {
  let requests = 0;
  const conversation = "x".repeat(4000000) + " ".repeat(2000000);
  await assert.rejects(large.summarize({ conversation, transferId,
    async post() { requests++; } }), error => error.code === "request_too_large");
  assert.equal(requests, 0);
});

test("large summaries wait for every bounded part and finalize in source order", async () => {
  const calls = [], progress = [];
  let active = 0, peak = 0;
  const input = "A".repeat(4000000);
  const result = await large.summarize({ conversation: input, transferId, onProgress: value => progress.push(value),
    async post(payload) {
      calls.push(payload);
      if (payload.large.phase === "part") {
        peak = Math.max(peak, ++active);
        await new Promise(resolve => setTimeout(resolve, payload.large.index % 2 ? 1 : 5));
        active--;
        return { summary: `Part ${payload.large.index}`, receipt: `proof-${payload.large.index}` };
      }
      assert.equal(active, 0);
      assert.deepEqual(payload.parts, Array.from({ length: 8 }, (_, index) => ({ summary: `Part ${index}`, receipt: `proof-${index}` })));
      return { summary: "Complete handoff", summaryProofV3: "a".repeat(64) };
    } });
  assert.equal(result.partCount, 8);
  assert.equal(result.summary, "Complete handoff");
  assert.equal(peak, 3);
  assert.equal(calls.filter(call => call.large.phase === "final").length, 1);
  assert.equal(calls.filter(call => call.large.phase === "part").map(call => call.conversation).join(""), input);
  assert.deepEqual(progress.at(-1), { completed: 8, total: 8, phase: "final" });
});

test("a failed part cancels siblings and cannot finalize a partial handoff", async () => {
  const phases = [];
  let cancelled = 0;
  await assert.rejects(large.summarize({ conversation: "x".repeat(4000000), transferId,
    async post(payload, { signal }) {
      phases.push(payload.large.phase);
      if (payload.large.index === 0) throw Object.assign(new Error("failed part"), { code: "summary_failed" });
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => { cancelled++; reject(signal.reason); }, { once: true });
        if (signal.aborted) { cancelled++; reject(signal.reason); }
      });
    } }), error => error.code === "summary_failed");
  assert.equal(cancelled, 2);
  assert.equal(phases.length, 3, "Never dispatch queued parts after a fatal failure.");
  assert.equal(phases.includes("final"), false);
});

test("large cancellation, malformed part receipts and expired work never reach finalization", async () => {
  const controller = new AbortController(); controller.abort();
  await assert.rejects(large.summarize({ conversation: "x".repeat(2000001), transferId, signal: controller.signal,
    post() { assert.fail("cancelled input cannot submit"); } }));
  await assert.rejects(large.summarize({ conversation: "x".repeat(2000001), transferId,
    deadlineAt: Date.now() + 1000, post() { assert.fail("no summary budget remains"); } }));
  await assert.rejects(large.summarize({ conversation: "x".repeat(2000001), transferId,
    async post(payload) { assert.equal(payload.large.phase, "part"); return { summary: "partial", receipt: "" }; } }),
  error => error.code === "summary_invalid_response");
});

test("cancellation queued during large-chat preparation stops before any backend request", async () => {
  const controller = new AbortController();
  const cancelled = Object.assign(new Error("Source cancelled during preparation"), { code: "user_cancelled" });
  const timer = setTimeout(() => controller.abort(cancelled), 0);
  let requests = 0;
  try {
    await assert.rejects(large.summarize({ conversation: "x".repeat(4000000), transferId, signal: controller.signal,
      async post(payload) {
        requests++;
        return { summary: "Synthetic handoff", receipt: "synthetic-receipt" };
      } }), error => error.code === "user_cancelled");
    assert.equal(requests, 0);
  } finally { clearTimeout(timer); }
});

function backgroundFixture(fetchImpl, consent = () => true) {
  const source = fs.readFileSync(path.join(__dirname, "../extension/background.js"), "utf8");
  const code = source.slice(source.indexOf("function localPreviewAuthHeaders("), source.indexOf("// Opening a page after removal")) +
    source.slice(source.indexOf("async function readSummaryResponse("), source.indexOf("async function summarizeWithBackend(")) +
    source.slice(source.indexOf("async function createSummaryBackendError("), source.indexOf("function getCachedSummaryEntry(")) +
    source.slice(source.indexOf("async function summarizeLargeWithBackend("), source.indexOf("async function fetchSummaryFromBackend("));
  const active = { attemptId: transferId, status: "started", lastStage: "summary_request_started" };
  const telemetry = { attempt_id: transferId, character_count: 2000001, status: "started", last_stage: "summary_request_started" };
  const queued = [], checkpoints = [], localDebug = {}, proofs = new Map(), progress = [];
  const operation = { sourceTabId: 42, controller: new AbortController() };
  const sandbox = { AbortController, TextEncoder, TextDecoder, Date, URL, setTimeout, clearTimeout,
    CapTransferDiagnostics: require("../extension/transfer-diagnostics"), console: { info() {} },
    CapLargeTransfer: large, SUMMARY_BACKEND_URL: "https://context-generator-five.vercel.app/api/summarize", SUMMARY_CLIENT_HEADER: "cap-context-extension/1",
    isUuid: value => value === transferId, nowMs: Date.now, startSummaryServiceWorkerKeepAlive: () => () => {},
    getPreparedSummaryTelemetry: () => telemetry, getOrCreateTelemetryInstallId: async () => "install", hasTelemetryConsent: async () => consent(),
    waitForSummaryTelemetry: work => work, enqueueTelemetryWork: work => work(), restoreActiveTransferTelemetry: async () => {}, updatePreparedSummaryTelemetry() {},
    checkTransferOperation: op => op.controller.signal.throwIfAborted(), checkTransferDeadline() {}, checkTransferSource: async () => {},
    fetch: fetchImpl, recordKnownTransferTelemetryStage() {},
    recordTransferTelemetry: async report => checkpoints.push(report),
    // Transport tests inspect only when confirmation is offered; signature
    // verification belongs to the real endpoint/Edge receipt tests.
    sanitizeSummaryConfirmation: value => value.summary_proof ? value : null,
    activeTransferTelemetry: new Map([[transferId, active]]), summaryProofs: proofs, deferredReports: new Map(),
    mergeTransferTelemetryEvents: (_previous, next) => next,
    queueActiveTransferTelemetry: async payload => queued.push(payload), initializeTelemetryDelivery() {},
    chrome: { storage: { local: { set: async value => Object.assign(localDebug, value) } },
      tabs: { sendMessage: async (tabId, message) => progress.push({ tabId, message }) } }
  };
  vm.createContext(sandbox); new vm.Script(code).runInContext(sandbox);
  return { run: (conversation = "x".repeat(2000001), deadlineAt = null) => sandbox.summarizeLargeWithBackend(conversation, transferId, deadlineAt, operation),
    queued, checkpoints, localDebug, proofs, progress, sandbox, operation };
}

test("8M context overflow drains the first batch and merges only smaller, ordered replacement receipts", async () => {
  const input = "A1".repeat(4000000), retry = [], first = [], stopped = [];
  // Hold the overflow reply until part 0 has freed its slot for part 3.
  // Parts 1 and 2 must not block that refill, and 2 and 3 must then drain.
  let releaseOverflow;
  const refilled = new Promise(resolve => { releaseOverflow = resolve; });
  let offset = 0;
  const state = backgroundFixture(async (_url, options) => {
    const { large, conversation, parts } = JSON.parse(options.body);
    if (large.phase === "final") {
      assert.deepEqual(parts.map(p => p.receipt), retry.map((_, i) => "new-" + i));
      return Response.json({ summary: "Complete handoff", summaryProof: "combined-proof" });
    }
    if (large.total === 4) {
      first.push(large.index);
      if (large.index === 1) await refilled;
      if (large.index === 3) releaseOverflow();
      if (large.index === 0) return Response.json({ summary: "Discarded summary", receipt: "old" });
      if (large.index === 1) return new Response(JSON.stringify({ type: "result", data: {
        ok: false, status: 413, code: "summary_failed", contextLengthExceeded: true
      } }) + "\n", { headers: { "content-type": "application/x-ndjson" } });
      return new Promise((_, reject) => options.signal.addEventListener("abort", () => {
        stopped.push(large.index); reject(options.signal.reason);
      }, { once: true }));
    }
    assert.deepEqual(stopped.sort(), [2, 3]);
    assert.ok(conversation.length <= 750000);
    assert.equal(large.offset, offset);
    offset += conversation.length;
    retry.push(conversation);
    return Response.json({ summary: "Smaller part", receipt: "new-" + large.index });
  });
  const result = await state.run(input);
  assert.deepEqual(first, [0, 1, 2, 3]);
  assert.equal(retry.length, 11);
  assert.equal(retry.join(""), input);
  assert.equal(result.summary, "Complete handoff");
  assert.equal(state.queued.length, 1);
});

test("repeated context overflow stops after one repartition and never extends the part deadline", async () => {
  const counts = new Set(), deadlines = new Set();
  const input = "A1".repeat(4000000);
  await assert.rejects(large.summarize({ conversation: input, transferId, async post(payload, { deadlineAt }) {
    assert.equal(payload.large.phase, "part");
    counts.add(payload.large.total);
    deadlines.add(deadlineAt);
    return { partError: Object.assign(new Error("Overflow"), { contextLengthExceeded: true }) };
  } }), /Overflow/);
  assert.deepEqual([...counts], [4, 11]);
  assert.equal(deadlines.size, 1);
});

test("cancelling while overflow siblings drain prevents a replacement batch", async () => {
  const controller = new AbortController(), seen = [];
  const cancelled = Object.assign(new Error("Cancelled"), { code: "user_cancelled" });
  await assert.rejects(large.summarize({ conversation: "A1".repeat(4000000), transferId, signal: controller.signal,
    async post({ large }, { signal }) {
      seen.push(large.total);
      if (!large.index) return { partError: Object.assign(new Error("Overflow"), { contextLengthExceeded: true }) };
      return new Promise((_, reject) => signal.addEventListener("abort", () => {
        controller.abort(cancelled); reject(signal.reason);
      }, { once: true }));
    }
  }), error => error === cancelled);
  assert.deepEqual(seen, [4, 4, 4], "Leave the fourth part queued on overflow.");
});

test("large requests use the verified input count when the optional telemetry snapshot predates capture", async () => {
  const requests = [], input = "x".repeat(2000001);
  const state = backgroundFixture(async (_url, options) => {
    const payload = JSON.parse(options.body); requests.push(payload);
    assert.equal(payload.telemetry.character_count, input.length);
    if (payload.large.phase === "part") return { ok: true,
      json: async () => ({ summary: "Accepted part", receipt: `part-${payload.large.index}` }) };
    return { ok: true, json: async () => ({ summary: "Complete handoff" }) };
  });
  const pendingCapture = { attempt_id: transferId, character_count: null, status: "started", last_stage: "capture_started" };
  state.sandbox.getPreparedSummaryTelemetry = () => pendingCapture;
  await state.run(input);
  assert.equal(requests.length, 6);
  assert.equal(pendingCapture.character_count, null, "Do not mutate a shared diagnostic snapshot.");
});

test("background uses only the separate endpoint and persists only a complete final receipt", async () => {
  const requests = [];
  const state = backgroundFixture(async (url, options) => {
    assert.equal(url, "https://context-generator-five.vercel.app/api/large-summary");
    assert.equal(options.credentials, "omit"); assert.equal(options.redirect, "error");
    const payload = JSON.parse(options.body); requests.push(payload);
    assert.equal(payload.telemetry.character_count, 2000001);
    if (payload.large.phase === "part") {
      assert.equal(state.queued.length, 0);
      return { ok: true, json: async () => ({ summary: "partial", receipt: `part-${payload.large.index}` }) };
    }
    assert.equal(state.queued.length, 0);
    return { ok: true, json: async () => ({ summary: "final handoff", summaryProofV3: "a".repeat(64),
      summaryConfirmedAt: "2026-10-29T12:00:00Z", summaryModel: "nvidia/nemotron-3.5-super-vl:free", timing: { model: "nvidia/nemotron-3.5-super-vl:free" } }) };
  });
  const result = await state.run();
  assert.equal(requests.length, 6);
  assert.equal(result.summary, "final handoff");
  assert.equal(state.queued.length, 1);
  assert.equal(state.queued[0].last_stage, "summary_completed");
  assert.equal(state.proofs.size, 1);
  assert.ok(state.progress.every(item => item.tabId === 42 && !JSON.stringify(item.message).includes("partial")));
});

test("large checkpoints persist each concurrent part and final result without response text", async () => {
  const started = new Set();
  let atFirstResponse;
  const state = backgroundFixture(async (_url, options) => {
    const payload = JSON.parse(options.body);
    if (payload.large.phase === "part") {
      started.add(payload.large.index);
      await new Promise(resolve => setImmediate(resolve));
      atFirstResponse ??= started.size;
    }
    return { ok: true, status: 200, json: async () => ({ summary: "PRIVATE_SUMMARY", receipt: "PRIVATE_RECEIPT",
      timing: { provider: "openrouter", totalMs: 32100, openrouterMs: 32000, tokenharborMs: 32001,
        private: "PRIVATE_PROVIDER_BODY" } }) };
  });
  await state.run("x".repeat(3903674));
  assert.equal(atFirstResponse, 3, "Start three parts before the first reply.");
  const records = state.checkpoints.at(-1).diagnostics.large_summary_requests;
  assert.equal(records.length, 9);
  assert.ok(records.every(record => record.stage === "completed" && record.provider === "openrouter" && record.http_status === 200));
  assert.equal(records.at(-1).phase, "final");
  assert.ok(state.checkpoints.some(report => report.diagnostics.large_summary_requests.some(entry => entry.stage === "request")));
  assert.ok(state.checkpoints.some(report => report.diagnostics.large_summary_requests.some(entry => entry.stage === "headers")));
  assert.doesNotMatch(JSON.stringify(state.checkpoints), /PRIVATE|receipt|summaryProof|https:/);
});

clockTest("background cannot count completed parts after final summary failure", { tickMs: 50 }, async () => {
  const state = backgroundFixture(async (_url, options) => {
    const payload = JSON.parse(options.body);
    return payload.large.phase === "part"
      ? { ok: true, json: async () => ({ summary: "partial", receipt: `part-${payload.large.index}` }) }
      : { ok: false };
  });
  await assert.rejects(state.run(), error => error.code === "summary_failed");
  assert.equal(state.queued.length, 0);
  assert.equal(state.proofs.size, 0);
});

test("Firefox: large transfers recheck consent for each part and the final request", async () => {
  let granted = true;
  const requests = [];
  const state = backgroundFixture(async (_url, options) => {
    const payload = JSON.parse(options.body);
    requests.push(payload);
    if (payload.large.phase === "part") {
      if (granted) {
        granted = false;
        return interruptedBody();
      }
      return { ok: true, json: async () => ({ summary: "part", receipt: `part-${payload.large.index}` }) };
    }
    return { ok: true, json: async () => ({ summary: "Complete large summary." }) };
  }, () => granted);
  // Only the first three parts may already have consent. Recheck queued work too.
  const result = await state.run("x".repeat(2200000));
  assert.equal(result.summary, "Complete large summary.");
  assert.ok(requests[0].telemetry);
  const retries = requests.filter(r => r.large.phase === "part" && r.large.index === requests[0].large.index);
  assert.equal(retries.length, 2);
  assert.equal(Object.hasOwn(retries[1], "telemetry"), false);
  for (const request of requests.filter(r => r.large.phase === "final" || r.large.index >= 3))
    assert.equal(Object.hasOwn(request, "telemetry"), false);
  assert.equal(requests.length, 7);
});

clockTest("large fetch failures retain safe dispatch evidence before local recovery and sibling cancellation", { tickMs: 50 }, async () => {
  const state = backgroundFixture(async () => { throw new TypeError("PRIVATE_FETCH_ERROR https://PRIVATE/file.txt"); });
  await assert.rejects(state.run(), error => {
    assert.equal(error.diagnostics?.error_code, "summary_transport_failed");
    const record = error.diagnostics.summary_response_failures[0];
    assert.equal(record.phase, "request");
    assert.equal(record.reason, "fetch_failed");
    assert.equal(record.error_type, "TypeError");
    assert.equal(record.http_status, undefined);
    assert.equal(record.aborted, false);
    return true;
  });
  assert.equal(state.checkpoints.filter(report => report.diagnostics.summary_response_failures).length, 2,
    "Both attempts are retained; sibling cancellation cannot replace the initiating failure.");
  assert.doesNotMatch(JSON.stringify(state.checkpoints), /PRIVATE|https:|stack|headers|receipt/);
  const debug = state.localDebug["context-generator-summary-response-debug-v1"];
  assert.equal(debug.large_phase, "part");
  assert.ok([0, 1, 2, 3, 4].includes(debug.part_index), "The failed request belongs to this five-part transfer.");
});

clockTest("over-limit sibling abort preserves the original transport failure", { tickMs: 100 }, async () => {
  const state = backgroundFixture(async (_url, { body, signal }) => {
    if (JSON.parse(body).large.index < 2) throw new TypeError("disconnected");
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  });
  await assert.rejects(state.run(), error => error.diagnostics?.error_code === "summary_transport_failed");
});

test("large HTTP rejection and incomplete streams retain their actual failure boundary", async () => {
  for (const [response, code, reason, phase] of [
    [new Response(JSON.stringify({ code: "client_not_allowed", error: "PRIVATE_RESPONSE" }), { status: 403 }),
      "client_not_allowed", "http_rejected", "response_headers"],
    [new Response('{"type":"reset"}\n', { headers: { "content-type": "application/x-ndjson" } }),
      "summary_invalid_response", "stream_completion_invalid", "stream_completion_validation"]
  ]) {
    const state = backgroundFixture(async () => response.clone());
    await assert.rejects(state.run(), error => {
      assert.equal(error.diagnostics?.error_code, code);
      assert.equal(error.diagnostics.failure_site, "summary_response");
      const record = error.diagnostics.summary_response_failures[0];
      assert.equal(record.http_status, response.status);
      assert.equal(record.reason, reason); assert.equal(record.phase, phase);
      if (response.status === 200) { assert.ok(record.bytes_received > 0); assert.equal(record.eof, true); }
      return true;
    });
    assert.equal(state.checkpoints.filter(report => report.diagnostics.summary_response_failures).length, 1);
    assert.doesNotMatch(JSON.stringify(state.checkpoints), /PRIVATE|https:|stack|receipt/);
  }
});

function interruptedBody() {
  let reads = 0;
  return { ok: true, status: 200, headers: new Headers({ "content-type": "application/x-ndjson" }),
    body: { getReader: () => ({
      async read() {
        if (!reads++) return { done: false, value: new TextEncoder().encode('{"type":"reset"}\n') };
        throw new TypeError("PRIVATE_NETWORK_DISCONNECT");
      }, cancel: async () => {}, releaseLock() {}
    }) } };
}

for (const phase of ["part", "final"]) clockTest(`large interrupted ${phase} response retries only that request and retains completed work`, { tickMs: 50 }, async () => {
  const requests = [], tries = new Map();
  const state = backgroundFixture(async (_url, options) => {
    const payload = JSON.parse(options.body), key = `${payload.large.phase}:${payload.large.index ?? "final"}`;
    requests.push(payload); tries.set(key, (tries.get(key) || 0) + 1);
    if (payload.large.phase === phase && (phase === "final" || payload.large.index === 3) && tries.get(key) === 1)
      return interruptedBody();
    if (payload.large.phase === "final") {
      assert.equal(payload.parts.length, 5);
      assert.deepEqual(payload.parts.map(part => part.receipt), ["proof-0", "proof-1", "proof-2", "proof-3", "proof-4"]);
    }
    return new Response(JSON.stringify({ summary: "Complete accepted result", receipt: `proof-${payload.large.index}`,
      summaryProofV3: "a".repeat(64), summaryConfirmedAt: "2026-10-31T00:00:00Z", summaryModel: "nvidia/nemotron-3.5-super-vl:free" }));
  });
  assert.equal((await state.run()).summary, "Complete accepted result");
  assert.equal(requests.length, 7, "Do not repeat completed parts or restart the whole transfer.");
  assert.ok([...tries.values()].every(count => count <= 2));
  const repeated = requests.filter(payload => payload.large.phase === phase && (phase === "final" || payload.large.index === 3));
  assert.deepEqual(repeated[0], repeated[1], "The retry preserves the exact request and receipt chain.");
  assert.equal(state.queued.length, 1);
  assert.ok(state.checkpoints.at(-1).diagnostics.large_summary_requests.every(entry => entry.stage === "completed"));
  const failures = state.checkpoints.filter(report => report.diagnostics.summary_response_failures);
  assert.equal(failures.at(-1).diagnostics.summary_response_failures[0].reason, "body_read_failed");
  assert.doesNotMatch(JSON.stringify(state.checkpoints), /PRIVATE|Complete accepted result|proof-|https:/);
});

clockTest("large repeated body disconnects stop after one retry without finalizing partial results", { tickMs: 50 }, async () => {
  const calls = [];
  const state = backgroundFixture(async (_url, options) => {
    const payload = JSON.parse(options.body); calls.push(payload.large);
    if (payload.large.index === 3) return interruptedBody();
    return new Response(JSON.stringify({ summary: "Completed part", receipt: `proof-${payload.large.index}` }));
  });
  assert.equal((await state.run()).timing.backend.largeChat.rawParts, 1);
  assert.equal(calls.filter(call => call.index === 3).length, 2);
  assert.equal(calls.some(call => call.phase === "final"), false);
  assert.equal(state.proofs.size, 0);
  const failures = state.checkpoints.filter(report => report.diagnostics.summary_response_failures).at(-1).diagnostics.summary_response_failures;
  assert.equal(failures.length, 2);
  assert.deepEqual(Array.from(failures, entry => entry.attempt), [1, 2]);
});

test("large cancellation during an interrupted body never starts a retry", async () => {
  let calls = 0;
  const state = backgroundFixture(async () => {
    calls++;
    const response = interruptedBody();
    const getReader = response.body.getReader;
    response.body.getReader = () => {
      const reader = getReader();
      reader.read = async () => { state.operation.controller.abort(Object.assign(new Error("cancelled"), { code: "user_cancelled" }));
        throw new TypeError("PRIVATE_CANCELLED_BODY"); };
      return reader;
    };
    return response;
  });
  await assert.rejects(state.run());
  assert.ok(calls <= 3, "Already concurrent requests may exist, but no retry is submitted.");
});

clockTest("large body retries share the original absolute request budget", { tickMs: 1000, maxElapsedMs: 116000 }, async () => {
  let tries = 0;
  const state = backgroundFixture(async (_url, options) => {
    const payload = JSON.parse(options.body);
    if (payload.large.index !== 3) return new Response(JSON.stringify({ summary: "Part", receipt: "proof" }));
    if (++tries === 1) {
      await new Promise(resolve => setTimeout(resolve, 60000));
      return interruptedBody();
    }
    return new Promise((_, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true }));
  });
  assert.equal((await state.run()).timing.backend.largeChat.rawParts, 1);
  assert.equal(tries, 2);
  const failure = state.checkpoints.filter(report => report.diagnostics.summary_response_failures).at(-1).diagnostics.summary_response_failures.at(-1);
  assert.equal(failure.deadline_elapsed, true);
  assert.equal(failure.aborted, true);
});

clockTest("large requests record an elapsed timeout before response headers", { tickMs: 1000, maxElapsedMs: 215000 }, async () => {
  const state = backgroundFixture((_url, { signal }) => new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  await assert.rejects(state.run(), error => {
    assert.equal(error.diagnostics?.error_code, "summary_timeout");
    const record = error.diagnostics.summary_response_failures[0];
    assert.equal(record.phase, "request"); assert.equal(record.reason, "aborted");
    assert.equal(record.aborted, true); assert.equal(record.deadline_elapsed, true);
    assert.ok(record.elapsed_ms >= 110000);
    return true;
  });
});

for (const phase of ["part", "final"]) clockTest(`large ${phase} retries transient service failure once after two seconds`, { tickMs: 100, maxElapsedMs: 15000 }, async () => {
  const calls = [], attempts = new Map();
  const state = backgroundFixture(async (_url, options) => {
    const payload = JSON.parse(options.body), key = `${payload.large.phase}:${payload.large.index ?? "final"}`;
    calls.push({ payload, at: Date.now() });
    const count = (attempts.get(key) || 0) + 1; attempts.set(key, count);
    if (payload.large.phase === phase && (phase === "final" || payload.large.index === 0) && count === 1)
      return new Response(JSON.stringify({ code: phase === "part" ? "service_busy" : "summary_timeout" }), { status: phase === "part" ? 503 : 504 });
    return new Response(JSON.stringify(payload.large.phase === "part"
      ? { summary: "Part", receipt: `proof-${payload.large.index}` } : { summary: "Final" }));
  });
  assert.equal((await state.run()).summary, "Final");
  const repeated = calls.filter(call => call.payload.large.phase === phase && (phase === "final" || call.payload.large.index === 0));
  assert.equal(repeated.length, 2);
  assert.ok(repeated[1].at - repeated[0].at >= 2000);
  assert.deepEqual(repeated[0].payload, repeated[1].payload);
  assert.equal(calls.length, 7, "Completed parts are not repeated.");
  assert.ok(state.checkpoints.at(-1).diagnostics.large_summary_requests.every(entry => entry.stage === "completed"));
});

for (const phase of ["part", "final"]) for (const header of ["60", "date", "stream", null, "invalid"])
clockTest(`large ${phase} honors 429 Retry-After (${header ?? "missing"})`, { tickMs: 100, maxElapsedMs: 90000 }, async () => {
  const calls = [], repeated = [];
  let expectedDelay;
  const state = backgroundFixture(async (_url, options) => {
    const payload = JSON.parse(options.body); calls.push(payload);
    if (payload.large.phase === phase && (phase === "final" || payload.large.index === 0)) {
      repeated.push({ payload, at: Date.now() });
      if (repeated.length === 1) {
        if (header === "stream") {
          expectedDelay = 75000;
          return new Response(JSON.stringify({ type: "result", data: {
            ok: false, code: "rate_limited", status: 429, retryAfterMs: expectedDelay
          } }) + "\n", { headers: { "Content-Type": "application/x-ndjson" } });
        }
        const retryAfter = header === "date" ? new Date(Date.now() + 75000).toUTCString() : header;
        expectedDelay = header === "date" ? Date.parse(retryAfter) - Date.now() : 60000;
        return new Response(JSON.stringify({ code: "rate_limited" }), {
          status: 429, headers: retryAfter === null ? {} : { "Retry-After": retryAfter }
        });
      }
    }
    return new Response(JSON.stringify(payload.large.phase === "part"
      ? { summary: "Part", receipt: `proof-${payload.large.index}` } : { summary: "Final" }));
  });
  assert.equal((await state.run()).summary, "Final");
  assert.equal(repeated.length, 2);
  const elapsed = repeated[1].at - repeated[0].at;
  assert.ok(elapsed >= expectedDelay, "Do not retry before the server permits it.");
  assert.ok(elapsed < expectedDelay + 1000, "Dispatch promptly after the requested wait.");
  assert.deepEqual(repeated[0].payload, repeated[1].payload);
  assert.equal(calls.length, 7, "Completed parts are not repeated.");
});

for (const phase of ["part", "final"])
clockTest(`large ${phase} stops immediately when the 429 wait cannot fit its deadline`, { tickMs: 1000, maxElapsedMs: 270000 }, async () => {
  const calls = [];
  let rejectedAt;
  const state = backgroundFixture(async (_url, options) => {
    const payload = JSON.parse(options.body); calls.push(payload.large);
    await new Promise(resolve => setTimeout(resolve, payload.large.phase === "part" ? 40000 : 90000));
    if (payload.large.phase === phase && (phase === "final" || payload.large.index === 4)) {
      rejectedAt = Date.now();
      return new Response(JSON.stringify({ code: "rate_limited" }), { status: 429, headers: { "Retry-After": "60" } });
    }
    return new Response(JSON.stringify({ summary: "Part", receipt: `proof-${payload.large.index}` }));
  });
  // Two 40s waves leave 50s of the 130s part budget before the merge reserve.
  // A subsequent 90s merge leaves 40s. Neither can fit the 60s retry.
  const run = state.run("x".repeat(2200000), Date.now() + 275000);
  if (phase === "part") assert.equal((await run).timing.backend.largeChat.rawParts, 1);
  else await assert.rejects(run, error => error.code === "rate_limited");
  assert.equal(calls.filter(call => call.phase === phase && (phase === "final" || call.index === 4)).length, 1);
  assert.ok(Date.now() - rejectedAt < 1000, "Stop without waiting or submitting another request.");
  if (phase === "part") assert.equal(calls.some(call => call.phase === "final"), false);
  assert.equal(state.proofs.size, 0);
});

for (const status of [502, 429]) clockTest(`large ${status} failures use original text after one retry without a final request`, { tickMs: 100, maxElapsedMs: 75000 }, async () => {
  const calls = [];
  const state = backgroundFixture(async (_url, options) => {
    const payload = JSON.parse(options.body); calls.push(payload.large);
    if (payload.large.index === 0) return new Response(JSON.stringify({ code: "summary_failed" }), { status, headers: { "Retry-After": "60" } });
    return new Response(JSON.stringify({ summary: "Part", receipt: "proof" }));
  });
  assert.equal((await state.run()).timing.backend.largeChat.rawParts, 1);
  assert.equal(calls.filter(call => call.index === 0).length, 2);
  assert.equal(calls.some(call => call.phase === "final"), false);
});

clockTest("a timed-out large request retries with time left in its phase", { tickMs: 1000, maxElapsedMs: 150000 }, async () => {
  let attempts = 0;
  const state = backgroundFixture(async (_url, options) => {
    const payload = JSON.parse(options.body);
    if (payload.large.index === 0 && ++attempts === 1)
      return new Promise((_, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true }));
    return new Response(JSON.stringify(payload.large.phase === "part"
      ? { summary: "Part", receipt: `proof-${payload.large.index}` } : { summary: "Final" }));
  });
  assert.equal((await state.run()).summary, "Final");
  assert.equal(attempts, 2);
});

for (const total of [7, 8]) clockTest(`two exhausted parts out of ${total} respect the quarter limit`, { tickMs: 100 }, async () => {
  const input = Array.from({ length: total }, (_, i) => ("  原文 " + i + "\r\n").padEnd(500000, String(i))).join("");
  const calls = [];
  const state = backgroundFixture(async (_url, options) => {
    const { large: { phase, index } } = JSON.parse(options.body);
    assert.equal(phase, "part");
    calls.push(index);
    if (index === 1 || index === 6) return new Response(JSON.stringify({ code: "summary_failed" }), { status: 502 });
    return new Response(JSON.stringify({ summary: "Summary " + index, receipt: "proof-" + index }));
  });
  if (total === 7) await assert.rejects(state.run(input), error => error.code === "summary_failed");
  else {
    const result = await state.run(input);
    assert.equal(result.timing.backend.largeChat.rawParts, 2);
    assert.equal(result.timing.backend.fallback.used, true);
    const expected = large.split(input).map(({ conversation }, i) => i === 1 || i === 6
      ? `Part ${i + 1} of 8 (original text)\n${conversation}` : `Part ${i + 1} of 8 (summary)\nSummary ${i}`);
    assert.ok(result.summary.includes(expected.join("\n\n")));
    assert.deepEqual(calls.sort(), [0, 1, 1, 2, 3, 4, 5, 6, 6, 7]);
  }
  assert.equal(state.proofs.size, 0);
  assert.doesNotMatch(JSON.stringify(state.checkpoints), /原文|Summary |proof-/);
});

clockTest("an exhausted 8M part cannot produce a mixed paste, merge or proof", { tickMs: 100 }, async () => {
  const indices = [];
  const state = backgroundFixture(async (_url, options) => {
    const { large, telemetry } = JSON.parse(options.body);
    assert.equal(telemetry.character_count, 8000000);
    indices.push(large.index);
    if (large.index === 2) return new Response(JSON.stringify({ code: "summary_failed" }), { status: 502 });
    return new Response(JSON.stringify({ summary: "Accepted part", receipt: "proof" }));
  });
  await assert.rejects(state.run("x".repeat(8000000)), error => error.code === "summary_failed");
  assert.deepEqual(indices.sort(), [0, 1, 2, 2, 3]);
  assert.equal(state.proofs.size, 0);
  assert.equal(state.queued.length, 0);
});

test("a permanent large request rejection is not retried", async () => {
  let attempts = 0;
  const state = backgroundFixture(async (_url, options) => {
    const payload = JSON.parse(options.body);
    if (payload.large.index === 0) {
      attempts++;
      return new Response(JSON.stringify({ code: "client_not_allowed" }), { status: 403 });
    }
    return new Response(JSON.stringify({ summary: "Part", receipt: "proof" }));
  });
  await assert.rejects(state.run(), error => error.code === "client_not_allowed");
  assert.equal(attempts, 1);
});

for (const status of [503, 429]) clockTest(`cancellation during large ${status} retry delay prevents another request`, { tickMs: 100, maxElapsedMs: 15000 }, async () => {
  let calls = 0;
  const state = backgroundFixture(async () => {
    calls++;
    if (calls === 1) setTimeout(() => state.operation.controller.abort(Object.assign(new Error("cancelled"), { code: "user_cancelled" })), 500);
    return new Response(JSON.stringify({ code: status === 429 ? "rate_limited" : "service_busy" }), { status, headers: { "Retry-After": "60" } });
  });
  await assert.rejects(state.run());
  assert.equal(calls, 3, "Only the already concurrent first requests were sent.");
});

clockTest("large request transit can finish after 85 seconds without aborting accepted work", { tickMs: 1000, maxElapsedMs: 105000 }, async () => {
  let calls = 0;
  const state = backgroundFixture(async (_url, options) => {
    const payload = JSON.parse(options.body);
    if (++calls === 1) await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 95000);
      options.signal.addEventListener("abort", () => { clearTimeout(timer); reject(options.signal.reason); }, { once: true });
    });
    return { ok: true, json: async () => payload.large.phase === "part"
      ? { summary: "Accepted part", receipt: `part-${payload.large.index}` } : { summary: "Complete handoff" } };
  });
  assert.equal((await state.run()).summary, "Complete handoff");
  assert.ok(state.checkpoints.some(report => report.diagnostics.large_summary_requests.some(entry => entry.stage === "completed")));
});

test("missing large part receipts retain response validation evidence", async () => {
  const state = backgroundFixture(async () => new Response(JSON.stringify({ summary: "PRIVATE_PART", receipt: "" })));
  await assert.rejects(state.run(), error => {
    assert.equal(error.diagnostics?.error_code, "summary_invalid_response");
    assert.equal(error.diagnostics.summary_response_failures[0].phase, "summary_validation");
    return true;
  });
});

test("a lost or missing worker summary reply has a distinct message diagnosis", async () => {
  const source = fs.readFileSync(path.join(__dirname, "../extension/platform-content.js"), "utf8");
  const code = source.slice(source.indexOf("  async function notifyBackground("), source.indexOf("  function getRuntimeAssetBaseUrl("));
  for (const [sendMessage, expected] of [
    [async () => { throw new Error("PRIVATE_PORT_ERROR"); }, "message_transport_failed"],
    [async () => undefined, "message_reply_missing"],
    [async () => ({ arbitrary: true }), "message_reply_invalid"]
  ]) {
    const sandbox = { extensionRuntime: { sendMessage }, isExtensionContextInvalidated: () => false };
    vm.createContext(sandbox); new vm.Script(code).runInContext(sandbox);
    await assert.rejects(sandbox.notifyBackground({ type: "SUMMARIZE_WITH_BACKEND" }), error => {
      assert.equal(error.code, expected); assert.doesNotMatch(error.message, /PRIVATE/); return true;
    });
  }
});
