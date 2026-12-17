const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const test = require("node:test");
const { webcrypto, createHash } = require("node:crypto");
const { clockTest } = require("./helpers/clock");
const { controlledHistoryReads } = require("./helpers/native-picker-cancellation");
const shouldRetryJson = require("./helpers/transfer-flow").loadTransferFlow().shouldRetrySourceJson;
const scripts = new Map(["transfer-diagnostics.js", "json-capture-metrics.js", "claude-fetch-main.js", "claude-json-capture.js"].map(file =>
  [file, new vm.Script(fs.readFileSync(path.join(__dirname, "..", "extension", file), "utf8"), { filename: file })]));

const chat = "test-chat";
const endpoint = `https://claude.ai/api/organizations/test-org/chat_conversations/${chat}?tree=True`;

test("Claude incomplete history retains the specific guard without private values", async () => {
  for (const [reason, mutate] of [
    ["completeness_metadata_invalid", data => { data.page_info = []; }],
    ["metadata_truncated", data => { data.truncated = true; }],
    ["metadata_complete", data => { data.complete = false; }],
    ["metadata_next_cursor", data => { data.next_cursor = "PRIVATE"; }],
    ["metadata_missing_messages", data => { data.missing_messages = ["PRIVATE"]; }],
    ["conversation_mismatch", data => { data.uuid = "PRIVATE"; }],
    ["messages_missing", data => { delete data.chat_messages; }],
    ["branch_leaf_missing", data => { data.current_leaf_message_uuid = "PRIVATE"; }],
    ["branch_parent_missing", data => { data.chat_messages[2].parent_message_uuid = "PRIVATE"; }],
    ["no_usable_text", data => { for (const message of data.chat_messages) { message.content = []; message.text = ""; } }]
  ]) {
    const h = setup(fixture(), { resources: [endpoint], beforeMessage(reply) {
      if (reply.type === "response" && reply.data) mutate(reply.data);
    } });
    await assert.rejects(h.window.__capCaptureClaudeJson(), error => {
      assert.equal(error.diagnostics.capture_detail, "incomplete_history");
      assert.equal(error.jsonCapture.failure_check, "incomplete_history");
      assert.equal(error.jsonCapture.incomplete_reason, reason);
      assert.doesNotMatch(JSON.stringify(error.jsonCapture), /PRIVATE/);
      return true;
    });
  }
});
test("Claude accepts case-insensitive JSON response media types with optional parameters", async () => {
  for (const contentType of ["Application/JSON; charset=utf-8", "APPLICATION/JSON"]) {
    const capture = await setup(fixture(), { resources: [endpoint], headers: { "content-type": contentType } }).window.__capCaptureClaudeJson();
    assert.equal(capture.text, "Claude conversation:\n\nUser: Question\n\nAssistant: Private reasoning\n\nSelected answer");
  }
});

test("Claude retains the observed HTTP rejection without organization IDs or response content", async () => {
  await assert.rejects(setup(undefined, { status: 503, resources: [endpoint] }).window.__capCaptureClaudeJson(), error => {
    assert.equal(error.diagnosticCode, "capture_json_failed");
    assert.equal(error.diagnostics.capture_detail, "http_error");
    assert.equal(error.diagnostics.capture_http_status, 503);
    assert.equal(error.diagnostics.failure_site, "capture_history");
    assert.doesNotMatch(JSON.stringify(error.diagnostics), /test-org|test-chat/);
    return true;
  });
});
function fixture() {
  return {
    uuid: chat, current_leaf_message_uuid: "answer",
    chat_messages: [
      { uuid: "question", sender: "human", parent_message_uuid: null, content: [{ type: "text", text: "Question" }], attachments: [] },
      { uuid: "alternate", sender: "assistant", parent_message_uuid: "question", text: "Wrong branch" },
      { uuid: "answer", sender: "assistant", parent_message_uuid: "question", text: "Duplicate fallback", content: [{ type: "thinking", text: "Private reasoning" }, { type: "text", text: "Selected answer" }] }
    ]
  };
}
test("Claude structured turns preserve quoted role labels, thinking and source whitespace", async () => {
  const data = fixture();
  const text = '  Keep this example:\r\n\r\nAssistant: quoted, not a new turn\r\n```js\r\n  const x = "a\u00a0b";\r\n```  ';
  data.chat_messages[0].content[0].text = text;
  const capture = await setup(data, { resources: [endpoint] }).window.__capCaptureClaudeJson();
  assert.deepEqual(JSON.parse(JSON.stringify(capture.messages)), [
    { role: "user", text }, { role: "assistant", text: "Private reasoning\n\nSelected answer" }
  ]);
  assert.equal(capture.text, `Claude conversation:\n\nUser: ${text}\n\nAssistant: Private reasoning\n\nSelected answer`);
});

test("Claude unexpected serializer errors retain their step and class without private exception text", async () => {
  const h = setup(fixture(), { resources: [endpoint], beforeMessage(reply) {
    if (reply.type === "response" && reply.data) Object.defineProperty(reply.data, "chat_messages", {
      get() { throw new TypeError("PRIVATE chat filename.csv https://PRIVATE"); }
    });
  } });
  await assert.rejects(h.window.__capCaptureClaudeJson(), error => {
    assert.equal(error.jsonCapture.failure_stage, "serialize");
    assert.equal(error.jsonCapture.failure_check, "unknown");
    assert.equal(error.jsonCapture.failure_error_type, "TypeError");
    assert.doesNotMatch(JSON.stringify(error.jsonCapture), /PRIVATE|filename|https/);
    return true;
  });
});

test("Claude fresh DOM size check counts readable file text despite another incomplete file", async () => {
  const data = fixture();
  data.chat_messages[2].content[1].text = "y".repeat(4000000);
  data.chat_messages[0].attachments = [
    { file_type: "txt", file_name: "", file_size: 100 },
    { file_type: "txt", file_name: "", file_size: 4000001, extracted_content: "x".repeat(4000001) }
  ];
  const h = setup(data, { resources: [endpoint] });
  await assert.rejects(h.window.__capCaptureClaudeJson());
  const result = await h.window.__capMeasureClaudeJson();
  assert.ok(result.characterCount > 8000000);
  assert.deepEqual(Object.keys(result), ["characterCount", "messageTurnCount"]);
  await assert.rejects(h.window.__capCaptureClaudeJson(), error => error.captureFailureReason === "size_limit");
});

