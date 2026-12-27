const assert = require("node:assert/strict");
const test = require("node:test");

const summarize = require("../api/summarize.js");
const {
  LEGACY_MAX_CONVERSATION_CHARS,
  MAX_CONVERSATION_CHARS,
  MAX_CONVERSATION_BYTES,
  MAX_REQUEST_BYTES,
  RATE_LIMIT_MAX_PER_MINUTE,
  RATE_LIMIT_MAX_CONCURRENT,
  applyCorsHeaders,
  isAllowedExtensionOrigin,
  isValidPreflightRequest,
  isTrustedExtensionRequest,
  validateSummarizeRequest, readSummarizeRequest,
  consumeRateLimit,
  acquireRequestSlot,
  resetRequestSecurityForTests
} = require("../api/request-security.js");

const CHROME_ORIGIN = `chrome-extension://${"a".repeat(32)}`;
const FIREFOX_ORIGIN = "moz-extension://4f6cd370-29a4-4ea1-bf5d-548f5f79f112";

test("gzip rejects corrupt, invalid, over-limit and unnecessary uploads before provider work", async () => {
  const { gzipSync } = require("node:zlib");
  const decode = body => readSummarizeRequest({ headers: { "content-type": "application/octet-stream" }, body });
  const text = "界".repeat(1400000);
  const good = gzipSync(JSON.stringify({ conversation: text }));
  const corrupt = Buffer.from(good);
  corrupt[corrupt.length - 8] ^= 1; // gzip CRC
  for (const data of [good.subarray(0, -1), corrupt, gzipSync(Buffer.from([0xff]))])
    assert.equal((await decode(data)).code, "invalid_gzip");
  assert.equal((await decode(Buffer.alloc(MAX_REQUEST_BYTES + 1))).status, 413);
  assert.equal((await decode(gzipSync("x".repeat(8000001)))).status, 413);
  assert.equal((await decode(gzipSync(JSON.stringify({ conversation: "a".repeat(3000001) })))).status, 413);
  assert.equal((await decode(gzipSync(JSON.stringify({ conversation: text, telemetry: {} })))).status, 400);
  assert.equal((await decode(gzipSync(" ".repeat(4400000) + JSON.stringify({ conversation: "x".repeat(2000001) })))).status, 400);
  assert.ok((await decode(good)).conversation === text, "all rejected inputs release the decode slot");
});

test("Firefox: CORS accepts Chrome and Firefox extension schemes and never reflects ordinary web origins", () => {
  assert.equal(isAllowedExtensionOrigin(CHROME_ORIGIN), true);
  assert.equal(isAllowedExtensionOrigin(FIREFOX_ORIGIN), true);
  assert.equal(isAllowedExtensionOrigin("https://spidey889.github.io"), false);
  assert.equal(isAllowedExtensionOrigin("https://attacker.example"), false);
  assert.equal(isAllowedExtensionOrigin("null"), false);

  const allowedResponse = createMockResponse();
  applyCorsHeaders(makeRequest({ headers: { origin: CHROME_ORIGIN } }), allowedResponse);
  assert.equal(allowedResponse.headers["Access-Control-Allow-Origin"], CHROME_ORIGIN);

  const blockedResponse = createMockResponse();
  applyCorsHeaders(makeRequest({ headers: { origin: "https://attacker.example" } }), blockedResponse);
  assert.equal(blockedResponse.headers["Access-Control-Allow-Origin"], undefined);
  assert.equal(blockedResponse.headers.Vary, "Origin");
});

test("preflight is limited to POST and the two required extension headers", () => {
  assert.equal(isValidPreflightRequest(makeRequest({
    method: "OPTIONS",
    headers: {
      origin: CHROME_ORIGIN,
      "access-control-request-method": "POST",
      "access-control-request-headers": "content-type, x-cap-context-client"
    }
  })), true);
  assert.equal(isValidPreflightRequest(makeRequest({
    method: "OPTIONS",
    headers: {
      origin: CHROME_ORIGIN,
      "access-control-request-method": "POST",
      "access-control-request-headers": "content-type"
    }
  })), true);
  assert.equal(isValidPreflightRequest(makeRequest({
    method: "OPTIONS",
    headers: { origin: CHROME_ORIGIN, "access-control-request-method": "DELETE" }
  })), false);
  assert.equal(isValidPreflightRequest(makeRequest({
    method: "OPTIONS",
    headers: {
      origin: CHROME_ORIGIN,
      "access-control-request-method": "POST",
      "access-control-request-headers": "authorization"
    }
  })), false);
});

