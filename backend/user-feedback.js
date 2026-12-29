const { applyCorsHeaders, isValidPreflightRequest, isTrustedExtensionRequest } = require("../api/request-security");
const { getHeader, parseBoundedJsonBody } = require("../api/request-validation");
const { consumeTelemetryRateLimit } = require("../api/telemetry-rate-limit");
const { validateRequest, validQuestion, keys } = require("../supabase/functions/_shared/user-feedback");

// Reuse the existing relay budget. No question, answer, identifier or raw
// error is included in these fixed diagnostic events.
function createHandler({ fetchImpl = (...args) => fetch(...args), timeoutMs = 5000,
  rateLimit = consumeTelemetryRateLimit, env = process.env, log = console.warn } = {}) {
  const report = reason => log("cap_context_user_feedback", { stage: "vercel", reason });
  return async (req, res) => {
    const cors = applyCorsHeaders(req, res);
    const fail = (status, code, reason = code) => {
      report(reason);
      return res.status(status).json({ code });
    };
    if (req.method === "OPTIONS") return cors.allowedOrigin && isValidPreflightRequest(req)
      ? res.status(204).end() : fail(403, "client_not_allowed");
    if (req.method !== "POST") {
      res.setHeader("Allow", "POST, OPTIONS");
      return fail(405, "method_not_allowed");
    }
    if (!isTrustedExtensionRequest(req)) return fail(403, "client_not_allowed");
    if (getHeader(req, "content-type").split(";", 1)[0].toLowerCase() !== "application/json")
      return fail(415, "unsupported_content_type");
    const parsed = parseBoundedJsonBody(req, 8192, "Feedback request");
    if (!parsed.ok) return fail(parsed.status, parsed.code);
    const input = validateRequest(parsed.body);
    if (!input) return fail(400, "invalid_payload");
    const upstream = env.SUPABASE_TELEMETRY_FUNCTION_URL, key = env.SUPABASE_TELEMETRY_PUBLISHABLE_KEY;
    const secret = env.TELEMETRY_RELAY_SECRET;
    if (!upstream || !key || !secret || Buffer.byteLength(secret) < 32)
      return fail(503, "feedback_unavailable", "relay_not_configured");
    let limit;
    try { limit = await rateLimit(req, input); }
    catch { return fail(503, "feedback_unavailable", "rate_limit_unavailable"); }
    if (!limit.allowed) {
      res.setHeader("Retry-After", String(limit.retryAfterSeconds));
      return fail(429, "rate_limited");
    }
    const controller = new AbortController();
    let timer;
    try {
      const result = await Promise.race([(async () => {
        const response = await fetchImpl(upstream, {
          method: "POST", redirect: "error", signal: controller.signal,
          headers: { "Content-Type": "application/json", apikey: key, "X-Cap-Context-Relay": secret },
          body: JSON.stringify({ kind: "user_feedback", ...input })
        });
        if (input.event && response.status === 204) return { status: 204 };
        if (!input.event && response.status === 200) {
          const body = await boundedJson(response, 32768);
          if (!keys(body, ["feedback"]) || (body.feedback !== null && !validQuestion(body.feedback)))
            return { status: 503, reason: "upstream_invalid_response" };
          return { status: 200, feedback: body.feedback };
        }
        // Only known semantic responses are permanent. An earlier Edge
        // version rejects an unknown kind with invalid_payload; treat that
        // as unavailable so a pending answer is not lost during rollout.
        const body = await boundedJson(response, 4096).catch(() => null);
        const permitted = { 400: "invalid_feedback_answer", 404: "not_assigned", 409: "already_completed" };
        if (input.event && permitted[response.status] && permitted[response.status] === body?.code)
          return { status: response.status, code: body.code };
        if (response.status === 429) {
          const retry = Number(response.headers?.get("retry-after"));
          return { status: 429, retry: Number.isFinite(retry) && retry > 0 ? Math.min(3600, Math.ceil(retry)) : 60 };
        }
        return { status: 503, reason: [401, 403].includes(response.status) ? "upstream_configuration" : "upstream_unavailable" };
      })(), new Promise(resolve => {
        timer = setTimeout(() => { controller.abort(); resolve({ status: 503, reason: "upstream_timeout" }); }, timeoutMs);
      })]);
      if (result.status === 200) return res.status(200).json({ feedback: result.feedback });
      if (result.status === 204) return res.status(204).end();
      if (result.status === 429) {
        res.setHeader("Retry-After", String(result.retry));
        return fail(429, "rate_limited", "upstream_rate_limited");
      }
      if (result.code) return fail(result.status, result.code);
      return fail(503, "feedback_unavailable", result.reason);
    } catch {
      return fail(503, "feedback_unavailable", "upstream_unavailable");
    } finally { clearTimeout(timer); }
  };
}

async function boundedJson(response, maxBytes) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("missing_body");
  const data = new Uint8Array(maxBytes);
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (total + value.byteLength > maxBytes) throw new Error("body_too_large");
      data.set(value, total); total += value.byteLength;
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, total)));
  } finally { void reader.cancel().catch(() => {}); }
}

module.exports = createHandler();
module.exports.createHandler = createHandler;
