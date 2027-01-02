const { waitUntil } = require("@vercel/functions");

const errorNames = new Set(["Error", "TypeError", "RangeError", "SyntaxError", "AbortError", "TimeoutError"]);
const errorCodes = new Set(["summary_failed", "summary_unavailable", "rate_limited", "service_busy", "request_too_large",
  "summary_timeout", "unexpected_exception", "client_disconnected", "other"]);
const safeCode = code => errorCodes.has(code) ? code : "other";

// Keep at most three cumulative observations. Receipt and first dispatch start
// before provider work; the terminal write cannot hold up the response. A
// missing terminal is only missing evidence, never a confirmed process kill.
function createSummaryRequestTrace(log, validation, requestBytes, startedAt) {
  const admitted = !!validation.telemetry;
  let stage = "admitted", providerDispatched = false, caught, result, finished = false, resolveLifetime;
  const mark = (terminal = {}) => {
    if (!admitted) return;
    try {
      log.summaryCheckpoint({ request_id: log.requestId,
        rank: 1 + Number(providerDispatched) + Number(!!terminal.outcome),
        stage, elapsed_ms: Math.min(360000, Math.max(0, Date.now() - startedAt)),
        request_bytes: requestBytes, input_chars: validation.conversation.length,
        provider_dispatched: providerDispatched, ...terminal });
    } catch { console.warn("cap_context_provider_failure_log", { reason: "callback_failed" }); }
  };
  if (admitted) {
    const lifetime = new Promise(resolve => { resolveLifetime = resolve; });
    try { waitUntil(lifetime); }
    catch { console.warn("cap_context_provider_failure_log", { reason: "checkpoint_lifecycle_unavailable" }); }
    mark();
  }
  return {
    stage(value) { stage = value; },
    dispatch() {
      if (providerDispatched || finished) return;
      providerDispatched = true;
      mark({ stage: "provider_dispatch" });
    },
    caught(error, code) {
      caught = { stage, error_name: errorNames.has(error?.name) ? error.name : "other", error_code: safeCode(code) };
    },
    result(status, payload) {
      if (Number.isInteger(status) && status >= 100 && status <= 599)
        result = { status, ...(status >= 400 ? { error_code: safeCode(payload?.code) } : {}) };
    },
    finish(disconnected) {
      if (finished) return;
      finished = true;
      const outcome = disconnected ? "disconnected" : result?.status >= 200 && result.status < 300 ? "ok"
        : result?.status >= 400 && result.status < 500 ? "rejected" : "failed";
      try {
        mark({ outcome, ...(result ? { status: result.status } : {}),
          ...(outcome === "ok" ? {} : { ...(caught || {}),
            error_code: disconnected ? "client_disconnected" : caught?.error_code || result?.error_code || "unexpected_exception" }) });
      } finally {
        if (resolveLifetime) log.flushCheckpoints().then(resolveLifetime, resolveLifetime);
      }
    }
  };
}
module.exports = { createSummaryRequestTrace };