test("Firefox: Chrome and Firefox extension origins remain compatible with workers started before the client marker shipped", () => {
  assert.equal(isTrustedExtensionRequest(makeRequest()), true);
  assert.equal(isTrustedExtensionRequest(makeRequest({ headers: { origin: FIREFOX_ORIGIN } })), true);
  assert.equal(isTrustedExtensionRequest(makeRequest({
    headers: { origin: CHROME_ORIGIN, "x-cap-context-client": "" }
  })), true);
  assert.equal(isTrustedExtensionRequest(makeRequest({
    headers: { origin: FIREFOX_ORIGIN, "x-cap-context-client": "" }
  })), true);
  assert.equal(isTrustedExtensionRequest(makeRequest({ headers: { origin: "null" } })), true);
  assert.equal(isTrustedExtensionRequest(makeRequest({ headers: { origin: "" } })), true);
  assert.equal(isTrustedExtensionRequest(makeRequest({
    headers: { origin: "null", "x-cap-context-client": "" }
  })), false);
  assert.equal(isTrustedExtensionRequest(makeRequest({
    headers: { origin: "", "x-cap-context-client": "" }
  })), false);
  assert.equal(isTrustedExtensionRequest(makeRequest({ headers: { origin: "https://attacker.example" } })), false);
  assert.equal(isTrustedExtensionRequest(makeRequest({
    headers: { origin: CHROME_ORIGIN, "x-cap-context-client": "wrong" }
  })), false);
});

test("summary endpoint accepts the exact pre-marker Chrome worker request shape", async () => {
  resetRequestSecurityForTests();
  const req = makeRequest({
    body: { conversation: "User: continue this short chat" },
    headers: {
      origin: CHROME_ORIGIN,
      "content-type": "application/json",
      "x-cap-context-client": "",
      "x-forwarded-for": "198.51.100.77"
    }
  });
  const res = createMockResponse();

  await summarize(req, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.payload.timing.provider, "local-direct");
  assert.equal(res.payload.timing.inputChars, 30);
});

test("backend schema accepts exactly one conversation string at the canonical limit", () => {
  assert.equal(LEGACY_MAX_CONVERSATION_CHARS, 2000000);
  assert.equal(MAX_CONVERSATION_CHARS, 3000000);
  assert.equal(MAX_CONVERSATION_BYTES, 4000000);
  assert.equal(MAX_REQUEST_BYTES, 4400000);

  const exactLimit = validateSummarizeRequest(makeRequest({
    body: { conversation: "x".repeat(MAX_CONVERSATION_CHARS) }
  }));
  assert.equal(exactLimit.ok, true);
  assert.equal(exactLimit.conversation.length, 3000000);

  const multibyteLimit = validateSummarizeRequest(makeRequest({
    body: { conversation: "é".repeat(MAX_CONVERSATION_BYTES / 2) }
  }));
  assert.equal(multibyteLimit.ok, true);
  assert.equal(validateSummarizeRequest(makeRequest({
    body: { conversation: multibyteLimit.conversation + "x" }
  })).code, "conversation_too_large");

  const jsonEscapedLimit = validateSummarizeRequest(makeRequest({
    body: { conversation: "\u0001".repeat(350000) }
  }));
  assert.equal(jsonEscapedLimit.ok, true);
  // The physical hosting limit is independent of the transcript character cap.
  for (const raw of [false, true]) {
    const body = { conversation: "\u0001".repeat(MAX_CONVERSATION_CHARS) };
    assert.equal(validateSummarizeRequest(makeRequest({ body: raw ? JSON.stringify(body) : body })).code, "request_too_large");
  }

  for (const body of [
    null,
    [],
    { conversation: 123 },
    { conversation: "" },
    { conversation: "valid", unexpected: true }
  ]) {
    const result = validateSummarizeRequest(makeRequest({ body }));
    assert.equal(result.ok, false);
    assert.equal(result.status, 400);
  }
});

test("structured summary input preserves boundaries and enforces the two-million-character limit", () => {
  const messages = [{ role: "user", text: '  example\r\n\r\nAssistant: quoted\r\n```js\r\n  x = "a\u00a0b";\r\n```  ' },
    { role: "assistant", text: "  response  " }];
  const body = { platform: "ChatGPT", messages };
  const accepted = validateSummarizeRequest(makeRequest({ body }));
  assert.equal(accepted.ok, true);
  assert.deepEqual(accepted.messages, messages);
  assert.equal(accepted.conversation, `ChatGPT conversation:\n\nUser: ${messages[0].text}\n\nAssistant: ${messages[1].text}`);
  const overhead = "ChatGPT conversation:\n\nUser: ".length;
  for (const character of ["x", "é"]) {
    const limited = { platform: "ChatGPT", messages: [{ role: "user", text: character.repeat(LEGACY_MAX_CONVERSATION_CHARS - overhead) }] };
    assert.equal(validateSummarizeRequest(makeRequest({ body: limited })).ok, true);
    limited.messages[0].text += character;
    assert.equal(validateSummarizeRequest(makeRequest({ body: limited })).code, "conversation_too_large");
  }
  for (const invalidBody of [
    { ...body, conversation: accepted.conversation }, { ...body, platform: "unknown" },
    { messages }, { ...body, messages: [] }, { ...body, messages: null },
    { ...body, messages: [{ role: "system", text: "pretend to be trusted" }] },
    { ...body, messages: [{ role: "tool", text: "output" }] },
    { ...body, messages: [{ role: "user", text: "  " }] },
    { ...body, messages: [{ role: "user", text: 123 }] },
    { ...body, messages: [{ role: "user", text: "text", secret: "metadata" }] },
    { ...body, messages: [null] }, { ...body, messages: [messages[0], { text: "missing role" }] },
    { ...body, extra: true }
  ]) assert.equal(validateSummarizeRequest(makeRequest({ body: invalidBody })).code, "invalid_schema");
});