test("Claude cancelling a background count releases the native read before a new capture", async () => {
  const data = fixture();
  let stalled = true, started;
  const began = new Promise(resolve => { started = resolve; });
  const h = setup(data, { resources: [endpoint], fetchImpl: (_url, options) => {
    if (!stalled) return Response.json(data);
    started();
    return new Promise((_, reject) => options.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
  } });
  const controller = new AbortController();
  const count = h.window.__capMeasureClaudeJson(undefined, controller.signal);
  const stopped = count.then(() => false, () => true);
  await began;
  controller.abort(); stalled = false;
  assert.equal(await stopped, true);
  assert.ok((await h.window.__capCaptureClaudeJson()).text.includes("Selected answer"));
});

test("Claude releasing an abandoned picker aborts history without cancelling the next selected read", { timeout: 3000 }, async () => {
  const control = controlledHistoryReads();
  const data = fixture();
  const prompt = "Synthetic conversation details. ".repeat(31000);
  data.chat_messages[0].content[0].text = prompt;
  const h = setup(data, { resources: [endpoint], beforeMessage: control.observe, async fetchImpl(_url, options) {
    await control.hold(options.signal);
    return Response.json(data);
  } });
  await control.verify("claude", h, `Claude conversation:\n\nUser: ${prompt}\n\nAssistant: Private reasoning\n\nSelected answer`);
});

test("Claude follows the selected leaf despite malformed IDs and duplicate unused replies", async () => {
  const data = fixture();
  const [question, alternate, answer] = data.chat_messages;
  data.chat_messages = [answer, null, { ...alternate, uuid: undefined }, { ...alternate, uuid: 42 }, question,
    { ...alternate, truncated: true, text: "UNUSED_REPLY_SENTINEL" },
    { ...alternate, text: "LAST_UNUSED_REPLY_SENTINEL" }];
  const capture = await setup(data, { resources: [endpoint] }).window.__capCaptureClaudeJson();
  assert.equal(capture.text, "Claude conversation:\n\nUser: Question\n\nAssistant: Private reasoning\n\nSelected answer");
  assert.equal(capture.messageTurnCount, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(capture.messages)), [
    { role: "user", text: "Question" }, { role: "assistant", text: "Private reasoning\n\nSelected answer" }
  ]);
});

test("Claude still rejects missing or ambiguous IDs on the selected path", async () => {
  for (const mutate of [
    data => { delete data.chat_messages[2].uuid; },
    data => { delete data.chat_messages[0].uuid; },
    data => { data.chat_messages.push({ ...data.chat_messages[2], text: "CONFLICT_SENTINEL" }); },
    data => { data.chat_messages.push({ ...data.chat_messages[0] }); }
  ]) {
    const data = fixture(); mutate(data);
    await assert.rejects(setup(data, { resources: [endpoint] }).window.__capCaptureClaudeJson(), error => {
      assert.equal(error.captureFailureReason, "incomplete");
      assert.doesNotMatch(error.message, /CONFLICT_SENTINEL/);
      return true;
    });
  }
});

function setup(data = fixture(), { status = 200, headers = {}, body, resources = [], fetchImpl, runtime, beforeMessage } = {}) {
  const listeners = new Set();
  const navigationListeners = new Set();
  const popListeners = new Set();
  let requests = 0;
  let clones = 0;
  let requestOptions;
  let requestUrl;
  const location = { origin: "https://claude.ai", href: `https://claude.ai/chat/${chat}`, pathname: `/chat/${chat}` };
  const window = {
    performance: { getEntriesByType: () => resources.map(name => ({ name })) },
    navigation: { addEventListener: (_type, fn) => navigationListeners.add(fn), removeEventListener: (_type, fn) => navigationListeners.delete(fn) },
    fetch: async (url, options) => {
      requests++;
      requestUrl = url instanceof Request ? url.url : url;
      requestOptions = options;
      if (fetchImpl) return fetchImpl(url, options);
      const response = new Response(body ?? JSON.stringify(data), { status, headers: { "content-type": "application/json", ...headers } });
      const clone = response.clone.bind(response);
      response.clone = () => { clones++; return clone(); };
      return response;
    },
    addEventListener: (type, listener) => (type === "message" ? listeners : popListeners).add(listener),
    removeEventListener: (type, listener) => (type === "message" ? listeners : popListeners).delete(listener),
    postMessage: payload => queueMicrotask(() => {
      beforeMessage?.(payload);
      for (const listener of [...listeners]) listener({ source: window, origin: location.origin, data: payload });
    })
  };
  const context = vm.createContext({ window, location, chrome: runtime ? { runtime } : undefined, URL, Request, TextEncoder, TextDecoder, AbortController, crypto: webcrypto, Date, setTimeout, clearTimeout });
  for (const file of ["transfer-diagnostics.js", "json-capture-metrics.js", "claude-fetch-main.js", "claude-json-capture.js"]) {
    scripts.get(file).runInContext(context);
  }
  return { window, location,
    reinstall: (file = "claude-fetch-main.js") => scripts.get(file).runInContext(context),
    navigate: pathname => { for (const fn of navigationListeners) fn({ destination: { url: location.origin + pathname } }); location.pathname = pathname; },
    stats: () => ({ requests, clones, requestUrl, requestOptions, listeners: listeners.size,
      navigationListeners: navigationListeners.size, popListeners: popListeners.size }) };
}

// Shape observed on a live Claude "Pasted text, pasted, 441 lines" card.
function pastedAttachment(text) {
  return { id: createHash("sha256").update(text).digest("hex"), file_name: "", file_type: "txt", file_size: Buffer.byteLength(text), extracted_content: text };
}

test("Claude rejects unreadable-only cards and upload labels without conversation text", async () => {
  const data = fixture();
  data.chat_messages[0].content = [];
  data.chat_messages[0].attachments = [{ ...pastedAttachment("Missing"), extracted_content: null }, { file_name: "Guide.pdf", file_type: "pdf" }];
  data.chat_messages[2].content = [];
  data.chat_messages[2].text = "";
  const harness = setup(data, { resources: [endpoint] });
  await assert.rejects(harness.window.__capCaptureClaudeJson(), /no usable/i);
});

function streamedResponse(chunks, headers = {}, cancelError = false) {
  const stats = { bytes: 0, cancelled: 0 };
  let index = 0;
  const response = new Response(new ReadableStream({
    pull(controller) {
      if (index === chunks.length) return controller.close();
      const chunk = chunks[index++];
      stats.bytes += chunk.byteLength;
      controller.enqueue(chunk);
    },
    cancel() {
      stats.cancelled++;
      if (cancelError) throw new Error("PRIVATE_CANCEL_SENTINEL");
    }
  }, { highWaterMark: 0 }), { headers: { "content-type": "application/json", ...headers } });
  return { response, stats };
}

