const {
  LEGACY_MAX_CONVERSATION_CHARS,
  MAX_CONVERSATION_CHARS,
  MAX_CONVERSATION_BYTES,
  MAX_REQUEST_BYTES, MAX_INFLATED_REQUEST_BYTES, GZIP_CONTENT_TYPE
} = require("../extension/summary-request-limits");
// MAX_REQUEST_BYTES is a separate wire-size bound: JSON escaping can exceed it
// even within the character limit. The worker checks before sending as well.
const CLIENT_HEADER_NAME = "x-cap-context-client";
const CLIENT_HEADER_VALUE = "cap-context-extension/1";
const RATE_LIMIT_MINUTE_MS = 60000;
const RATE_LIMIT_HOUR_MS = 60 * 60 * 1000;
const RATE_LIMIT_MAX_PER_MINUTE = 8;
const RATE_LIMIT_MAX_PER_HOUR = 40;
const RATE_LIMIT_MAX_CONCURRENT = 8;
const LARGE_MAX_CONCURRENT = 16;
const RATE_LIMIT_ENTRY_TTL_MS = 2 * RATE_LIMIT_HOUR_MS;
const RATE_LIMIT_MAX_ENTRIES = 5000;
const RATE_LIMIT_STATE_KEY = Symbol.for("cap-context.request-security.v1");
const { getHeader, invalid, parseBoundedJsonBody } = require("./request-validation");
const { validateTelemetryPayload } = require("./telemetry-validation");

function getRateLimitState() {
  if (!globalThis[RATE_LIMIT_STATE_KEY]) {
    globalThis[RATE_LIMIT_STATE_KEY] = {
      clients: new Map(),
      activeRequests: 0,
      activeLargeRequests: 0,
      lastPrunedAt: 0
    };
  }
  return globalThis[RATE_LIMIT_STATE_KEY];
}

function applyCorsHeaders(req, res) {
  const origin = getHeader(req, "origin");
  const allowedOrigin = isAllowedExtensionOrigin(origin);

  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", `Content-Type, ${CLIENT_HEADER_NAME}, X-Check-Feedback`);
  res.setHeader("Access-Control-Max-Age", "600");
  res.setHeader("Cache-Control", "no-store");
  if (allowedOrigin) res.setHeader("Access-Control-Allow-Origin", origin);

  return { origin, allowedOrigin };
}

function isValidPreflightRequest(req) {
  if (!isAllowedExtensionOrigin(getHeader(req, "origin"))) return false;

  const requestedMethod = getHeader(req, "access-control-request-method").toUpperCase();
  if (requestedMethod !== "POST") return false;

  const requestedHeaders = getHeader(req, "access-control-request-headers")
    .toLowerCase()
    .split(",")
    .map((header) => header.trim())
    .filter(Boolean);
  const allowedHeaders = new Set(["content-type", CLIENT_HEADER_NAME, "x-check-feedback"]);
  return requestedHeaders.every((header) => allowedHeaders.has(header));
}

function isAllowedExtensionOrigin(origin) {
  if (!origin || origin === "null") return false;
  return (
    /^chrome-extension:\/\/[a-p]{32}$/i.test(origin) ||
    /^moz-extension:\/\/[a-z0-9-]+$/i.test(origin)
  );
}

function isTrustedExtensionRequest(req) {
  const origin = getHeader(req, "origin");
  const clientMarker = getHeader(req, CLIENT_HEADER_NAME);
  const extensionOrigin = isAllowedExtensionOrigin(origin);
  const originMayBeSuppressedByExtensionRuntime = !origin || origin === "null";

  if (extensionOrigin) {
    // Keep already-running pre-security Chrome/Firefox workers compatible. The
    // marker is public and adds no authentication value when the browser has
    // already supplied an extension-only Origin.
    return !clientMarker || clientMarker === CLIENT_HEADER_VALUE;
  }

  // Firefox can suppress Origin for privileged extension requests. In that
  // case the public marker is still required to reject ordinary originless
  // unmarked HTTP requests before rate limiting and provider work. The marker
  // is public; server-signed receipts separately protect telemetry integrity.
  return originMayBeSuppressedByExtensionRuntime && clientMarker === CLIENT_HEADER_VALUE;
}

const gunzip = require("node:util").promisify(require("node:zlib").gunzip);

