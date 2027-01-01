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
  assert.equal(peak, 8);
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
  assert.equal(cancelled, 7);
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
    source.slice(source.indexOf("async function summarizeLargeWithBackend("), source.indexOf("async function fetchSummaryFromBackend(")) +
    source.slice(source.indexOf("function getBackgroundFailureDiagnostics("), source.indexOf("function nowMs()"));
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
  let offset = 0;
  const state = backgroundFixture(async (_url, options) => {
    const { large, conversation, parts } = JSON.parse(options.body);
    if (large.phase === "final") {
      assert.deepEqual(parts.map(p => p.receipt), retry.map((_, i) => "new-" + i));
      return Response.json({ summary: "Complete handoff", summaryProof: "combined-proof" });
    }
    if (large.total === 4) {
      first.push(large.index);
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
  assert.deepEqual(seen, [4, 4, 4, 4]);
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
    assert.equal(url, "https://context-generator-five.vercel.app/api/large-summary?cc_try=1");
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
  assert.equal(atFirstResponse, 8, "Dispatch every part before receiving the first reply.");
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
  // All initial parts may already have consent. Recheck before retry and merge.
  const result = await state.run("x".repeat(2200000));
  assert.equal(result.summary, "Complete large summary.");
  assert.ok(requests[0].telemetry);
  assert.equal(requests.at(-2).large.index, requests[0].large.index);
  assert.equal(Object.hasOwn(requests.at(-2), "telemetry"), false);
  assert.equal(Object.hasOwn(requests.at(-1), "telemetry"), false);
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
    assert.equal(record.summary_phase, "part");
    assert.equal(record.request_attempt, 1);
    assert.ok(record.part_index >= 0 && record.part_index < record.part_total);
    return true;
  });
  assert.equal(state.checkpoints.filter(report => report.diagnostics.summary_response_failures).length, 2,
    "Both attempts are retained; sibling cancellation cannot replace the initiating failure.");
  assert.doesNotMatch(JSON.stringify(state.checkpoints), /PRIVATE|https:|stack|headers|receipt/);
  const debug = state.localDebug["context-generator-summary-response-debug-v1"];
  assert.equal(debug.large_phase, "part");
  assert.ok([0, 1, 2, 3, 4].includes(debug.part_index), "The failed request belongs to this five-part transfer.");
});

clockTest("over-limit transport failure waits only for useful healthy evidence within the original phase", { tickMs: 100 }, async () => {
  const attempts = new Map(), aborted = [], began = Date.now();
  const state = backgroundFixture(async (_url, { body, signal }) => {
    const index = JSON.parse(body).large.index;
    attempts.set(index, (attempts.get(index) || 0) + 1);
    if (index < 2) throw new TypeError("disconnected");
    return new Promise((_, reject) => signal.addEventListener("abort", () => {
      aborted.push(index); reject(signal.reason);
    }, { once: true }));
  });
  // 250s overall leaves 105s for parts, hence 30s to find a healthy sibling
  // before a fresh 75s provider race would no longer fit.
  await assert.rejects(state.run(undefined, began + 250000), error => error.diagnostics?.error_code === "summary_transport_failed");
  assert.equal(attempts.get(0), 2); assert.equal(attempts.get(1), 2);
  assert.deepEqual(aborted.sort(), [2, 3, 4]);
  assert.ok(Date.now() - began >= 30000 && Date.now() - began < 31000);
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
  assert.ok(calls <= 5, "Already concurrent requests may exist, but no retry is submitted.");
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
    await new Promise(resolve => setTimeout(resolve, payload.large.phase === "part" ? 80000 : 90000));
    if (payload.large.phase === phase && (phase === "final" || payload.large.index === 4)) {
      rejectedAt = Date.now();
      return new Response(JSON.stringify({ code: "rate_limited" }), { status: 429, headers: { "Retry-After": "60" } });
    }
    return new Response(JSON.stringify({ summary: "Part", receipt: `proof-${payload.large.index}` }));
  });
  // With 210s for summary, an 80s part leaves 50s before the merge reserve.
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
  assert.equal(calls, 5, "Only the already concurrent first requests were sent.");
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