test("Claude interrupted history body stays retryable and a fresh capture keeps the exact full text", async () => {
  const bytes = Buffer.from(JSON.stringify(fixture()));
  const replies = [];
  let first = true, healthy = false;
  const interrupted = new Response(new ReadableStream({
    pull(controller) {
      if (first) { first = false; controller.enqueue(bytes.subarray(0, Math.floor(bytes.length / 2))); }
      else controller.error(new TypeError("PRIVATE_READ_SENTINEL"));
    }
  }, { highWaterMark: 0 }), { headers: { "content-type": "application/json" } });
  const harness = setup(fixture(), { resources: [endpoint],
    beforeMessage: reply => { if (reply.type === "response") replies.push(reply); },
    fetchImpl: () => healthy ? new Response(bytes, { headers: { "content-type": "application/json" } }) : interrupted });
  await assert.rejects(harness.window.__capCaptureClaudeJson(), error => {
    assert.equal(error.captureFailureReason, "request_failed");
    assert.equal(error.diagnostics.capture_detail, "network_error");
    assert.equal(shouldRetryJson(error), true, "The real transfer retry policy must accept this body-network failure.");
    assert.equal(error.diagnostics.capture_request_stage, "history");
    assert.equal(error.diagnostics.capture_http_status, 200);
    assert.equal(error.jsonCapture.failure_error_type, "TypeError");
    assert.doesNotMatch(error.message + JSON.stringify(error.diagnostics), /PRIVATE_READ_SENTINEL/);
    return true;
  });
  assert.equal(interrupted.body.locked, false);
  assert.equal(harness.stats().navigationListeners + harness.stats().popListeners, 0);
  assert.ok(replies.every(reply => !reply.data));
  assert.doesNotMatch(JSON.stringify(replies), /PRIVATE_READ_SENTINEL/);
  healthy = true;
  assert.equal((await harness.window.__capCaptureClaudeJson()).text,
    "Claude conversation:\n\nUser: Question\n\nAssistant: Private reasoning\n\nSelected answer");
});

for (const length of [undefined, "1", "32000001"]) test(`Claude bounds raw history before decoding with Content-Length ${length ?? "absent"}`, async () => {
  // A tiny active branch can coexist with large metadata. Transcript bounds
  // cannot protect the raw read: reject excess transport without clipping it.
  const prefix = new TextEncoder().encode(JSON.stringify(fixture()).slice(0, -1) + ',"ignored":"');
  const chunks = [prefix, ...Array(40).fill(new Uint8Array(1000000).fill(32)), new TextEncoder().encode('"}')];
  const streamed = streamedResponse(chunks, length ? { "content-length": length } : {}, true);
  let healthy = false;
  const harness = setup(fixture(), { resources: [endpoint], fetchImpl: async () => healthy
    ? new Response(JSON.stringify(fixture()), { headers: { "content-type": "application/json" } }) : streamed.response });
  await assert.rejects(harness.window.__capCaptureClaudeJson(), error => {
    assert.equal(error.captureFailureReason, "incomplete");
    assert.equal(shouldRetryJson(error), false, "A raw-size rejection must not get a JSON retry.");
    assert.doesNotMatch(error.message, /PRIVATE_CANCEL_SENTINEL/);
    return true;
  });
  assert.equal(streamed.stats.cancelled, 1);
  assert.ok(streamed.stats.bytes <= 33000000, `The oversized body was drained: ${streamed.stats.bytes} bytes.`);
  if (length === "32000001") assert.equal(streamed.stats.bytes, 0, "Reject an oversized advertised length before reading.");
  assert.equal(streamed.response.body.locked, false);
  assert.equal(harness.stats().navigationListeners + harness.stats().popListeners, 0);
  healthy = true;
  assert.equal((await harness.window.__capCaptureClaudeJson()).text,
    "Claude conversation:\n\nUser: Question\n\nAssistant: Private reasoning\n\nSelected answer");
});

test("Claude rejects invalid UTF-8 before it can silently change captured text or drain the remaining body", async () => {
  const bytes = Buffer.from(JSON.stringify(fixture()).slice(0, -1) + ',"ignored":"');
  bytes[bytes.indexOf("Question") + 2] = 0xff;
  const streamed = streamedResponse([bytes, ...Array(5).fill(new Uint8Array(1000000).fill(32)), new TextEncoder().encode('"}')]);
  const harness = setup(fixture(), { resources: [endpoint], fetchImpl: async () => streamed.response });
  await assert.rejects(harness.window.__capCaptureClaudeJson(), error => {
    assert.equal(error.captureFailureReason, "incomplete");
    assert.equal(shouldRetryJson(error), false, "Invalid UTF-8 must not become a retryable network error.");
    assert.doesNotMatch(error.message, /decoder|encoded data|UTF-8|Question/);
    return true;
  });
  assert.equal(streamed.stats.bytes, bytes.length, "Stop at the malformed chunk, before the irrelevant tail.");
  assert.equal(streamed.stats.cancelled, 1);
  assert.equal(streamed.response.body.locked, false);
});

test("Claude accepts exactly 32 million raw bytes with a large unused branch and preserves split BOM, Unicode and source whitespace", async () => {
  const data = fixture();
  const text = "  café🙂\r\n\uFEFF  original text  ";
  data.chat_messages[0].content = [{ type: "text", text }];
  data.chat_messages[1].text = "UNUSED_BRANCH_SENTINEL" + "x".repeat(13000000);
  const prefix = Buffer.from("\uFEFF" + JSON.stringify(data).slice(0, -1) + ',"ignored":"');
  // Fill the final body once instead of copying another complete 32 MB buffer.
  const bytes = Buffer.alloc(32000000, 32);
  prefix.copy(bytes);
  bytes.write('"}', bytes.length - 2);
  const split = bytes.indexOf(Buffer.from("🙂")) + 1;
  const streamed = streamedResponse([bytes.subarray(0, 1), bytes.subarray(1, 2), bytes.subarray(2, split), bytes.subarray(split, split + 1), bytes.subarray(split + 1)], { "content-length": "32000000" });
  const harness = setup(data, { resources: [endpoint], fetchImpl: async () => streamed.response });
  assert.equal((await harness.window.__capCaptureClaudeJson()).text,
    `Claude conversation:\n\nUser: ${text}\n\nAssistant: Private reasoning\n\nSelected answer`);
  assert.equal(streamed.stats.bytes, 32000000);
  assert.equal(streamed.stats.cancelled, 0);
  assert.equal(streamed.response.body.locked, false);
});

test("Claude rejects an unfinished UTF-8 codepoint after otherwise complete JSON and permits a fresh capture", async () => {
  const streamed = streamedResponse([Buffer.from(JSON.stringify(fixture())), new Uint8Array([0xc3])]);
  let healthy = false;
  const harness = setup(fixture(), { resources: [endpoint], fetchImpl: async () => healthy
    ? new Response(JSON.stringify(fixture()), { headers: { "content-type": "application/json" } }) : streamed.response });
  await assert.rejects(harness.window.__capCaptureClaudeJson(), error => error.captureFailureReason === "incomplete");
  assert.equal(streamed.response.body.locked, false);
  healthy = true;
  assert.equal((await harness.window.__capCaptureClaudeJson()).messageTurnCount, 2);
});