async function readSummarizeRequest(req) {
  if (getHeader(req, "content-type").toLowerCase() !== GZIP_CONTENT_TYPE) return validateSummarizeRequest(req);
  // Vercel exposes octet-stream as a Buffer. Never rely on Content-Length
  // or gzip's caller-controlled size footer to bound allocation.
  if (Number(getHeader(req, "content-length")) > MAX_REQUEST_BYTES || req.body?.length > MAX_REQUEST_BYTES)
    return invalid(413, "request_too_large", "Compressed upload is too large");
  if (!Buffer.isBuffer(req.body)) return invalid(415, "unsupported_content_type", "Expected a binary upload");
  const release = acquireRequestSlot();
  if (!release) return invalid(503, "service_busy", "Summary service is busy");
  try {
    const raw = await gunzip(req.body, { maxOutputLength: MAX_INFLATED_REQUEST_BYTES });
    const json = new TextDecoder("utf-8", { fatal: true }).decode(raw);
    return validateSummarizeRequest({ headers: { "content-type": "application/json" }, body: json }, true);
  } catch (error) {
    if (error.code === "ERR_BUFFER_TOO_LARGE") return invalid(413, "request_too_large", "Expanded upload is too large");
    return invalid(400, "invalid_gzip", "Invalid compressed summary request");
  } finally {
    release();
  }
}

function validateSummarizeRequest(req, compressed = false) {
  const contentType = getHeader(req, "content-type").toLowerCase();
  if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
    return invalid(415, "unsupported_content_type", "Content-Type must be application/json");
  }

  const declaredLength = Number.parseInt(getHeader(req, "content-length"), 10);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_REQUEST_BYTES) {
    return invalid(413, "request_too_large", "Request payload is too large");
  }

  const parsed = parseBoundedJsonBody(req, compressed ? MAX_INFLATED_REQUEST_BYTES : MAX_REQUEST_BYTES, "Request payload");
  if (!parsed.ok) return parsed;
  const { body, requestBytes } = parsed;

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return invalid(400, "invalid_schema", "JSON body must be an object");
  }

  const keys = Object.keys(body);
  const structured = Object.hasOwn(body, "messages");
  if (structured === Object.hasOwn(body, "conversation")
    || keys.some(key => !(structured ? ["messages", "platform", "telemetry"] : ["conversation", "telemetry"]).includes(key))) {
    return invalid(400, "invalid_schema", "JSON body must contain conversation or platform/messages, and optionally telemetry");
  }

  let telemetry = null;
  if (Object.hasOwn(body, "telemetry")) {
    telemetry = validateTelemetryPayload(body.telemetry);
    if (!telemetry || telemetry.status !== "started" || telemetry.summary_proof !== undefined || telemetry.summary_confirmed_at !== undefined) {
      return invalid(400, "invalid_schema", "Invalid summary telemetry context");
    }
  }

  let conversation = body.conversation;
  if (structured) {
    if (!["ChatGPT", "Claude", "Gemini", "Grok", "DeepSeek"].includes(body.platform)
      || !Array.isArray(body.messages) || !body.messages.length
      || body.messages.some(turn => !turn || typeof turn !== "object" || Array.isArray(turn)
        || Object.keys(turn).length !== 2 || !Object.hasOwn(turn, "role") || !Object.hasOwn(turn, "text")
        || !["user", "assistant"].includes(turn.role) || typeof turn.text !== "string" || !turn.text.trim())) {
      return invalid(400, "invalid_schema", "messages must contain user/assistant text turns and a supported platform");
    }
    // Reconstruct only for unchanged size/profile accounting and exact recovery.
    // The provider receives the original structured turns, not parsed role labels.
    conversation = `${body.platform} conversation:\n\n${body.messages.map(turn => `${turn.role === "user" ? "User" : "Assistant"}: ${turn.text}`).join("\n\n")}`;
  }
  if (typeof conversation !== "string") {
    return invalid(400, "invalid_schema", "conversation must be a string");
  }
  if (!conversation.trim()) {
    return invalid(400, "invalid_schema", "conversation must not be empty");
  }
  // Only flat verified transcripts use the new single-request band. Keep
  // the structured-turn contract, including its original limit, unchanged.
  const maxChars = structured ? LEGACY_MAX_CONVERSATION_CHARS : MAX_CONVERSATION_CHARS;
  if (conversation.length > maxChars) {
    return invalid(
      413,
      "conversation_too_large",
      `Conversation exceeds the supported ${maxChars.toLocaleString("en-US")} character limit`
    );
  }
  const byteHeavy = Buffer.byteLength(conversation, "utf8") > MAX_CONVERSATION_BYTES;
  if (compressed) {
    // Whitespace padding on an otherwise small JSON document must not
    // grant the expanded provider budget.
    if (conversation.length <= 1000000 || (!byteHeavy && Buffer.byteLength(JSON.stringify(body)) <= MAX_REQUEST_BYTES))
      return invalid(400, "invalid_schema", "Compression requires an oversized transcript");
  } else if (byteHeavy) {
    return invalid(413, "conversation_too_large", "Conversation exceeds the supported encoded size");
  }

  return { ok: true, conversation, requestBytes, ...(compressed ? { compressed } : {}), ...(structured ? { messages: body.messages, platform: body.platform } : {}), ...(telemetry ? { telemetry } : {}) };
}