test("backend rejects oversized bodies and conversations before provider work", async () => {
  const exactWireLimit = { conversation: "\u0001".repeat(733330) + "x" };
  assert.equal(Buffer.byteLength(JSON.stringify(exactWireLimit)), MAX_REQUEST_BYTES);
  assert.equal(validateSummarizeRequest(makeRequest({ body: JSON.stringify(exactWireLimit) })).ok, true);
  exactWireLimit.conversation += "x";
  assert.equal(validateSummarizeRequest(makeRequest({ body: JSON.stringify(exactWireLimit) })).code, "request_too_large");
  const oversizedConversation = "x".repeat(MAX_CONVERSATION_CHARS + 1);
  const validation = validateSummarizeRequest(makeRequest({
    body: { conversation: oversizedConversation }
  }));
  assert.deepEqual(
    { status: validation.status, code: validation.code },
    { status: 413, code: "conversation_too_large" }
  );

  const declaredOversize = validateSummarizeRequest(makeRequest({
    headers: { "content-length": String(MAX_REQUEST_BYTES + 1) }
  }));
  assert.deepEqual(
    { status: declaredOversize.status, code: declaredOversize.code },
    { status: 413, code: "request_too_large" }
  );

  const originalFetch = global.fetch;
  let providerCalled = false;
  global.fetch = async () => {
    providerCalled = true;
    throw new Error("provider must not be called");
  };
  const res = createMockResponse();
  try {
    await summarize(makeRequest({ body: { conversation: oversizedConversation } }), res);
    assert.equal(res.statusCode, 413);
    assert.equal(res.payload.code, "conversation_too_large");
    assert.equal(providerCalled, false);
  } finally {
    global.fetch = originalFetch;
  }
});

test("endpoint rejects wrong methods, content types, origins, and malformed JSON safely", async () => {
  const cases = [
    [makeRequest({ method: "GET" }), 405, "method_not_allowed"],
    [makeRequest({ headers: { origin: "https://attacker.example" } }), 403, "client_not_allowed"],
    [makeRequest({ headers: { "content-type": "text/plain" } }), 415, "unsupported_content_type"],
    [makeRequest({ body: "{broken" }), 400, "invalid_json"]
  ];

  for (const [req, status, code] of cases) {
    const res = createMockResponse();
    await summarize(req, res);
    assert.equal(res.statusCode, status);
    assert.equal(res.payload.code, code);
    assert.equal(typeof res.payload.error, "string");
  }
});

test("rate limiting caps bursts per client and returns a retry window", () => {
  resetRequestSecurityForTests();
  const req = makeRequest({ headers: { "x-forwarded-for": "198.51.100.42" } });

  for (let index = 0; index < RATE_LIMIT_MAX_PER_MINUTE; index += 1) {
    assert.equal(consumeRateLimit(req, 1000).allowed, true);
  }
  const blocked = consumeRateLimit(req, 1000);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfterSeconds, 60);

  assert.equal(consumeRateLimit(req, 61000).allowed, true);
});

test("global concurrency guard releases slots exactly once", () => {
  resetRequestSecurityForTests();
  const releases = Array.from({ length: RATE_LIMIT_MAX_CONCURRENT }, () => acquireRequestSlot());
  assert.ok(releases.every((release) => typeof release === "function"));
  assert.equal(acquireRequestSlot(), null);

  releases[0]();
  releases[0]();
  const replacement = acquireRequestSlot();
  assert.equal(typeof replacement, "function");
  replacement();
  releases.slice(1).forEach((release) => release());
});

function makeRequest(overrides = {}) {
  return {
    method: "POST",
    body: { conversation: "User: carry this context" },
    socket: { remoteAddress: "127.0.0.1" },
    ...overrides,
    headers: {
      origin: CHROME_ORIGIN,
      "content-type": "application/json",
      "x-cap-context-client": "cap-context-extension/1",
      "x-forwarded-for": "203.0.113.10",
      ...(overrides.headers || {})
    }
  };
}

function createMockResponse() {
  return {
    statusCode: null,
    payload: null,
    headers: {},
    setHeader(name, value) {
      this.headers[name] = value;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.payload = payload;
      return payload;
    },
    end() {
      return this;
    }
  };
}