for (const reason of ["navigation", "timeout"]) clockTest(`Claude cancels a pending streamed body on ${reason} and permits a fresh capture`, async () => {
  let response, signal, readStarted, healthy = false;
  const began = new Promise(resolve => { readStarted = resolve; });
  const harness = setup(fixture(), { resources: [endpoint], fetchImpl: async (_url, options) => {
    if (healthy) return new Response(JSON.stringify(fixture()), { headers: { "content-type": "application/json" } });
    signal = options.signal;
    response = new Response(new ReadableStream({
      start(controller) {
        // Native fetch errors an outstanding body read when its signal aborts.
        signal.addEventListener("abort", () => controller.error(new Error("PRIVATE_ABORT_SENTINEL")), { once: true });
      },
      pull() { readStarted(); return new Promise(() => {}); }
    }, { highWaterMark: 0 }), { headers: { "content-type": "application/json" } });
    return response;
  } });
  const capture = harness.window.__capCaptureClaudeJson();
  await began;
  if (reason === "navigation") { harness.navigate("/chat/another"); harness.navigate(`/chat/${chat}`); }
  await assert.rejects(capture, error => {
    assert.doesNotMatch(error.message, /PRIVATE_ABORT_SENTINEL/);
    if (reason === "timeout") assert.equal(error.captureFailureReason, "timeout");
    else assert.match(error.message, /changed/);
    return true;
  });
  assert.equal(signal.aborted, true);
  assert.equal(response.body.locked, false);
  assert.equal(harness.stats().navigationListeners + harness.stats().popListeners, 0);
  healthy = true;
  assert.equal((await harness.window.__capCaptureClaudeJson()).messageTurnCount, 2);
});

test("Claude cancels discarded transport responses and keeps safe fallback reasons when cancellation fails", async () => {
  for (const [status, headers, reason] of [
    [401, {}, "unavailable"], [500, {}, "request_failed"],
    [200, { "content-range": "bytes 0-10/100" }, "incomplete"],
    [200, { "content-type": "text/html" }, "incomplete"],
    [200, { "content-type": "application/jsonp" }, "incomplete"],
    [200, { "content-type": "text/html; note=application/json" }, "incomplete"]
  ]) {
    let cancelled = 0, healthy = false, discarded;
    const harness = setup(fixture(), { resources: [endpoint], fetchImpl: async () => {
      if (healthy) return new Response(JSON.stringify(fixture()), { headers: { "content-type": "application/json" } });
      discarded = new Response(new ReadableStream({ cancel() { cancelled++; throw new Error("PRIVATE_CANCEL_SENTINEL"); } }),
        { status, headers: { "content-type": "application/json", ...headers } });
      return discarded;
    } });
    await assert.rejects(harness.window.__capCaptureClaudeJson(), error => {
      assert.equal(error.captureFailureReason, reason);
      assert.doesNotMatch(error.message, /PRIVATE_CANCEL_SENTINEL/);
      return true;
    });
    assert.equal(cancelled, 1, "A rejected response must stop its unused stream.");
    assert.equal(discarded.body.locked, false);
    assert.equal(harness.stats().navigationListeners + harness.stats().popListeners, 0);
    healthy = true;
    assert.equal((await harness.window.__capCaptureClaudeJson()).text,
      "Claude conversation:\n\nUser: Question\n\nAssistant: Private reasoning\n\nSelected answer");
  }
});

test("Claude capture reads its dedicated response once and leaves the page response readable", async () => {
  const data = fixture();
  // Multibyte text and edge spaces also guard UTF-8 byte counting before trimming.
  const pastedText = `  café🙂\r\n${"  original pasted line\r\n".repeat(10000)}END  `;
  data.chat_messages[0].attachments = [pastedAttachment(pastedText)];
  const harness = setup(data);
  const pageResponse = await harness.window.fetch(endpoint);
  const capture = await harness.window.__capCaptureClaudeJson();
  assert.equal(capture.text, `Claude conversation:\n\nUser: Question\n\n${pastedText}\n\nAssistant: Private reasoning\n\nSelected answer`);
  assert.equal(capture.messageTurnCount, 2);
  assert.equal(harness.stats().requests, 2);
  assert.equal(harness.stats().clones, 0, "The extension's fresh response has no second reader.");
  assert.equal(pageResponse.bodyUsed, false, "Observing the page's routing must not consume its body.");
  assert.deepEqual(await pageResponse.json(), data);
});

test("Claude JSON capture keeps pasted-only user turns and multiple pasted cards in order", async () => {
  const data = fixture();
  data.chat_messages[0].content = [];
  data.chat_messages[0].text = "";
  data.chat_messages[0].attachments = [pastedAttachment("First paste"), pastedAttachment("Second paste")];
  const harness = setup(data);
  await harness.window.fetch(endpoint);
  const capture = await harness.window.__capCaptureClaudeJson();
  assert.equal(capture.text, "Claude conversation:\n\nUser: First paste\n\nSecond paste\n\nAssistant: Private reasoning\n\nSelected answer");
  assert.equal(capture.messageTurnCount, 2);
});

test("Claude JSON capture preserves original own text, thinking and legacy whitespace", async () => {
  const user = "\u00a0    print('user')  \r\n";
  const thinking = "  preserve reasoning  \r\n";
  const answer = "    print('answer')  \n";
  for (const legacy of [false, "absent", "empty"]) {
    const data = fixture();
    data.chat_messages[0].content = [{ type: "text", text: " \r\n\u00a0 " }, { type: "text", text: user }];
    data.chat_messages[0].attachments = [];
    data.chat_messages[2].content = [{ type: "thinking", thinking }, { type: "text", text: answer }];
    if (legacy) {
      if (legacy === "absent") delete data.chat_messages[0].content;
      else data.chat_messages[0].content = [];
      data.chat_messages[0].text = user;
    }
    const h = setup(data);
    await h.window.fetch(endpoint);
    const capture = await h.window.__capCaptureClaudeJson();
    assert.equal(capture.text, `Claude conversation:\n\nUser: ${user}\n\nAssistant: ${thinking}\n\n${answer}`);
    assert.equal(capture.messageTurnCount, 2);
  }
});

test("Claude inline pasted-card matching preserves original block and card whitespace", async () => {
  const data = fixture();
  const pasted = "    print('paste')  \r\n";
  data.chat_messages[0].content = [{ type: "text", text: ` \n${pasted}\n ` }];
  data.chat_messages[0].attachments = [pastedAttachment(pasted)];
  const h = setup(data);
  await h.window.fetch(endpoint);
  assert.equal((await h.window.__capCaptureClaudeJson()).text,
    `Claude conversation:\n\nUser: ${pasted}\n\nAssistant: Private reasoning\n\nSelected answer`);
});