function exactIncidentInput() {
  const chars = 3495099, byteExtra = 99424;
  const pattern = 'Synthetic decision "retained"\\path\r\nNext work remains open. ';
  const ascii = pattern.repeat(Math.ceil((chars - byteExtra) / pattern.length)).slice(0, chars - byteExtra);
  const input = "é".repeat(byteExtra) + ascii;
  assert.equal(input.length, chars);
  assert.equal(Buffer.byteLength(input), 3594523);
  return input;
}

clockTest("incident #521: recover only two exhausted transport parts and finish the real ordered signed merge",
  { tickMs: 100, maxElapsedMs: 160000 }, async t => {
    const handler = require("../api/large-summary"), protocol = require("../api/large-summary-protocol");
    const { resetRequestSecurityForTests } = require("../api/request-security");
    const { EventEmitter } = require("node:events");
    const { AsyncLocalStorage } = require("node:async_hooks");
    const checkpointContract = require("../supabase/functions/_shared/multipart-checkpoint");
    const lifecycle = new AsyncLocalStorage(), lifetimes = [], checkpointEvents = [];
    const contextKey = Symbol.for("@vercel/request-context"), oldContext = globalThis[contextKey];
    globalThis[contextKey] = { get: () => lifecycle.getStore() };
    t.after(() => {
      if (oldContext === undefined) delete globalThis[contextKey]; else globalThis[contextKey] = oldContext;
    });
    const originalEnv = { ...process.env }, secret = "offline-audit-signing-secret-minimum-length";
    Object.assign(process.env, {
      TELEMETRY_SIGNING_KEY: secret, OPENROUTER_API_KEY: "offline-fixture", OPENROUTER_ENABLED: "true",
      LARGE_SUMMARY_ENABLED: "true", TOKENHARBOR_ENABLED: "false",
      SUPABASE_TELEMETRY_FUNCTION_URL: "https://edge.invalid/telemetry",
      SUPABASE_TELEMETRY_PUBLISHABLE_KEY: "synthetic-only",
      TELEMETRY_RELAY_SECRET: "synthetic-relay-secret-at-least-32-bytes"
    });
    for (const key of ["TOKENHARBOR_API_KEY", "TOKENHARBOR_BACKUP_API_KEY"])
      delete process.env[key];
    handler.__test.resetRateLimit(); resetRequestSecurityForTests();
    t.after(() => {
      for (const key of Object.keys(process.env)) if (!Object.hasOwn(originalEnv, key)) delete process.env[key];
      Object.assign(process.env, originalEnv);
      handler.__test.resetRateLimit(); resetRequestSecurityForTests();
    });
    // Match the reported shape without using the original conversation or any
    // actual credentials/provider. Only synthetic transport errors are injected.
    const input = exactIncidentInput(), parts = new Map(), providerSizes = [], requests = [], attempts = new Map();
    const wait = (ms, signal) => new Promise((resolve, reject) => {
      const stop = () => { clearTimeout(timer); reject(signal.reason); };
      const timer = setTimeout(() => { signal.removeEventListener("abort", stop); resolve(); }, ms);
      signal.addEventListener("abort", stop, { once: true });
      if (signal.aborted) stop();
    });
    t.mock.method(globalThis, "fetch", async (url, options) => {
      if (url === "https://edge.invalid/telemetry") {
        const envelope = JSON.parse(options.body);
        assert.equal(envelope.context.attempt_id, transferId);
        assert.equal(envelope.context.character_count, input.length);
        if (envelope.kind === "multipart_checkpoint") {
          assert.ok(checkpointContract.validate(envelope.event));
          checkpointEvents.push(envelope.event);
        } else assert.equal(envelope.kind, "provider_failure");
        return new Response(null, { status: 204 });
      }
      assert.equal(new URL(url).hostname, "openrouter.ai", "Only the synthetic provider or telemetry sink is reachable.");
      const payload = JSON.parse(options.body);
      providerSizes.push(Buffer.byteLength(options.body));
      const text = JSON.parse(payload.messages[1].content).conversation;
      if (text.length > 100000) parts.set(text, (parts.get(text) || 0) + 1);
      return Response.json({ choices: [{
        message: { content: "Synthetic accepted design, preserve outstanding requirements and next debugging action." },
        finish_reason: "stop"
      }] });
    });
    const state = backgroundFixture(async (url, options) => {
      const target = new URL(url);
      assert.equal(target.origin + target.pathname, "https://context-generator-five.vercel.app/api/large-summary");
      const clientTry = Number(target.searchParams.get("cc_try"));
      const payload = JSON.parse(options.body), bytes = Buffer.byteLength(options.body);
      requests.push({ phase: payload.large.phase, index: payload.large.index ?? payload.large.total,
        bytes, at: Date.now(), clientTry });
      if (payload.large.phase === "part") {
        const index = payload.large.index, tries = (attempts.get(index) || 0) + 1;
        attempts.set(index, tries);
        assert.equal(clientTry, tries, "The HTTP query identifies the actual part attempt, including recovery.");
        if (index < 2 && tries < 3) {
          await wait(tries === 1 ? (index ? 1564 : 1301) : (index ? 39131 : 21355), options.signal);
          throw new TypeError("SYNTHETIC_FETCH_FAILURE");
        }
        if (index >= 2) await wait(60000 + (index - 2) * 2000, options.signal);
      }
      const headers = { ...options.headers, origin: "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "content-length": String(bytes), "x-forwarded-for": "203.0.113.8" };
      const req = { method: "POST", body: options.body, headers, query: Object.fromEntries(target.searchParams) };
      assert.equal(protocol.validateRequest(req).ok, true);
      const res = Object.assign(new EventEmitter(), {
        statusCode: 200, headers: {}, chunks: [], writableEnded: false, destroyed: false,
        setHeader(name, value) { this.headers[name] = value; },
        status(code) { this.statusCode = code; return this; },
        flushHeaders() { this.headersSent = true; },
        write(chunk) { this.chunks.push(chunk); this.headersSent = true; },
        end(chunk) { if (chunk) this.chunks.push(chunk); this.writableEnded = true; },
        json(body) { this.end(JSON.stringify(body)); this.headers["content-type"] = "application/json"; return this; }
      });
      await lifecycle.run({ waitUntil: promise => lifetimes.push(promise) }, () => handler(req, res));
      return new Response(res.chunks.join(""), { status: res.statusCode, headers: res.headers });
    });
    state.sandbox.getPreparedSummaryTelemetry = () => ({
      attempt_id: transferId, install_id: "22222222-2222-4222-8222-222222222222", attempted_at: new Date().toISOString(),
      source_platform: "deepseek", destination_platform: "deepseek", extension_version: "40.0.4",
      character_count: input.length, status: "started", last_stage: "summary_request_started", failure_reason: null
    });
    const started = Date.now(), result = await state.run(input, started + 296000);
    assert.equal(requests.filter(r => r.phase === "part").length, 11);
    assert.deepEqual([...attempts.entries()].sort((a, b) => a[0] - b[0]), [[0,3],[1,3],[2,1],[3,1],[4,1],[5,1],[6,1]]);
    assert.ok(requests.filter(r => r.phase === "part" && r.index < 2).slice(-2).every(r => r.at >= started + 60000));
    assert.equal(requests.at(-1).phase, "final");
    assert.equal(requests.at(-1).clientTry, 1);
    await Promise.all(lifetimes);
    assert.equal(lifetimes.length, 8, "Only admitted requests register a server checkpoint lifetime.");
    const terminal = checkpointEvents.filter(event => event.outcome).sort((a,b) => a.part_index - b.part_index);
    assert.deepEqual(terminal.map(event => [event.phase, event.part_index, event.client_try]), [
      ["part",0,3], ["part",1,3], ["part",2,1], ["part",3,1], ["part",4,1], ["part",5,1], ["part",6,1], ["final",7,1]
    ]);
    assert.ok(terminal.every(event => event.openrouter_dispatched && event.status === 200 && event.outcome === "ok"));
    assert.equal(new Set(terminal.map(event => event.request_id)).size, 8);
    assert.doesNotMatch(JSON.stringify(checkpointEvents), /Synthetic|conversation|proof-|https:\/\//);
    assert.ok(requests.every(r => r.bytes <= 3000000));
    assert.ok(providerSizes.every(n => n <= 3800000));
    for (const part of large.split(input)) assert.ok(parts.has(part.conversation));
    assert.equal([...parts.values()].reduce((sum, count) => sum + count, 0), 7);
    assert.equal(providerSizes.length, 8, "Only the seven accepted parts and final merge reach the fixture provider.");
    assert.equal(state.queued.length, 1, "Only the signed final summary proof is queued.");
    assert.match(result.summary, /Synthetic accepted design/);
    assert.ok(state.checkpoints.at(-1).diagnostics.large_summary_requests.every(record => record.stage === "completed"));
    const failureSamples = state.checkpoints.filter(report => report.diagnostics.summary_response_failures).at(-1)
      .diagnostics.summary_response_failures;
    assert.equal(failureSamples.length, 2);
    assert.deepEqual(Array.from(failureSamples, sample => [sample.attempt, sample.part_index, sample.request_attempt, sample.summary_phase]),
      [[1,0,1,"part"],[2,1,1,"part"]]);
  });

clockTest("one exhausted pre-header transport part retains the exact existing raw fallback", { tickMs: 100 }, async () => {
  const input = exactIncidentInput(), attempts = new Map();
  const state = backgroundFixture(async (_url, options) => {
    const { large: meta } = JSON.parse(options.body);
    assert.equal(meta.phase, "part");
    attempts.set(meta.index, (attempts.get(meta.index) || 0) + 1);
    if (meta.index === 0) throw new TypeError("SYNTHETIC_FETCH_FAILURE");
    return Response.json({ summary: "Summary " + meta.index, receipt: "proof-" + meta.index });
  });
  const result = await state.run(input);
  assert.equal(attempts.get(0), 2);
  assert.equal(result.timing.backend.largeChat.requests, 8);
  assert.equal(result.timing.backend.largeChat.rawParts, 1);
  assert.ok(result.summary.includes("Part 1 of 7 (original text)\n" + large.split(input)[0].conversation));
  assert.equal(state.proofs.size, 0);
  assert.equal(state.checkpoints.at(-1).diagnostics.large_summary_requests[0].stage, "failed");
});

for (const [recover, expectedRaw] of [[1, 1], [0, null]]) clockTest(
  `at most two extra transport requests preserve the quarter limit (${recover} recover)`, { tickMs: 100 },
  async () => {
    const input = exactIncidentInput(), attempts = new Map();
    const state = backgroundFixture(async (_url, options) => {
      const { large: meta } = JSON.parse(options.body);
      assert.equal(meta.phase, "part");
      const count = (attempts.get(meta.index) || 0) + 1;
      attempts.set(meta.index, count);
      if (meta.index < 2 && (count < 3 || meta.index >= recover))
        throw new TypeError("SYNTHETIC_FETCH_FAILURE");
      return Response.json({ summary: "Summary " + meta.index, receipt: "proof-" + meta.index });
    });
    if (expectedRaw === null) await assert.rejects(state.run(input), error => error.diagnostics?.error_code === "summary_transport_failed");
    else {
      const result = await state.run(input);
      assert.equal(result.timing.backend.largeChat.rawParts, expectedRaw);
      assert.ok(result.summary.includes("Part 1 of 7 (summary)\nSummary 0"));
      assert.ok(result.summary.includes("Part 2 of 7 (original text)\n" + large.split(input)[1].conversation));
    }
    assert.deepEqual([...attempts.entries()].sort((a,b) => a[0]-b[0]), [[0,3],[1,3],[2,1],[3,1],[4,1],[5,1],[6,1]]);
    assert.equal(state.proofs.size, 0);
  }
);

clockTest("all-part pre-header outages do not admit any third requests", { tickMs: 100 }, async () => {
  const attempts = new Map();
  const state = backgroundFixture(async (_url, options) => {
    const index = JSON.parse(options.body).large.index;
    attempts.set(index, (attempts.get(index) || 0) + 1);
    throw new TypeError("SYNTHETIC_FETCH_FAILURE");
  });
  await assert.rejects(state.run(exactIncidentInput()), error => error.diagnostics?.error_code === "summary_transport_failed");
  assert.equal(attempts.size, 7);
  assert.ok([...attempts.values()].every(count => count <= 2));
  assert.equal(state.proofs.size, 0);
});

clockTest("mixed HTTP and transport failures never authorize a third attempt for that part", { tickMs: 100 }, async () => {
  const attempts = new Map();
  const state = backgroundFixture(async (_url, options) => {
    const { large: meta } = JSON.parse(options.body);
    assert.equal(meta.phase, "part");
    const count = (attempts.get(meta.index) || 0) + 1;
    attempts.set(meta.index, count);
    if (meta.index < 2) {
      if (count === 1) return Response.json({ code: "service_busy" }, { status: 503 });
      throw new TypeError("SYNTHETIC_FETCH_FAILURE");
    }
    return Response.json({ summary: "Accepted", receipt: "proof-" + meta.index });
  });
  await assert.rejects(state.run(exactIncidentInput()), error => error.diagnostics?.error_code === "summary_transport_failed");
  assert.equal(attempts.get(0), 2);
  assert.equal(attempts.get(1), 2);
  assert.equal(state.proofs.size, 0);
});

clockTest("transport recovery never extends the policy above 4M", { tickMs: 100 }, async () => {
  const attempts = new Map();
  const state = backgroundFixture(async (_url, options) => {
    const { large: meta } = JSON.parse(options.body);
    const count = (attempts.get(meta.index) || 0) + 1;
    attempts.set(meta.index, count);
    assert.equal(meta.phase, "part");
    if (meta.index === 0) throw new TypeError("SYNTHETIC_FETCH_FAILURE");
    return Response.json({ summary: "Accepted", receipt: "proof-" + meta.index });
  });
  await assert.rejects(state.run("x".repeat(8000000)), error => error.diagnostics?.error_code === "summary_transport_failed");
  assert.equal(attempts.get(0), 2);
  assert.equal(state.proofs.size, 0);
});

clockTest("cancelling while waiting for a healthy sibling prevents transport recovery", { tickMs: 100 }, async () => {
  const attempts = new Map(), cancelled = Object.assign(new Error("Cancelled"), { code: "user_cancelled" });
  const state = backgroundFixture(async (_url, options) => {
    const { large: meta } = JSON.parse(options.body);
    const count = (attempts.get(meta.index) || 0) + 1;
    attempts.set(meta.index, count);
    if (meta.index < 2) {
      if (meta.index === 1 && count === 2)
        setTimeout(() => state.operation.controller.abort(cancelled), 1000);
      throw new TypeError("SYNTHETIC_FETCH_FAILURE");
    }
    return new Promise((_, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true }));
  });
  await assert.rejects(state.run(exactIncidentInput()), error => error === cancelled);
  assert.deepEqual([...attempts.entries()].sort((a,b) => a[0]-b[0]), [[0,2],[1,2],[2,1],[3,1],[4,1],[5,1],[6,1]]);
  assert.equal(state.proofs.size, 0);
});

clockTest("a recovery admitted before the cutoff is not sent if source preparation consumes its remaining budget",
  { tickMs: 100 }, async () => {
    const attempts = new Map();
    let healthy = false;
    const state = backgroundFixture(async (_url, options) => {
      const { large: meta } = JSON.parse(options.body);
      const count = (attempts.get(meta.index) || 0) + 1;
      attempts.set(meta.index, count);
      assert.equal(meta.phase, "part");
      if (meta.index < 2) throw new TypeError("SYNTHETIC_FETCH_FAILURE");
      await new Promise(resolve => setTimeout(resolve, 10000));
      healthy = true;
      return Response.json({ summary: "Accepted", receipt: "proof-" + meta.index });
    });
    state.sandbox.hasTelemetryConsent = async () => {
      if (healthy) await new Promise(resolve => setTimeout(resolve, 25000));
      return true;
    };
    // The healthy sibling arrives at 10s. At 30s a fresh 75s race no
    // longer fits. The delayed source check must not dispatch it at 35s.
    await assert.rejects(state.run(exactIncidentInput(), Date.now() + 250000),
      error => error.diagnostics?.error_code === "summary_transport_failed");
    assert.deepEqual([...attempts.entries()].sort((a, b) => a[0] - b[0]), [[0,2],[1,2],[2,1],[3,1],[4,1],[5,1],[6,1]]);
    assert.equal(state.proofs.size, 0);
  });

clockTest("a rate limit on an admitted recovery does not start a fourth request", { tickMs: 100 }, async () => {
  const attempts = new Map();
  const state = backgroundFixture(async (_url, options) => {
    const { large: meta } = JSON.parse(options.body);
    const count = (attempts.get(meta.index) || 0) + 1;
    attempts.set(meta.index, count);
    assert.equal(meta.phase, "part");
    if (meta.index < 2 && count < 3) throw new TypeError("SYNTHETIC_FETCH_FAILURE");
    if (meta.index === 1) return Response.json({ code: "rate_limited" }, { status: 429, headers: { "Retry-After": "60" } });
    return Response.json({ summary: "Accepted", receipt: "proof-" + meta.index });
  });
  const result = await state.run(exactIncidentInput());
  assert.equal(result.timing.backend.largeChat.rawParts, 1);
  assert.deepEqual([...attempts.entries()].sort((a, b) => a[0] - b[0]), [[0,3],[1,3],[2,1],[3,1],[4,1],[5,1],[6,1]]);
  assert.equal(state.proofs.size, 0);
});

test("4M worker samples once and reuses the Google choice for all signed parts and the merge", async t => {
  const handler = require("../api/large-summary");
  const env = { ...process.env };
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k];
    Object.assign(process.env, env);
    handler.__test.resetRateLimit();
  });
  Object.assign(process.env, { GEMINI_DECISION_API_KEY: "offline", TELEMETRY_SIGNING_KEY: "s".repeat(40),
    TOKENHARBOR_ENABLED: "false", LARGE_SUMMARY_ENABLED: "true", SUMMARY_ROUTING_V2: "true",
    OPENROUTER_API_KEY: "offline", OPENROUTER_ENABLED: "true" });
  const decisions = [], generations = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const body = JSON.parse(options.body);
    if (url.endsWith("/decisions")) {
      decisions.push(body);
      return Response.json({ answers: { route: { type: "choice", choice: "coding", confidence: 0.98 } } });
    }
    generations.push(body);
    return Response.json({ choices: [{ message: { content: "Keep all accepted decisions and the work in progress. Tests are still pending." },
      finish_reason: "stop" }] });
  });
  const tickets = new Set();
  const state = backgroundFixture(async (url, options) => {
    const query = Object.fromEntries(new URL(url).searchParams);
    if (!query.cc_route) tickets.add(options.headers.Accept);
    const res = { code: 200, setHeader() {}, status(n) { this.code = n; return this; }, json(body) { this.body = body; } };
    await handler({ method: "POST", query, headers: { ...options.headers, origin: "chrome-extension://" + "a".repeat(32) },
      body: options.body }, res);
    return Response.json(res.body, { status: res.code });
  }, () => false);
  state.sandbox.CapSummaryRequestLimits = require("../extension/summary-request-limits");
  state.sandbox.getPreparedSummaryTelemetry = () => null;
  const text = "ChatGPT conversation:\n\nUser: Patch the exporter.\n\nAssistant: ".padEnd(3999960, "a")
    + "\n\nUser: Write a regression test.".padEnd(40, " ");
  const result = await state.run(text);
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].input, "Patch the exporter.\nWrite a regression test.");
  assert.equal(generations.length, 9);
  assert.equal(tickets.size, 1);
  assert.match([...tickets][0], /cap-route=/);
  assert.ok(generations.every(b => b.messages.length === 3 && b.max_tokens === 16000));
  assert.ok(generations.every(b => b.messages[2].content.includes("Review the beginning, middle and end")));
  assert.equal(result.timing.backend.promptVersion, "coding_v2");
  assert.equal(result.timing.backend.classification.confidenceBps, 9800);
});