function consumeRateLimit(req, now = Date.now()) {
  const state = getRateLimitState();
  pruneRateLimitState(state, now);
  const clientKey = getClientKey(req);
  let entry = state.clients.get(clientKey);

  if (!entry) {
    entry = {
      minuteStartedAt: now,
      minuteCount: 0,
      hourStartedAt: now,
      hourCount: 0,
      lastSeenAt: now
    };
    state.clients.set(clientKey, entry);
  }

  if (now - entry.minuteStartedAt >= RATE_LIMIT_MINUTE_MS) {
    entry.minuteStartedAt = now;
    entry.minuteCount = 0;
  }
  if (now - entry.hourStartedAt >= RATE_LIMIT_HOUR_MS) {
    entry.hourStartedAt = now;
    entry.hourCount = 0;
  }

  if (entry.minuteCount >= RATE_LIMIT_MAX_PER_MINUTE) {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((entry.minuteStartedAt + RATE_LIMIT_MINUTE_MS - now) / 1000))
    };
  }
  if (entry.hourCount >= RATE_LIMIT_MAX_PER_HOUR) {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((entry.hourStartedAt + RATE_LIMIT_HOUR_MS - now) / 1000))
    };
  }

  entry.minuteCount += 1;
  entry.hourCount += 1;
  entry.lastSeenAt = now;
  return { allowed: true, remainingMinute: RATE_LIMIT_MAX_PER_MINUTE - entry.minuteCount };
}

// Each endpoint has its own bounded capacity. A full 16-part transfer
// must leave ordinary summaries available on the same warm instance.
function acquireRequestSlot({ large = false } = {}) {
  const counter = large ? "activeLargeRequests" : "activeRequests";
  const state = getRateLimitState();
  const limit = large ? LARGE_MAX_CONCURRENT : RATE_LIMIT_MAX_CONCURRENT;
  if (state[counter] >= limit) return null;

  state[counter] += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    state[counter] = Math.max(0, state[counter] - 1);
  };
}

function pruneRateLimitState(state, now) {
  if (now - state.lastPrunedAt < RATE_LIMIT_MINUTE_MS && state.clients.size <= RATE_LIMIT_MAX_ENTRIES) return;

  state.lastPrunedAt = now;
  for (const [key, entry] of state.clients) {
    if (now - entry.lastSeenAt > RATE_LIMIT_ENTRY_TTL_MS || state.clients.size > RATE_LIMIT_MAX_ENTRIES) {
      state.clients.delete(key);
    }
  }
}

function getClientKey(req) {
  const forwardedFor = getHeader(req, "x-forwarded-for").split(",")[0]?.trim();
  return forwardedFor || req.socket?.remoteAddress || "unknown-client";
}

function resetRequestSecurityForTests() {
  globalThis[RATE_LIMIT_STATE_KEY] = {
    clients: new Map(),
    activeRequests: 0,
    activeLargeRequests: 0,
    lastPrunedAt: 0
  };
}

module.exports = {
  LEGACY_MAX_CONVERSATION_CHARS,
  MAX_CONVERSATION_CHARS,
  MAX_CONVERSATION_BYTES,
  MAX_REQUEST_BYTES,
  RATE_LIMIT_MAX_PER_MINUTE,
  RATE_LIMIT_MAX_CONCURRENT,
  applyCorsHeaders,
  isValidPreflightRequest,
  isAllowedExtensionOrigin,
  isTrustedExtensionRequest,
  validateSummarizeRequest,
  readSummarizeRequest,
  consumeRateLimit,
  acquireRequestSlot,
  resetRequestSecurityForTests
};