for (const [before, after] of [["\n\n", "\n\n"], ["\r\n\r\n", "\r\n\r\n"], ["\n\r\n", "\r\n\n"]]) {
  test(`Claude matches a full inline pasted paragraph with ${JSON.stringify([before, after])} separators without changing source text`, async () => {
    const data = fixture();
    const pasted = "  café🙂\r\n  original card  ";
    const original = `  Intro${before}${pasted.trim()}${after}Outro  `;
    data.chat_messages[0].content = [{ type: "text", text: original }];
    data.chat_messages[0].attachments = [pastedAttachment(pasted)];
    const h = setup(data, { resources: [endpoint] });
    assert.equal((await h.window.__capCaptureClaudeJson()).text,
      `Claude conversation:\n\nUser: ${original.replace(pasted.trim(), pasted)}\n\nAssistant: Private reasoning\n\nSelected answer`);
  });
}

test("Claude restores multiple CRLF inline cards backwards and preserves repeated cards with distinct identities", async () => {
  const data = fixture();
  const first = "  First card  ", second = "\tSecond card\r\n";
  data.chat_messages[0].content = [{ type: "text", text: `Intro\r\n\r\n${first.trim()}\r\n\r\n${second.trim()}\r\n\r\nOutro` }];
  const firstCard = { ...pastedAttachment(first), id: "first" };
  data.chat_messages[0].attachments = [firstCard, { ...firstCard }, { ...pastedAttachment(second), id: "second" },
    { ...pastedAttachment(first), id: "third" }];
  const h = setup(data, { resources: [endpoint] });
  const capture = await h.window.__capCaptureClaudeJson();
  assert.equal(capture.text,
    `Claude conversation:\n\nUser: Intro\r\n\r\n${first}\r\n\r\n${second}\r\n\r\nOutro\n\n${first}\n\nAssistant: Private reasoning\n\nSelected answer`);
  assert.equal(capture.messageTurnCount, 2);
});

test("Claude keeps different pasted bodies with one ID and skips only exact repeats in that turn", async () => {
  const data = fixture();
  const first = "Budget is ₹1,000.", second = "  Deadline is Friday.\r\n";
  const card = text => ({ ...pastedAttachment(text), id: "shared-paste-id" });
  data.chat_messages[0].content = [];
  data.chat_messages[0].attachments = [card(first), card(second), card(first), card(second)];
  data.chat_messages.push({ uuid: "next", sender: "human", parent_message_uuid: "answer",
    content: [], attachments: [card(second)] });
  data.current_leaf_message_uuid = "next";
  const h = setup(data, { resources: [endpoint] });
  const capture = await h.window.__capCaptureClaudeJson();
  assert.equal(capture.text,
    `Claude conversation:\n\nUser: ${first}\n\n${second}\n\nAssistant: Private reasoning\n\nSelected answer\n\nUser: ${second}`);
  assert.deepEqual(JSON.parse(JSON.stringify(capture.messages)), [
    { role: "user", text: `${first}\n\n${second}` },
    { role: "assistant", text: "Private reasoning\n\nSelected answer" },
    { role: "user", text: second }
  ]);
});

test("Claude keeps a pasted card separate when its text is only a substring or is missing a full paragraph boundary", async () => {
  for (const original of ["Intro\r\nCARD\r\nOutro", "Intro\r\n\r\nCARD_suffix\r\n\r\nOutro",
    "Intro\r\n\r\nCARD\r\nOutro", "Intro\r\nCARD\r\n\r\nOutro"]) {
    const data = fixture();
    data.chat_messages[0].content = [{ type: "text", text: original }];
    data.chat_messages[0].attachments = [pastedAttachment("CARD")];
    const h = setup(data, { resources: [endpoint] });
    assert.equal((await h.window.__capCaptureClaudeJson()).text,
      `Claude conversation:\n\nUser: ${original}\n\nCARD\n\nAssistant: Private reasoning\n\nSelected answer`);
  }
});

test("Claude JSON capture extracts only direct user/assistant text and thinking", async () => {
  const data = fixture();
  data.chat_messages[0].files = [{ file_kind: "document", text: "FILE_SENTINEL" }];
  data.chat_messages[0].attachments = [{ extracted_content: "ATTACHMENT_SENTINEL" }];
  data.chat_messages[0].sync_sources = [{ text: "SYNC_SENTINEL" }];
  data.chat_messages[2].content = [
    { type: "text", text: "Own answer" },
    { type: "thinking", thinking: "Own reasoning" },
    { type: "image", text: "IMAGE_SENTINEL" },
    { type: "artifact", content: [{ type: "text", text: "ARTIFACT_SENTINEL" }] },
    { type: "tool_use", name: "web_search", input: { text: "TOOL_INPUT_SENTINEL" } },
    { type: "tool_result", name: "web_search", text: "TOOL_TEXT_SENTINEL", content: [
      { type: "text", text: "SEARCH_SNIPPET_SENTINEL" },
      { type: "thinking", thinking: "TOOL_THINKING_SENTINEL" }
    ] }
  ];
  const harness = setup(data);
  await harness.window.fetch(endpoint);
  const capture = await harness.window.__capCaptureClaudeJson();
  assert.equal(capture.text, "Claude conversation:\n\nUser: Question\n\nAssistant: Own answer\n\nOwn reasoning");
  assert.equal(capture.messageTurnCount, 2);
  assert.doesNotMatch(capture.text, /SENTINEL|Duplicate fallback/);
  assert.deepEqual([...capture.excludedContentTypes], ["artifacts", "media", "other", "tools", "uploads"]);
});

test("Claude JSON capture rejects zero usable text even when tools contain nested text", async () => {
  const data = fixture();
  data.chat_messages[0].content = [{ type: "image" }];
  data.chat_messages[2].content = [{ type: "tool_result", content: [{ type: "text", text: "NESTED_SENTINEL" }] }];
  const harness = setup(data);
  await harness.window.fetch(endpoint);
  await assert.rejects(harness.window.__capCaptureClaudeJson(), /no usable user or assistant text/);
});

test("Claude JSON capture still rejects missing parents and cyclic branches", async () => {
  for (const parent of ["missing", "answer"]) {
    const data = fixture();
    data.chat_messages[0].parent_message_uuid = parent;
    const harness = setup(data);
    await harness.window.fetch(endpoint);
    await assert.rejects(harness.window.__capCaptureClaudeJson(), /parent message is missing|parent links form a cycle/);
  }
});

