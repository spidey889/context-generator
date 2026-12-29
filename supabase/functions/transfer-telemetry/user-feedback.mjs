import "../_shared/user-feedback.js";
const { validateRequest, validQuestion } = globalThis.CapUserFeedbackProtocol;

// Called only after the existing relay-secret check in handler.mjs.
export async function handleUserFeedback(input, { createClient, getEnv, timeoutMs, log }, headers) {
  const report = reason => log("cap_context_user_feedback", { stage: "supabase", reason });
  const reply = (status, body) => new Response(body ? JSON.stringify(body) : null, {
    status, headers: { ...headers, "Content-Type": "application/json", "Cache-Control": "no-store" }
  });
  const fail = (status, code, reason = code) => {
    report(reason);
    return reply(status, { code });
  };
  const { kind, ...request } = input;
  const data = validateRequest(request);
  if (!data) return fail(400, "invalid_payload");
  if (!getEnv("SUPABASE_URL") || !getEnv("SUPABASE_SERVICE_ROLE_KEY"))
    return fail(503, "feedback_unavailable", "database_not_configured");
  let timer;
  try {
    const client = createClient(getEnv("SUPABASE_URL"), getEnv("SUPABASE_SERVICE_ROLE_KEY"), {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) }) }
    });
    const result = await Promise.race([
      data.event ? client.rpc("save_user_feedback", {
        p_install_id: data.install_id, p_question_id: data.feedback_id, p_event: data.event,
        p_option_index: data.option_index ?? null, p_text: data.text ?? null
      }) : client.rpc("get_pending_feedback", { p_install_id: data.install_id }),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); })
    ]);
    if (!result) return fail(503, "feedback_unavailable", "database_timeout");
    if (result.error) {
      return fail(503, "feedback_unavailable", ["42501", "PGRST202", "PGRST301", "PGRST302"].includes(result.error.code)
        ? "database_configuration" : "database_unavailable");
    }
    if (!data.event) {
      if (result.data !== null && !validQuestion(result.data)) return fail(503, "feedback_unavailable", "database_invalid_question");
      return reply(200, { feedback: result.data });
    }
    if (result.data === "saved") return reply(204);
    if (result.data === "invalid") return fail(400, "invalid_feedback_answer");
    if (result.data === "not_assigned") return fail(404, "not_assigned");
    if (result.data === "conflict") return fail(409, "already_completed");
    return fail(503, "feedback_unavailable", "database_invalid_result");
  } catch { return fail(503, "feedback_unavailable", "database_unavailable"); }
  finally { clearTimeout(timer); }
}
