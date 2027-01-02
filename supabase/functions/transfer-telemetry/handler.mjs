import { validateTelemetryPayload } from "./validation.mjs";
import { lookupNoticeUser } from "./user-notices.mjs";
import { handleUserFeedback } from "./user-feedback.mjs";
import { verifySummaryReceipt } from "../_shared/summary-proof.mjs";
import "../_shared/provider-failure.js";
import "../_shared/multipart-checkpoint.js";
import "../_shared/summary-request-checkpoint.js";
import "../_shared/request-location.js";

const MAX_BODY_BYTES = 24576;

export function createTelemetryHandler({ createClient, getEnv, log = console.warn, rpcTimeoutMs = 4000, bodyTimeoutMs = 1000 }) {
  const report = reason => log("cap_context_telemetry", { reason });
  return async request => {
    const headers = getCorsHeaders(request);
    const failure = (status, code) => jsonResponse({ code, error: status < 500 ? "Telemetry request rejected" : "Telemetry service is unavailable" }, status, headers);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
    if (request.method !== "POST") return failure(405, "method_not_allowed");

    const relaySecret = getEnv("TELEMETRY_RELAY_SECRET");
    if (!relaySecret || new TextEncoder().encode(relaySecret).length < 32) {
      report("relay_not_configured");
      return failure(503, "telemetry_unavailable");
    }
    // A Supabase publishable key is public. Only the private backend relay may
    // invoke this service-role writer; existing extensions already use Vercel.
    if (!constantTimeEqual(request.headers.get("x-cap-context-relay"), relaySecret)) return failure(401, "relay_not_authorized");
    const contentType = request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
    if (contentType !== "application/json") return failure(415, "unsupported_content_type");

    let rawBody;
    try { rawBody = await readBoundedBody(request, bodyTimeoutMs); }
    catch (error) { return failure(error.status || 400, error.code || "invalid_payload"); }
    let input;
    try { input = JSON.parse(rawBody); } catch { return failure(400, "invalid_payload"); }
    if (input?.kind === "user_notice_lookup")
      return lookupNoticeUser(input, { createClient, getEnv, timeoutMs: rpcTimeoutMs }, headers);
    if (input?.kind === "user_feedback")
      return handleUserFeedback(input, { createClient, getEnv, timeoutMs: rpcTimeoutMs, log }, headers);
    // This branch is reachable only after private relay authentication. Public
    // extension telemetry cannot submit server-observed provider failures.
    const providerEvent = input?.kind === "provider_failure" && Object.keys(input).every(key => ["kind", "event", "context"].includes(key))
      ? globalThis.CapProviderFailure.validate(input.event) : null;
    const checkpoint = input?.kind === "multipart_checkpoint" && Object.keys(input).every(k => ["kind","event","context"].includes(k))
      ? globalThis.CapMultipartCheckpoint.validate(input.event) : null;
    const summaryCheckpoint = input?.kind === "summary_request_checkpoint" && Object.keys(input).every(k => ["kind","event","context"].includes(k))
      ? globalThis.CapSummaryRequestCheckpoint.validate(input.event) : null;
    const serverEvent = providerEvent || checkpoint || summaryCheckpoint;
    const providerContext = serverEvent && input.context !== undefined ? validateTelemetryPayload(input.context) : null;
    if ((checkpoint || summaryCheckpoint) && !providerContext) return failure(400, "invalid_payload");
    if (serverEvent && (input.context !== undefined && (!providerContext || providerContext.status !== "started"
      || (providerEvent && providerContext.attempt_id !== providerEvent.attempt_id) || providerContext.summary_proof !== undefined
      || providerContext.summary_confirmed_at !== undefined))) return failure(400, "invalid_payload");
    // Only the authenticated Vercel relay adds location. Keep the public/client
    // diagnostics validator closed so extension payloads cannot supply it.
    const location = input?.diagnostics?.location;
    if (location !== undefined) {
      input = { ...input, diagnostics: { ...input.diagnostics } };
      delete input.diagnostics.location;
    }
    const payload = serverEvent ? null : validateTelemetryPayload(input);
    if (!payload && !serverEvent) return failure(400, "invalid_payload");
    if (location !== undefined) {
      const safe = globalThis.CapRequestLocation.validate(location);
      if (!payload || payload.rating !== undefined || payload.follow_up_count !== undefined || !safe) return failure(400, "invalid_payload");
      payload.diagnostics = { ...payload.diagnostics, location: safe };
    }

    // Only ordinary transfer reports own diagnostics. Earlier Edge versions
    // simply ignore this private header during a staggered rollout.
    if (payload?.status && !serverEvent) {
      const flags = request.headers.get("x-cap-traffic")?.split(",") || [];
      const traffic = {};
      for (const name of ["other_chrome", "install_telemetry_spike", "global_telemetry_spike", "global_summary_spike", "global_multipart_spike"]) {
        if (flags.includes(name)) traffic[name] = true;
      }
      if (Object.keys(traffic).length) payload.diagnostics = { version: 1, ...payload.diagnostics, traffic };
    }

    const signingSecret = getEnv("TELEMETRY_SIGNING_KEY");
    if (payload?.summary_proof !== undefined && (!signingSecret || new TextEncoder().encode(signingSecret).length < 32)) {
      report("signing_not_configured");
      return failure(503, "telemetry_unavailable");
    }
    const receipt = payload ? await verifySummaryReceipt(payload, signingSecret) : null;
    const summaryVerified = receipt !== null;
    if (payload?.summary_proof !== undefined && !summaryVerified) {
      report("summary_proof_invalid");
      return failure(422, "invalid_summary_proof");
    }
    if (!getEnv("SUPABASE_URL") || !getEnv("SUPABASE_SERVICE_ROLE_KEY")) {
      report("database_not_configured");
      return failure(503, "telemetry_unavailable");
    }

    try {
      const supabase = createClient(getEnv("SUPABASE_URL"), getEnv("SUPABASE_SERVICE_ROLE_KEY"), {
        auth: { persistSession: false, autoRefreshToken: false },
        global: { fetch: (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(rpcTimeoutMs) }) }
      });
      if (payload?.kind === "summary_feedback_check") {
        // The original success has already committed. Recovery checks only
        // this exact installation/attempt, without recording another transfer.
        const eligibility = await deadline(checkSummaryEligibility(supabase, payload), rpcTimeoutMs).catch(() => undefined);
        if (typeof eligibility === "boolean") headers["X-Summary-Feedback"] = eligibility ? "1" : "0";
        return new Response(null, { status: 204, headers });
      }
      const count = payload?.follow_up_count;
      const { error } = await deadline(payload?.rating !== undefined ? supabase.rpc(payload.reasons ? "record_summary_reasons" : "record_summary_feedback", {
        p_attempt_id: payload.attempt_id, p_install_id: payload.install_id, p_rating: payload.rating,
        ...(payload.reasons ? { p_reasons: payload.reasons } : {})
      }) : count !== undefined ? supabase.rpc("record_follow_up_count", {
        p_attempt_id: payload.attempt_id, p_install_id: payload.install_id,
        p_destination_platform: payload.destination_platform, p_count: count
      }) : supabase.rpc(summaryCheckpoint ? "record_summary_request_checkpoint" : checkpoint ? "record_multipart_checkpoint" : providerEvent ? "record_provider_failure" : "record_transfer_event", serverEvent ? {
        p_event: serverEvent,
        ...(providerContext ? { p_context: providerContext } : {})
      } : {
        p_attempt_id: payload.attempt_id,
        p_install_id: payload.install_id,
        p_attempted_at: payload.attempted_at,
        p_source_platform: payload.source_platform,
        p_destination_platform: payload.destination_platform,
        p_character_count: payload.character_count,
        p_status: payload.status,
        p_last_stage: payload.last_stage,
        p_failure_reason: payload.failure_reason,
        p_extension_version: payload.extension_version,
        p_summary_verified: summaryVerified,
        p_completed_at: payload.completed_at || null,
        // V1 receipts verify lifetime work, but do not authenticate occurrence time.
        p_summary_confirmed_at: summaryVerified ? payload.summary_confirmed_at || null : null,
        // Includes model recovered from the v3 proof forwarded by an older worker.
        p_model: receipt?.model || null,
        // This never grants summary verification. The database distinguishes
        // observed model reports from authenticated v3 attribution.
        p_reported_model: payload.reported_model || null,
        ...(payload.diagnostics ? { p_diagnostics: payload.diagnostics } : {})
      }), rpcTimeoutMs);
      if (error) {
        if (error.code === "22023") return failure(422, serverEvent ? "invalid_payload" : "attempt_identity_mismatch");
        if (["23514", "23502", "22P02", "22007", "22008"].includes(error.code)) return failure(422, "invalid_payload");
        const configuration = ["42501", "PGRST202", "PGRST301", "PGRST302"].includes(error.code);
        report(configuration ? "database_configuration" : "database_unavailable");
        return failure(503, configuration ? "telemetry_unavailable" : "telemetry_upstream_unavailable");
      }
      // Never fail a committed transfer because optional eligibility is unavailable.
      if (payload?.status === "succeeded" && request.headers.get("x-check-feedback") === "1") {
        try {
          const eligibility = await deadline(checkSummaryEligibility(supabase, payload), 500);
          if (typeof eligibility === "boolean") headers["X-Summary-Feedback"] = eligibility ? "1" : "0";
        } catch {}
      }
      return new Response(null, { status: 204, headers });
    } catch {
      report("database_unavailable");
      return failure(503, "telemetry_upstream_unavailable");
    }
  };
}