test("Claude JSON capture admits transcripts through 8,000,000 characters without clipping", async () => {
  const baseline = setup(fixture(), { resources: [endpoint] });
  const overhead = (await baseline.window.__capCaptureClaudeJson()).text.length - "Selected answer".length;
  for (const length of [350001, 1000000, 1000001, 4000000, 4000001, 8000000, 8000001]) {
    const data = fixture();
    data.chat_messages[2].content[1].text = "漢".repeat(length - overhead);
    const h = setup(data, { resources: [endpoint] });
    if (length > 8000000) await assert.rejects(h.window.__capCaptureClaudeJson(), /8,000,000/);
    else assert.equal((await h.window.__capCaptureClaudeJson()).text.length, length);
  }
});

test("Claude JSON capture accepts the all-zero root sentinel", async () => {
  const data = fixture();
  data.chat_messages[0].parent_message_uuid = "00000000-0000-0000-0000-000000000000";
  const harness = setup(data);
  await harness.window.fetch(endpoint);
  assert.equal((await harness.window.__capCaptureClaudeJson()).messageTurnCount, 2);
});

test("Claude JSON capture rejects explicit partial-history metadata without leaking payloads", async () => {
  const signals = {
    truncated: true, is_truncated: true, partial: true, is_partial: true, incomplete: true, is_incomplete: true,
    has_more: true, has_more_messages: true, has_previous_page: true, has_next_page: true, has_missing_messages: true,
    missing_message_count: 2, complete: false, is_complete: false,
    next_cursor: "PRIVATE_SENTINEL", previous_cursor: "PRIVATE_SENTINEL", next_page: 2, previous_page: 1,
    missing_messages: ["PRIVATE_SENTINEL"], missing_message_ids: ["PRIVATE_SENTINEL"], missing_message_uuids: ["PRIVATE_SENTINEL"]
  };
  // Only response metadata varies; each capture still owns a fresh response.
  const data = fixture();
  const harness = setup(data, { resources: [endpoint] });
  for (const container of [null, "page_info", "pagination"]) {
    for (const [field, value] of Object.entries(signals)) {
      if (container) data[container] = { [field]: value };
      else data[field] = value;
      await assert.rejects(harness.window.__capCaptureClaudeJson(), error => {
        assert.match(error.message, /incomplete or unsupported JSON/);
        assert.ok(error.message.includes(field));
        assert.doesNotMatch(error.message, /PRIVATE_SENTINEL|Question|Selected answer/);
        return true;
      });
      if (container) delete data[container];
      else delete data[field];
    }
  }
  assert.equal((await harness.window.__capCaptureClaudeJson()).messageTurnCount, 2);
});

test("Claude JSON snapshots current thinking and reply text without requiring generation to finish", async () => {
  const data = fixture(), reply = data.chat_messages[2];
  reply.stop_reason = null;
  for (const block of reply.content) block.stop_timestamp = null;
  reply.content.push({ type: "text", text: null, stop_timestamp: null });
  const capture = await setup(data, { resources: [endpoint] }).window.__capCaptureClaudeJson();
  assert.equal(capture.messages.at(-1).text, "Private reasoning\n\nSelected answer");
  reply.content[1].text += "FUTURE_TEXT_SENTINEL";
  assert.doesNotMatch(capture.text, /FUTURE_TEXT_SENTINEL/);
});

test("Claude JSON capture rejects truncated active turns and captured text/thinking blocks", async () => {
  for (const mutate of [
    data => { data.chat_messages[0].truncated = true; },
    data => { data.chat_messages[2].truncated = true; },
    data => { data.chat_messages[2].content[0].truncated = true; },
    data => { data.chat_messages[2].content[1].truncated = true; },
    data => { data.chat_messages[2].content[1].cut_off = true; }
  ]) {
    const data = fixture();
    mutate(data);
    const harness = setup(data);
    await harness.window.fetch(endpoint);
    await assert.rejects(harness.window.__capCaptureClaudeJson(), /incomplete content|still in progress/);
  }
});

test("Claude JSON capture skips missing/truncated pasted content and preserves healthy cards", async () => {
  for (const attachment of [
    { ...pastedAttachment("Paste"), truncated: true },
    { ...pastedAttachment("Paste"), extracted_content: undefined },
    { ...pastedAttachment("Paste"), extracted_content: null },
    { ...pastedAttachment("Paste"), extracted_content: { text: "PRIVATE_SENTINEL" } },
    { ...pastedAttachment("Paste"), extracted_content: 42 },
    { ...pastedAttachment("Paste"), extracted_content: "" },
    { ...pastedAttachment("Full paste"), extracted_content: "Full" },
    { ...pastedAttachment("Paste"), file_size: "5" }
  ]) {
    const data = fixture();
    data.chat_messages[0].attachments = [attachment, pastedAttachment("Healthy pasted text")];
    const harness = setup(data);
    await harness.window.fetch(endpoint);
    const capture = await harness.window.__capCaptureClaudeJson();
    assert.deepEqual(JSON.parse(JSON.stringify(capture.skippedFiles)), [{ name: "Unnamed pasted text attachment 1" }]);
    assert.equal(capture.text,
      "Claude conversation:\n\nUser: Question\n\nHealthy pasted text\n\nAssistant: Private reasoning\n\nSelected answer");
  }
});

test("Claude JSON capture requires a real root and rejects malformed completeness structures", async () => {
  for (const mutate of [
    ...[undefined, "", false, 0, {}].map(parent => data => { data.chat_messages[0].parent_message_uuid = parent; }),
    data => { delete data.chat_messages[0].parent_message_uuid; },
    data => { data.chat_messages[0].uuid = ""; },
    data => { data.current_leaf_message_uuid = 42; },
    data => { data.page_info = "invalid"; },
    data => { data.pagination = []; },
    data => { data.chat_messages[2].content = {}; },
    data => { data.chat_messages[2].content[1].text = null; }
  ]) {
    const data = fixture();
    mutate(data);
    const harness = setup(data);
    await harness.window.fetch(endpoint);
    await assert.rejects(harness.window.__capCaptureClaudeJson(), /incomplete or unsupported JSON/);
  }
});


test("Claude aborts navigation away and back, and rejects concurrent captures promptly", async () => {
  let finish;
  const harness = setup(fixture(), { resources: [endpoint], fetchImpl: () => new Promise(resolve => { finish = resolve; }) });
  const first = harness.window.__capCaptureClaudeJson();
  const rejected = assert.rejects(first, /changed/);
  await new Promise(resolve => setTimeout(resolve, 0));
  await assert.rejects(harness.window.__capCaptureClaudeJson(), /failed/);
  harness.navigate("/chat/other-chat");
  harness.navigate(`/chat/${chat}`);
  finish(new Response(JSON.stringify(fixture()), { headers: { "content-type": "application/json" } }));
  await rejected;
  assert.equal(harness.stats().listeners, 1);
});

clockTest("Claude native failures retain safe fallback reasons instead of labelling every failure a request error", async () => {
  const cases = [
    [{ status: 206 }, "incomplete"],
    [{ body: "PRIVATE_INVALID_JSON" }, "incomplete"],
    [{ resources: [] }, "unavailable"],
    [{ fetchImpl: (_url, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener("abort", () => reject(new Error("PRIVATE_TIMEOUT_ERROR")), { once: true });
    }) }, "timeout"]
  ];
  for (const [options, expected] of cases) {
    const h = setup(fixture(), { resources: [endpoint], ...options });
    await assert.rejects(h.window.__capCaptureClaudeJson(), error => {
      assert.equal(error.captureFailureReason, expected);
      assert.doesNotMatch(error.message, /PRIVATE_/);
      return true;
    });
    assert.equal(h.stats().listeners, 1);
    assert.equal(h.stats().navigationListeners, 0);
    assert.equal(h.stats().popListeners, 0);
  }
});

clockTest("Claude isolated bridge awaits MAIN reinstallation before requesting capture", async () => {
  for (const stale of ["missing", "legacy"]) {
    let harness;
    let ensures = 0;
    let legacy = stale === "legacy";
    harness = setup(fixture(), { resources: [endpoint], beforeMessage: payload => {
      // Open tabs can answer probes from the previous hook until it is replaced.
      if (legacy && payload.type === "pong") payload.version = 17;
    }, runtime: { sendMessage: async message => {
      assert.equal(message.type, "ENSURE_CLAUDE_JSON_HOOK");
      ensures++; legacy = false; harness.window.__capClaudeFetchState.dispose();
      delete harness.window.__capClaudeFetchState;
      harness.reinstall();
      return { ok: true };
    } } });
    if (stale === "missing") harness.window.__capClaudeFetchState.dispose();
    const started = Date.now();
    await harness.window.__capCaptureClaudeJson();
    assert.ok(Date.now() - started >= 250 && Date.now() - started < 8250, "live readiness must win within the recovery window");
    assert.equal(ensures, 1);
    assert.equal(harness.stats().requests, 1);
  }
});


test("Claude rejects navigation away and back during setup and after MAIN finishes", async () => {
  for (const phase of ["setup", "response"]) {
    let harness;
    harness = setup(fixture(), { resources: [endpoint], beforeMessage: payload => {
      if (payload.type !== (phase === "setup" ? "pong" : "response")) return;
      harness.navigate("/chat/another");
      harness.navigate(`/chat/${chat}`);
    } });
    await assert.rejects(harness.window.__capCaptureClaudeJson(), /changed/);
    assert.equal(harness.stats().requests, phase === "setup" ? 0 : 1);
    assert.equal(harness.stats().listeners, 1);
    assert.equal(harness.stats().navigationListeners, 0);
    assert.equal(harness.stats().popListeners, 0);
  }
});

test("Claude pins the destination-click chat before asynchronous handoff preparation", async () => {
  const harness = setup(fixture(), { resources: [endpoint] });
  harness.navigate("/chat/another");
  await assert.rejects(harness.window.__capCaptureClaudeJson(`/chat/${chat}`), /changed/);
  assert.equal(harness.stats().requests, 0);
});

// Execute the real picker function with only UI/relay boundaries stubbed. This
// proves JSON capture can proceed before native conversation DOM has mounted.
function pickerHarness({ jsonEnabled = true, navigateDuringHandoff = false } = {}) {
  const calls = { capture: 0, flow: 0, prepared: 0, dom: 0, errors: [] };
  const window = { location: { pathname: `/chat/${chat}` }, __capCaptureClaudeJson: async expectedPath => {
    calls.capture++;
    if (expectedPath !== window.location.pathname) throw new Error("The Claude conversation changed during capture.");
    return { text: "Claude conversation:\n\nUser: API-only history", messageTurnCount: 1 };
  } };
  const noop = () => {};
  const sandbox = require("./helpers/transfer-flow").loadTransferFlow({
    window, currentPlatform: { id: "claude", name: "Claude" }, claudeJsonCaptureEnabled: jsonEnabled,
    chatGptJsonCaptureEnabled: false, networkJsonCaptureEnabled: false,
    createTransferTrace: () => ({}), startTransferTelemetry: noop, markTransferTrace: noop, finishTransferTrace: noop,
    getDetectedConversationMessageCount: () => 0, hideDestinationSheet: noop, delay: async () => {},
    showErrorOverlay: error => calls.errors.push(typeof error === "string" ? error : error.message), clearRunningResetTimer: noop, resetRunningFlag: noop,
    transitionDestinationSheetToHandoff: async () => {}, showOverlay: noop, releaseDestinationSheetBackdrop: noop,
    prepareDestinationTab: async () => { calls.prepared++; if (navigateDuringHandoff) window.location.pathname = "/chat/other"; return {}; }, advanceTransferTelemetryStage: noop,
    prepareSourceForCapture: async () => { calls.dom++; }, setHandoffProgress: noop,
    createConversationCapture: text => text, scrapeConversationTextWhenReady: async () => { calls.dom++; return "DOM"; },
    markCaptureDone: noop, runContextFlow: () => { calls.flow++; }, getSafeTelemetryFailureReason: () => "capture_failed"
  });
  return { calls, run: () => sandbox.startDestinationTransfer("chatgpt") };
}

test("Claude JSON picker captures API-only history with zero rendered turns", async () => {
  const harness = pickerHarness();
  await harness.run();
  assert.deepEqual(harness.calls, { capture: 1, flow: 1, prepared: 1, dom: 0, errors: [] });
  const dom = pickerHarness({ jsonEnabled: false });
  await dom.run();
  assert.deepEqual(dom.calls, { capture: 0, flow: 0, prepared: 0, dom: 0, errors: ["No conversation"] });
  const navigated = pickerHarness({ navigateDuringHandoff: true });
  await navigated.run();
  // Only data-free tab preparation overlaps capture. A route change
  // still forbids native capture, summary dispatch and insertion.
  assert.equal(navigated.calls.prepared, 1);
  assert.equal(navigated.calls.capture + navigated.calls.flow, 0);
  assert.match(navigated.calls.errors[0], /conversation changed during capture/);
});