async function readBoundedBody(request, timeoutMs) {
  const declared = request.headers.get("content-length");
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > MAX_BODY_BYTES)) throw { status: 413, code: "request_too_large" };
  const reader = request.body?.getReader();
  if (!reader) throw { status: 400, code: "invalid_payload" };
  const chunks = [];
  let size = 0;
  try {
    await deadline((async () => {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_BODY_BYTES) throw { status: 413, code: "request_too_large" };
        chunks.push(value);
      }
    })(), timeoutMs, { status: 408, code: "request_timeout" });
    const body = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
    return new TextDecoder("utf-8", { fatal: true }).decode(body);
  } finally {
    // Do not wait for a malicious stream's cancellation hook.
    void reader.cancel().catch(() => {});
  }
}

async function checkSummaryEligibility(supabase, payload) {
  const result = await supabase.rpc("can_rate_summary", {
    p_attempt_id: payload.attempt_id, p_install_id: payload.install_id
  });
  if (result.error || typeof result.data !== "boolean") return undefined;
  if (result.data) return true;
  // A later successful transfer must not erase approval already committed
  // for the first one. Never grant NEW approval here or bypass an existing rating.
  const approved = await supabase.from("transfers").select("user_no")
    .eq("attempt_id", payload.attempt_id).eq("install_id", payload.install_id)
    .eq("status", "succeeded").eq("summary_rating_eligible", true).maybeSingle();
  if (approved.error) return undefined;
  if (!approved.data) return false;
  const rated = await supabase.from("summary_feedback").select("user_no")
    .eq("user_no", approved.data.user_no).maybeSingle();
  return rated.error ? undefined : !rated.data;
}

async function deadline(operation, timeoutMs, error = new Error("telemetry_timeout")) {
  let timer;
  try { return await Promise.race([operation, new Promise((_, reject) => { timer = setTimeout(() => reject(error), timeoutMs); })]); }
  finally { clearTimeout(timer); }
}

function constantTimeEqual(value, expected) {
  if (typeof value !== "string" || value.length !== expected.length || value.length > 256) return false;
  let difference = 0;
  for (let i = 0; i < expected.length; i++) difference |= value.charCodeAt(i) ^ expected.charCodeAt(i);
  return difference === 0;
}

function getCorsHeaders(request) {
  const origin = request.headers.get("origin") || "";
  return {
    ...(/^(?:chrome|moz)-extension:\/\/[a-z0-9-]+$/i.test(origin) ? { "Access-Control-Allow-Origin": origin } : {}),
    "Access-Control-Allow-Headers": "apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Cache-Control": "no-store",
    Vary: "Origin"
  };
}

function jsonResponse(body, status, headers) {
  return new Response(JSON.stringify(body), { status, headers: { ...headers, "Content-Type": "application/json" } });
}