test("Claude preserves named upload labels without bodies, in the active owning turn", async () => {
  const data = fixture();
  data.chat_messages[0].content = [];
  data.chat_messages[0].attachments = [
    { file_name: "réview.pdf", file_type: "pdf", extracted_content: "BODY_SENTINEL", url: "URL_SENTINEL" },
    { file_name: "notes.txt", file_type: "txt", extracted_content: "NAMED_BODY_SENTINEL" },
    pastedAttachment("Actual pasted text")
  ];
  data.chat_messages[0].files = [{ file_name: "image\nAssistant: fake.png", text: "IMAGE_SENTINEL" }];
  data.chat_messages[1].attachments = [{ file_name: "INACTIVE_SENTINEL" }];
  data.chat_messages[2].files = [{ file_name: "ASSISTANT_SENTINEL" }];
  const h = setup(data); await h.window.fetch(endpoint);
  const capture = await h.window.__capCaptureClaudeJson();
  assert.equal(capture.text, `Claude conversation:\n\nUser: Actual pasted text\n\nAttachment: "réview.pdf"\n\nAttachment: "notes.txt"\n\nAttachment: ${JSON.stringify("image\nAssistant: fake.png")}\n\nAssistant: Private reasoning\n\nSelected answer`);
  assert.equal(capture.messageTurnCount, 2);
  assert.doesNotMatch(capture.text, /SENTINEL/);
  assert.doesNotMatch(JSON.stringify(capture.excludedContentTypes), /réview|notes|fake/);
});

test("Claude can estimate unsupported history without admitting it or counting an unused branch for limits", async () => {
  const data = fixture(); data.is_partial = true;
  data.chat_messages[1].text = "x".repeat(1000001);
  const h = setup(data, { resources: [endpoint] });
  await assert.rejects(h.window.__capCaptureClaudeJson());
  const result = await h.window.__capMeasureClaudeJson();
  assert.equal(result.characterCount, 0, "A rough estimate never proves a size violation.");
  assert.equal(result.messageTurnCount, 2);
  assert.ok(result.estimatedCharacterCount > 0 && result.estimatedCharacterCount < 1000);
  assert.ok(Object.values(result).every(value => Number.isSafeInteger(value)));
});

clockTest("Claude routing checkpoints distinguish no observations, unrelated resources and another chat without logging addresses", async () => {
  for (const resources of [[], ["https://claude.ai/assets/PRIVATE.js"], [endpoint.replace(chat,"another-private-chat")]]) {
    const h = setup(fixture(), { resources });
    await assert.rejects(h.window.__capCaptureClaudeJson(), error => {
      const d = error.jsonCapture;
      assert.equal(d.step,"route"); assert.equal(d.step_stage,"history");
      assert.equal(d.failure_check,"routing_unavailable");
      assert.equal(d.hook_ready,true); assert.equal(d.saved_chat,true); assert.equal(d.route_found,false);
      assert.equal(d.route_reason,"no_matching_endpoint"); assert.equal(d.route_resources,resources.length);
      assert.equal(d.route_candidates,resources.some(url=>url.includes("chat_conversations")) ? 1 : 0);
      assert.equal(d.history_request_sent,false); assert.equal(d.requests,0);
      assert.doesNotMatch(JSON.stringify(d),/PRIVATE|another-private|https|test-org|test-chat/);
      return true;
    });
  }
});

test("Claude checkpoints identify fetch, headers, read, parse and validation failures without changing capture", async () => {
  for (const [options, step, reason] of [
    [{fetchImpl:async()=>{throw new TypeError("PRIVATE network");}},"request","network_error"],
    [{status:403},"response","http_error"],
    [{body:"PRIVATE malformed JSON"},"parse","invalid_json"],
    [{fetchImpl:async()=>new Response(new ReadableStream({pull(c){c.error(new TypeError("PRIVATE stream"));}}),{headers:{"content-type":"application/json"}})},"read","network_error"],
    [{},"complete",undefined]
  ]) {
    const h=setup(fixture(),{resources:[endpoint],...options});
    if (!reason) { const c=await h.window.__capCaptureClaudeJson(); assert.equal(c.jsonCapture.step,step); assert.equal(c.jsonCapture.history_checked,true); continue; }
    await assert.rejects(h.window.__capCaptureClaudeJson(),error=>{
      assert.equal(error.jsonCapture.step,step); assert.equal(error.jsonCapture.failure_check,reason);
      assert.equal(error.jsonCapture.hook_ready,true); assert.equal(error.jsonCapture.route_found,true);
      assert.doesNotMatch(JSON.stringify(error.jsonCapture),/PRIVATE|https|test-chat/); return true;
    });
  }
});

clockTest("Claude bridge timeout retains the last native checkpoint when the final response is lost",async()=>{
  const h=setup(fixture(),{resources:[endpoint],beforeMessage(reply){if(reply.type==="response")reply.channel="ignored";}});
  await assert.rejects(h.window.__capCaptureClaudeJson(),error=>{
    const d=error.jsonCapture;assert.equal(d.failure_check,"timeout");assert.equal(d.step,"check");
    assert.equal(d.hook_ready,true);assert.equal(d.route_found,true);assert.equal(d.history_response_read,true);assert.equal(d.history_parsed,true);
    assert.equal(d.history_checked,false);assert.ok(d.total_ms>=17000);return true;
  });
});

clockTest("Claude hook failures distinguish missing runtime, rejected install, rejected promise and stale version",async()=>{
  for(const status of ["runtime_missing","install_rejected","install_failed","version_mismatch","no_reply"]){
    const runtime=status==="runtime_missing"?undefined:{sendMessage:async()=>{if(status==="install_failed")throw new Error("PRIVATE");return{ok:status!=="install_rejected"};}};
    const h=setup(fixture(),{resources:[endpoint],runtime,beforeMessage(reply){if(status==="version_mismatch"&&reply.type==="pong")reply.version=-1;}});
    if(status!=="version_mismatch")h.window.__capClaudeFetchState.dispose();
    await assert.rejects(h.window.__capCaptureClaudeJson(),error=>{
      assert.equal(error.jsonCapture.step,"hook");assert.equal(error.jsonCapture.hook_ready,false);assert.equal(error.jsonCapture.hook_status,status);
      assert.equal(error.jsonCapture.failure_check,"hook_unavailable");assert.ok(error.jsonCapture.hook_ms>=250);return true;
    });
  }
});

clockTest("a late failed installer cannot overwrite a correlated ready hook",async()=>{
  for(const installer of ["reject","not_ok"]){
    let h,failInstall,replyInstall,finishFetch,fetchStarted;
    const began=new Promise(resolve=>{fetchStarted=resolve;});
    h=setup(fixture(),{resources:[endpoint],runtime:{sendMessage:()=>{
      h.reinstall();return new Promise((resolve,reject)=>{replyInstall=resolve;failInstall=reject;});
    }},fetchImpl:()=>{fetchStarted();return new Promise(resolve=>{finishFetch=resolve;});}});
    h.window.__capClaudeFetchState.dispose();
    const pending=h.window.__capCaptureClaudeJson();await began;
    if(installer==="reject")failInstall(new Error("PRIVATE_INSTALLER"));else replyInstall({ok:false});
    await new Promise(setImmediate);
    finishFetch(new Response(JSON.stringify(fixture()),{headers:{"content-type":"application/json"}}));
    const capture=await pending;assert.equal(capture.jsonCapture.hook_ready,true);assert.equal(capture.jsonCapture.hook_status,"ready");
  }
});
