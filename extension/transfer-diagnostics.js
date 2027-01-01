// Metadata contract shared by the worker, content scripts and telemetry relay.
// The Edge copy is checked byte-for-byte in tests. Never admit free-form errors,
// selectors, raw URLs, chat text or summaries here, even when a failure is unknown.
(function (root) {
  const codes = ["unknown_error", "no_conversation", "conversation_too_large", "request_too_large",
    "capture_roles_unverified", "capture_json_unavailable", "capture_json_failed", "capture_dom_failed",
    "conversation_changed", "transfer_timeout", "user_cancelled", "source_tab_closed", "destination_tab_closed",
    "extension_reloaded", "rate_limited", "service_busy", "client_not_allowed", "summary_failed",
    "summary_empty", "summary_transport_failed", "summary_timeout", "summary_invalid_response",
    "destination_unsupported", "destination_open_failed", "destination_activation_failed", "destination_not_new_chat",
    "destination_tab_unavailable", "editor_missing", "editor_has_draft", "editor_detached",
    "paste_not_populated", "paste_not_retained", "paste_focus_changed", "paste_empty", "paste_failed",
    "paste_unconfirmed", "message_timeout", "message_receiver_missing", "message_reply_missing",
    "message_reply_invalid", "message_transport_failed", "insertion_exception"];
  const operations = ["admission", "capture_prepare", "capture_json", "capture_dom", "capture_complete",
    "summary_request", "summary_response", "summary_complete", "destination_prepare", "destination_open",
    "destination_activate", "destination_settle", "message_send", "script_inject", "paste_start",
    "editor_wait", "editor_insert", "paste_verify", "paste_stability", "paste_focus", "paste_complete", "completed"];
  const events = [...operations, "json_fallback", "local_fallback", "prepared_reused", "prepared_rejected",
    "fresh_recovery", "editor_remounted", "failure", "cancelled", "deadline_expired"];
  const enums = {
    error_type: ["Error", "TypeError", "SyntaxError", "RangeError", "ReferenceError", "AbortError", "TimeoutError", "SecurityError", "NotAllowedError", "NotFoundError", "InvalidStateError", "other"],
    error_file: ["background.js", "platform-content.js", "chatgpt-json-capture.js", "chatgpt-fetch-main.js", "claude-json-capture.js", "claude-fetch-main.js", "network-json-capture.js", "network-fetch-main.js", "network-json-data.js"],
    failure_site: [...operations, "capture_hook", "capture_session", "capture_history", "capture_attachment_descriptor", "capture_attachment_body", "capture_serialize", "clipboard_write"],
    capture_request_stage: ["hook", "session", "history", "attachment_descriptor", "attachment_body", "serialize"],
    capture_detail: ["auth_missing", "hook_unavailable", "busy", "http_error", "network_error", "invalid_json", "non_json_response", "partial_response", "incomplete_history", "invalid_branch", "branch_cycle", "parent_missing", "count_mismatch", "text_invalid", "canvas_invalid", "missing_text", "attachment_failed", "attachment_size_limit", "size_limit", "timeout", "conversation_changed", "unsupported_content", "routing_unavailable", "invalid_utf8"],
    document_ready_state: ["loading", "interactive", "complete"],
    destination_tab_status: ["loading", "complete"],
    summary_failed_provider: ["tokenharbor", "openrouter", "gemini", "mistral"],
    summary_failure_detail: ["provider_http_error", "provider_timeout", "provider_request_failed", "provider_invalid_json", "provider_generation_failed", "provider_empty", "provider_output_rejected", "funded_budget_unavailable", "providers_unavailable", "unexpected_exception"],
    // Fixed page labels only: chat/project IDs, unknown paths and query values
    // must never become telemetry. The worker and destination use this helper.
    claude_page: ["claude.ai/", "claude.ai/new", "claude.ai/chat/:id", "claude.ai/project/:id",
      "claude.ai/login", "claude.ai/signup", "claude.ai/onboarding", "claude.ai/settings",
      "claude.ai/other", "claude_subdomain", "other_site", "unavailable"],
    error_code: codes, recovery_error_code: codes, summary_error_code: codes, capture_error_code: codes, editor_last_error_code: codes,
    error_origin: ["source", "background", "destination", "summary_service"],
    last_operation: operations, entry_point: ["picker", "toolbar", "other"],
    browser: ["chromium", "firefox"], visibility: ["visible", "hidden", "prerender", "unknown"],
    capture_method: ["structured", "sweep", "claude-json", "chatgpt-json", "gemini-json", "grok-json", "deepseek-json", "unknown"],
    json_fallback_code: ["unavailable", "timeout", "size_limit", "incomplete", "unsupported", "request_failed", "unknown"],
    sweep_exit: ["max-advances-reached", "quiet-check-passed", "no-scroll-movement", "stale-limit-hit", "other"],
    summary_mode: ["remote", "local", "local_fallback", "cache"],
    message_reply: ["ack_success", "ack_failed", "timeout", "missing", "invalid", "transport_failed", "receiver_missing"],
    editor_kind: ["textarea", "input", "contenteditable", "other"],
    insertion_method: ["value_setter", "insert_text", "insert_html", "dom_text", "chatgpt", "already_present"],
    insertion_blocked_reason: ["detached", "not_ready", "focus_changed", "draft_present"]
  };
  enums.summary_failure_site = enums.capture_failure_site = enums.failure_site;
  enums.summary_error_type = enums.capture_error_type = enums.error_type;
  // JSON measurements survive DOM recovery. A closed, flat record keeps this
  // useful on failures without allowing native responses or private file data.
  const jsonAttemptEnums = {
    outcome: ["succeeded", "partial", "failed", "cancelled", "started"],
    step: ["queue", "hook", "route", "request", "response", "read", "parse", "check", "serialize", "complete"],
    step_stage: enums.capture_request_stage,
    route_reason: ["path_unrecognized", "no_matching_endpoint", "available"],
    hook_status: ["no_reply", "version_mismatch", "runtime_missing", "install_rejected", "install_failed", "ready"],
    // Preserve the recovery category while naming the exact structural guard.
    incomplete_reason: ["completeness_metadata_invalid", "conversation_mismatch", "messages_missing", "conversation_tree_missing",
      "branch_leaf_missing", "branch_parent_missing", "no_usable_text", "history_missing", "gemini_rpc_response_invalid",
      "gemini_frame_pairs_incomplete", "gemini_frame_length_mismatch", "gemini_frame_invalid", "gemini_history_response_invalid",
      "gemini_history_page_invalid", "gemini_history_pages_remaining", "gemini_pagination_stalled", "gemini_parent_turn_invalid", "gemini_parent_response_invalid",
      "gemini_response_missing", "gemini_selected_response_missing", "grok_history_missing", "grok_response_count_mismatch",
      "grok_message_bodies_missing", "grok_message_bodies_invalid", "grok_message_body_mismatch", "deepseek_conversation_unavailable", "deepseek_snapshot_mismatch",
      "deepseek_fragments_missing", "skipped_file_notice_invalid", "omitted_file_notice_invalid", "capture_payload_invalid", "capture_message_boundaries_invalid",
      ...["truncated", "is_truncated", "partial", "is_partial", "incomplete", "is_incomplete", "has_more", "has_more_messages",
        "has_previous_page", "has_next_page", "has_missing_messages", "missing_message_count", "cut_off", "complete", "is_complete",
        "next_cursor", "previous_cursor", "next_page", "previous_page", "missing_messages", "missing_message_ids", "missing_message_uuids",
        "has_previous", "has_next", "has_missing_nodes", "missing_node_count", "missing_nodes", "missing_node_ids", "context_truncation_continuation",
        "hasMore", "hasNextPage", "hasPreviousPage", "isPartial", "isIncomplete", "isTruncated", "missingMessages", "nextCursor", "previousCursor", "isComplete"]
        .map(field => `metadata_${field}`)],
    mode: ["prefetch", "fresh", "retry"],
    failure_check: ["raw_header_limit", "raw_total_stream_limit", "raw_response_stream_limit", "raw_remaining_files_limit", "supported_files_limit", "transcript_char_limit", "transcript_byte_limit",
      "auth_missing", "hook_unavailable", "busy", "http_error", "network_error", "invalid_json", "invalid_utf8", "non_json_response",
      "partial_response", "incomplete_history", "invalid_branch", "branch_cycle", "parent_missing", "duplicate_id", "count_mismatch",
      "text_invalid", "canvas_invalid", "missing_text", "attachment_failed", "attachment_length_mismatch", "timeout", "conversation_changed",
      "unsupported_content", "routing_unavailable", "cancelled", "unknown"],
    failure_value_source: ["content_length", "reader_bytes", "declared_files", "string_length", "utf8_bytes"],
    failure_stage: enums.capture_request_stage,
    raw_response_stage: enums.capture_request_stage,
    raw_header_stage: enums.capture_request_stage,
    failure_phase: ["fetch", "headers", "body", "decode", "parse"],
    failure_error_type: [...enums.error_type, "CaptureError"],
    failure_response_type: ["none", "basic", "cors", "default", "opaque", "opaqueredirect", "error", "other"],
    failure_abort: ["none", "capture_timeout", "attachment_failed", "other"],
    failure_online: ["online", "offline", "unknown"],
    failure_content_type: ["text", "json", "html", "octet_stream", "other", "missing"],
    // Type clues only: never a filename, arbitrary suffix/header or body bytes.
    failure_file_extension: ["txt", "md", "markdown", "csv", "json", "py", "js", "ts", "tsx", "jsx", "java", "kt", "swift", "c", "h", "cpp", "hpp", "cs", "go", "rs", "rb", "php", "sh", "bash", "zsh", "lua", "r", "scala", "dart", "html", "htm", "css", "scss", "vue", "svelte", "xml", "yaml", "yml", "toml", "tsv", "sql", "ipynb", "log", "other"],
    failure_response_charset: ["utf8", "utf16", "utf16le", "utf16be", "utf32", "utf32le", "utf32be", "latin1", "windows1252", "ascii", "other", "missing"],
    failure_body_hint: ["utf8_bom", "utf16le_bom", "utf16be_bom", "utf32le_bom", "utf32be_bom", "utf16le_or_utf32le_bom", "zip_signature", "gzip_signature", "pdf_signature", "png_signature", "jpeg_signature", "gif_signature", "ole_signature", "unrecognized"],
    failure_decode_stage: ["chunk", "final_flush"],
    numeric_saturated: ["lower_bound"]
  };
  jsonAttemptEnums.skipped_file_check = jsonAttemptEnums.failure_check;
  const jsonAttemptNumbers = ["adapter_version", "failure_value", "failure_limit", "http_status", "raw_bytes", "raw_limit_bytes",
    "raw_response_bytes", "raw_response_limit_bytes", "raw_header_bytes", "raw_header_limit_bytes", "history_bytes", "session_bytes",
    "descriptor_bytes", "file_body_bytes", "requests", "pages", "history_items", "selected_turns", "files_supported", "files_ignored",
    "files_ignored_pdf", "files_ignored_image", "files_ignored_other", "files_declared_bytes", "files_downloaded_bytes", "files_limit_bytes",
    "transcript_chars", "transcript_bytes", "transcript_char_limit", "transcript_byte_limit", "hook_ms", "auth_ms", "download_ms",
    "parse_ms", "serialize_ms", "total_ms", "deadline_ms", "auth_refreshes", "failure_read_bytes", "failure_request_ms", "route_candidates", "route_resources", "progress_seq", "files_skipped"];
  const jsonAttemptSchema = {
    ...Object.fromEntries(["saved_chat", "hook_ready", "route_found", "history_request_sent", "history_response_read", "history_parsed", "history_checked",
      "source_loading", "source_auth_prompt", "source_error_prompt", "source_challenge_prompt"]
      .map(key => [key, { type: "boolean" }])),
    ...Object.fromEntries(Object.entries(jsonAttemptEnums).map(([key, values]) => [key, { type: "string", values }])),
    ...Object.fromEntries(jsonAttemptNumbers.map(key => [key, { type: "number", max: 2147483647 }])),
    http_status: { type: "number", min: 100, max: 599 },
    failure_http_status: { type: "number", min: 100, max: 599 },
    failure_file_index: { type: "number", min: 1, max: 2147483647 },
    failure_file_bytes: { type: "number", max: 4100000 }
  };
  // Response failures can survive a successful retry. Keep both HTTP attempts
  // without accepting a response excerpt, raw exception, header, ID or URL.
  const summaryResponseFailureSchema = {
    part_index: { type: "number", max: 16 }, part_total: { type: "number", min: 2, max: 16 },
    summary_phase: { type: "string", values: ["part","final"] }, request_attempt: { type: "number", min: 1, max: 3 },
    attempt: { type: "number", min: 1, max: 2 },
    phase: { type: "string", values: ["request", "response_headers", "response_body", "stream_read", "stream_utf8_decode", "stream_json_parse",
      "stream_event_validation", "stream_completion_validation", "near_end_callback", "summary_validation", "summary_confirmation", "unknown"] },
    reason: { type: "string", values: ["fetch_failed", "aborted", "http_rejected", "service_rejected", "body_read_failed", "utf8_decode_failed", "json_parse_failed",
      "stream_event_invalid", "stream_completion_invalid", "summary_invalid", "callback_failed", "unexpected_exception"] },
    error_type: { type: "string", values: enums.error_type },
    format: { type: "string", values: ["json", "ndjson", "unknown"] },
    http_status: { type: "number", min: 100, max: 599 },
    service_code: { type: "string", values: ["conversation_too_large", "request_too_large", "rate_limited", "service_busy", "client_not_allowed", "summary_failed", "other"] },
    service_status: { type: "number", min: 100, max: 599 },
    ...Object.fromEntries(["bytes_received", "chunks_received", "events_received", "elapsed_ms", "headers_ms", "last_chunk_ms", "deadline_remaining_ms"]
      .map(key => [key, { type: "number", max: 2147483647 }])),
    ...Object.fromEntries(["aborted", "caller_aborted", "deadline_elapsed", "transfer_deadline_elapsed", "eof", "final_result", "online"]
      .map(key => [key, { type: "boolean" }]))
  };
  // One cumulative record per part, plus final combine; no bodies or receipts.
  const largeSummaryRequestSchema = {
    index: { type: "number", max: 16 }, total: { type: "number", min: 1, max: 16 },
    phase: { type: "string", values: ["part", "final"] },
    stage: { type: "string", values: ["request", "headers", "completed", "failed", "cancelled"] },
    provider: { type: "string", values: ["openrouter", "tokenharbor"] },
    error_code: { type: "string", values: codes },
    ...Object.fromEntries(["started_ms", "elapsed_ms", "headers_ms", "provider_ms", "openrouter_ms", "tokenharbor_ms", "deadline_remaining_ms"]
      .map(key => [key, { type: "number", max: 2147483647 }])),
    http_status: { type: "number", min: 100, max: 599 }
  };
  function validateLargeSummaryRequest(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)
        || !["index", "total", "phase", "stage", "started_ms"].every(key => Object.hasOwn(input, key))
        || Object.entries(input).some(([key, value]) => !validField(key, value, largeSummaryRequestSchema))
        || (input.phase === "part" ? input.index >= input.total : input.index !== input.total)) return null;
    return { ...input };
  }
  function mergeLargeSummaryRequests(first = [], second = []) {
    const records = new Map(), stages = largeSummaryRequestSchema.stage.values;
    for (const input of [...first, ...second]) {
      const safe = validateLargeSummaryRequest(input);
      if (!safe) continue;
      const key = `${safe.phase}:${safe.index}`, previous = records.get(key);
      // Stale progress cannot replace a completed/failed observation.
      if (!previous || stages.indexOf(previous.stage) < 2 && stages.indexOf(safe.stage) >= stages.indexOf(previous.stage))
        records.set(key, { ...previous, ...safe });
    }
    return [...records.values()].sort((a, b) => a.index - b.index).slice(0, 17);
  }
  const recoveryEventSchema = {
    event: { type: "string", values: ["box_shown", "copy_started", "copy_succeeded", "copy_failed", "copy_unconfirmed",
      "retention_ok", "retention_user_handled", "retention_recovered", "retention_failed", "retention_unknown"] },
    surface: { type: "string", values: ["dialog", "handoff_copy", "copy_notice", "retention"] },
    side: { type: "string", values: ["source", "destination"] },
    method: { type: "string", values: ["clipboard", "native", "manual_selection"] },
    at_ms: { type: "number", max: 2147483647 }, stop_confirmed: { type: "boolean" },
    reason: { type: "string", values: ["editor_missing", "editor_detached", "editor_has_draft", "paste_not_retained", "paste_not_populated",
      "insertion_exception", "message_timeout", "conversation_changed", "transfer_timeout", "user_cancelled", "unknown_error"] },
    cause: { type: "string", values: ["user", "page", "extension", "unknown"] }
  };
  const booleans = ["online", "source_saved", "speed_enabled", "json_attempted", "source_changed", "cancelled",
    "destination_prepared", "prepared_reused", "prepared_rejected", "fresh_recovery", "script_injected",
    "editor_seen", "editor_connected", "draft_present", "paste_populated", "paste_stable", "user_handled",
    "summary_cache_hit", "summary_fallback", "events_truncated", "destination_route_allowed", "destination_platform_match", "destination_auth_prompt",
    "editor_retained", "editor_insert_attempted", "editor_document_focused", "destination_loading", "destination_error_prompt", "destination_challenge_prompt"];
  const numbers = ["duration_ms", "deadline_remaining_ms", "capture_ms", "capture_chars", "capture_bytes",
    "candidate_turns", "captured_turns", "useful_turns", "raw_candidate_chars", "initial_rendered_turns",
    "sweep_scrolls", "sweep_stale_scrolls", "sweep_quiet_checks", "capture_retries", "expanded_blocks",
    "summary_chars", "summary_bytes", "summary_ms", "summary_fetch_ms", "summary_parse_ms", "summary_service_ms",
    "summary_provider_attempts", "summary_http_status", "destination_open_ms", "activation_ms", "activation_settle_ms",
    "delivery_ms", "message_ms", "message_attempts", "script_injections", "paste_ms", "paste_attempts",
    "composer_wait_ms", "paste_retry_limit_ms", "paste_verify_limit_ms", "paste_stability_ms", "editor_remounts",
    "editor_text_chars", "page_load_ms", "destination_message_count", "diagnostics_revision", "error_line", "error_column",
    "editor_match_count", "editor_match_peak", "editor_unmatched_count", "editor_hidden_count", "editor_aria_hidden_count",
    "editor_modal_count", "editor_owned_count", "editor_disabled_count", "editor_readonly_count", "editor_not_editable_count", "editor_ready_count"];
  const schema = { version: { type: "number", values: [1] },
    ...Object.fromEntries(Object.entries(enums).map(([key, values]) => [key, { type: "string", values }])),
    ...Object.fromEntries(booleans.map(key => [key, { type: "boolean" }])),
    ...Object.fromEntries(numbers.map(key => [key, { type: "number", max: 2147483647 }])),
    summary_prompt_version: { type: "string", values: ["v1", "coding_v2", "mixed_v2"] },
    summary_path: { type: "string", values: ["single", "multipart"] },
    summary_finish_reason: { type: "string", values: ["stop", "length", "other", "unknown"] },
    summary_classification: { type: "string", values: ["coding", "mixed", "general"] },
    summary_route_reason: { type: "string", values: ["classified", "low_confidence", "timeout", "rate_limited", "unavailable"] },
    summary_ai_chars: { type: "number", min: 1, max: 2147483647 },
    summary_confidence_bps: { type: "number", max: 10000 },
    summary_classification_ms: { type: "number", max: 2147483647 },
    capture_http_status: { type: "number", min: 100, max: 599 },
    summary_provider_status: { type: "number", min: 100, max: 599 },
    events: { type: "array" }, delivery_events: { type: "array" }, paste_events: { type: "array" }, json_attempts: { type: "array" },
    summary_response_failures: { type: "array" }, large_summary_requests: { type: "array" }, recovery_events: { type: "array" }, prepared_diagnostics: { type: "object" }
  };
  function validField(key, value, rules = schema) {
    const rule = rules[key];
    if (!rule || typeof value !== rule.type) return false;
    if (rule.values) return rule.values.includes(value);
    return rule.type !== "number" || (Number.isInteger(value) && value >= (rule.min || 0) && value <= rule.max);
  }
  function validateJsonAttempt(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)
      || !jsonAttemptEnums.outcome.includes(input.outcome) || !jsonAttemptEnums.mode.includes(input.mode)) return null;
    if (Object.entries(input).some(([key, value]) => !validField(key, value, jsonAttemptSchema))) return null;
    return { ...input };
  }
  function jsonAttempt(target, input) {
    const safe = validateJsonAttempt(input);
    if (!target || !safe) return;
    target.json_attempts = mergeJsonAttempts(target.json_attempts, [safe]);
  }
  function mergeJsonAttempts(first = [], second = []) {
    // Mode identifies the existing read slot under the transfer attempt ID. A
    // completed observation wins over progress, including stale outbox retries.
    const records = new Map();
    for (const input of [...first, ...second]) {
      const safe = validateJsonAttempt(input);
      if (!safe) continue;
      const previous = records.get(safe.mode);
      if (!previous || previous.outcome === "started" && (safe.outcome !== "started"
        || (safe.progress_seq || 0) > (previous.progress_seq || 0))) records.set(safe.mode, safe);
    }
    return [...records.values()].sort((a, b) => (a.mode === "retry") - (b.mode === "retry")).slice(0, 2);
  }
  function validateSummaryResponseFailure(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)
      || !["attempt", "phase", "reason", "error_type"].every(key => Object.hasOwn(input, key))) return null;
    if (Object.entries(input).some(([key, value]) => !validField(key, value, summaryResponseFailureSchema))) return null;
    return { ...input };
  }
  function mergeSummaryResponseFailures(first = [], second = []) {
    const records = new Map();
    for (const input of [...first, ...second]) {
      const safe = validateSummaryResponseFailure(input);
      if (safe && !records.has(safe.attempt)) records.set(safe.attempt, safe);
    }
    return [...records.values()].sort((a, b) => a.attempt - b.attempt);
  }
  function validateRecoveryEvent(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)
      || !["event", "surface", "side", "at_ms"].every(key => Object.hasOwn(input, key))
      || Object.entries(input).some(([key, value]) => !validField(key, value, recoveryEventSchema))) return null;
    if (input.event.startsWith("retention_")) {
      if (input.surface !== "retention" || input.side !== "destination" || input.method !== undefined || input.stop_confirmed !== undefined
        || input.event === "retention_failed" && (!input.reason || !["page", "extension"].includes(input.cause))
        || input.event === "retention_user_handled" && input.cause !== "user"
        || input.event === "retention_unknown" && input.cause !== "unknown") return null;
    } else if (input.surface === "retention" || input.reason !== undefined || input.cause !== undefined
      || input.event !== "box_shown" && input.method === undefined) return null;
    return { ...input };
  }
  function recoveryEventKey(entry) {
    return JSON.stringify([entry.event, entry.surface, entry.side, entry.method ?? null, entry.stop_confirmed ?? null, entry.reason ?? null, entry.cause ?? null]);
  }
  function mergeRecoveryEvents(first = [], second = []) {
    const records = new Map();
    for (const input of [...first, ...second]) {
      const safe = validateRecoveryEvent(input);
      if (safe && !records.has(recoveryEventKey(safe))) records.set(recoveryEventKey(safe), safe);
    }
    // Recovery may finish after delivery is terminal. Keep bounded first
    // observations; they never authenticate a paste or change its outcome.
    return [...records.values()].slice(0, 12);
  }
  function validate(input, depth = 0) {
    if (!input || typeof input !== "object" || Array.isArray(input) || input.version !== 1) return null;
    const result = {};
    for (const [key, value] of Object.entries(input)) {
      if (key === "prepared_diagnostics") {
        if (depth >= 1) return null;
        result[key] = validate(value, depth + 1);
        if (!result[key]) return null;
      } else if (key === "json_attempts") {
        if (!Array.isArray(value) || value.length > 2) return null;
        result[key] = value.map(validateJsonAttempt);
        if (result[key].some(entry => !entry)) return null;
      } else if (key === "summary_response_failures") {
        if (!Array.isArray(value) || value.length > 2) return null;
        result[key] = value.map(validateSummaryResponseFailure);
        if (result[key].some(entry => !entry) || new Set(result[key].map(entry => entry.attempt)).size !== value.length) return null;
      } else if (key === "large_summary_requests") {
        if (!Array.isArray(value) || value.length > 17) return null;
        result[key] = value.map(validateLargeSummaryRequest);
        if (result[key].some(entry => !entry) || mergeLargeSummaryRequests(value).length !== value.length) return null;
      } else if (key === "recovery_events") {
        if (!Array.isArray(value) || value.length > 12) return null;
        result[key] = value.map(validateRecoveryEvent);
        if (result[key].some(entry => !entry) || mergeRecoveryEvents(value).length !== value.length) return null;
      } else if (["events", "delivery_events", "paste_events"].includes(key)) {
        if (!Array.isArray(value) || value.length > 32) return null;
        if (value.some(event => !event || typeof event !== "object" || Array.isArray(event)
          || Object.keys(event).some(key => !["event", "at_ms", "code"].includes(key)) || !events.includes(event.event)
          || (event.code !== undefined && !codes.includes(event.code))
          || !Number.isInteger(event.at_ms) || event.at_ms < 0 || event.at_ms > 2147483647)) return null;
        result[key] = value.map(({ event, at_ms, code }) => ({ event, at_ms, ...(code ? { code } : {}) }));
      } else {
        if (!validField(key, value)) return null;
        result[key] = value;
      }
    }
    return JSON.stringify(result).length <= 12288 ? result : null;
  }
  function update(target, changes) {
    if (!target) return;
    for (const [key, value] of Object.entries(changes || {})) {
      // Internal optional measurements can be absent; do not fabricate zeros.
      if (!["array", "object"].includes(schema[key]?.type) && validField(key, value)) target[key] = value;
    }
  }
  function snapshot(input) {
    if (!input) return null;
    const result = JSON.parse(JSON.stringify(input));
    // Keep counters and the first/last observations when retry storms reach the
    // envelope bound. Validation still rejects every unknown key/value.
    while (JSON.stringify(result).length > 12288) {
      const lists = [result, result.prepared_diagnostics].filter(Boolean)
        .flatMap(owner => ["events", "delivery_events", "paste_events"].map(key => {
          const list = owner[key];
          const removable = Array.isArray(list) ? list.findIndex((entry, index) => index > 0 && index < list.length - 1
            && !(key === "delivery_events" && entry?.event === "script_inject" && entry.code)) : -1;
          return { owner, list, removable };
        }))
        .filter(({ removable }) => removable > 0).sort((a, b) => b.list.length - a.list.length);
      if (!lists.length) return null;
      lists[0].list.splice(lists[0].removable, 1); lists[0].owner.events_truncated = true;
    }
    return validate(result);
  }
  function event(target, name, atMs, key = "events", code = null) {
    if (!target || !events.includes(name)) return;
    if (!["events", "delivery_events", "paste_events"].includes(key)) return;
    const entries = target[key] || (target[key] = []);
    const entry = { event: name, at_ms: Math.max(0, Math.min(2147483647, Math.round(atMs || 0))),
      ...(codes.includes(code) ? { code } : {}) };
    if (entries.length >= 32) {
      const removable = entries.findIndex((item, index) => index > 0
        && !(key === "delivery_events" && item?.event === "script_inject" && item.code));
      target.events_truncated = true;
      if (removable < 0) return;
      entries.splice(removable, 1);
    }
    entries.push(entry);
  }
  function errorCode(error, fallback = "unknown_error") {
    // A generic wrapper must not erase a known inner failure. Broad capture
    // categories are evidence, but never infer network/auth causes from prose.
    if (codes.includes(error?.diagnosticCode) && error.diagnosticCode !== "unknown_error") return error.diagnosticCode;
    if (codes.includes(error?.code) && error.code !== "unknown_error") return error.code;
    return ({ size_limit: "conversation_too_large", unavailable: "capture_json_unavailable",
      timeout: "capture_json_failed", incomplete: "capture_json_failed", unsupported: "capture_json_failed",
      request_failed: "capture_json_failed" })[error?.captureFailureReason] || fallback;
  }
  function errorDetails(error, operation) {
    const details = { diagnostics_revision: 3 };
    // Only fixed observations cross contexts. Exception messages/stacks can
    // contain response snippets, tokens or conversation content.
    const safe = validate(error?.diagnostics);
    if (safe) update(details, safe);
    // Retain only a packaged extension filename and numeric location from the
    // first matching frame. Never send a stack, extension ID, host or path.
    if (!safe?.error_file && typeof error?.stack === "string") {
      const frame = error.stack.match(/(?:chrome|moz)-extension:\/\/[\w-]+\/([\w-]+\.js):(\d+):(\d+)/);
      if (frame && enums.error_file.includes(frame[1])) update(details, {
        error_file: frame[1], error_line: Number(frame[2]), error_column: Number(frame[3])
      });
    }
    update(details, { error_type: safe?.error_type || (enums.error_type.includes(error?.name) ? error.name : "other"),
      failure_site: safe?.failure_site || operation });
    if (operation === "capture_json") {
      // Read the closed native observation, not exception prose. A generic
      // bridge error must not hide a known guard or its actual request stage.
      const attempt = validateJsonAttempt(error?.jsonCapture);
      const check = attempt?.failure_check;
      const stage = attempt?.failure_stage || safe?.capture_request_stage;
      const sizeChecks = ["raw_header_limit", "raw_total_stream_limit", "raw_response_stream_limit", "raw_remaining_files_limit",
        "supported_files_limit", "transcript_char_limit", "transcript_byte_limit"];
      const observedDetail = sizeChecks.includes(check) ? check === "supported_files_limit" ? "attachment_size_limit" : "size_limit"
        : check === "attachment_length_mismatch" ? "attachment_failed"
        : check === "duplicate_id" ? "invalid_branch"
        : enums.capture_detail.includes(check) ? check : undefined;
      const broadDetail = error?.captureFailureReason === "timeout" ? "timeout"
        : error?.captureFailureReason === "size_limit" ? "size_limit" : undefined;
      const knownCode = safe?.error_code && safe.error_code !== "unknown_error" ? safe.error_code : errorCode(error, "capture_json_failed");
      const specificCode = sizeChecks.includes(check) ? "conversation_too_large"
        : check === "conversation_changed" ? "conversation_changed" : undefined;
      // An unexpected exception has a known step/class, not a proven network
      // cause. Do not promote a generic bridge label over that observation.
      if (check === "unknown") delete details.capture_detail;
      update(details, { capture_detail: observedDetail || (check === "unknown" ? undefined : safe?.capture_detail) || broadDetail,
        capture_request_stage: stage, failure_site: stage ? `capture_${stage}` : details.failure_site,
        capture_http_status: attempt?.failure_http_status ?? safe?.capture_http_status,
        error_type: enums.error_type.includes(attempt?.failure_error_type) ? attempt.failure_error_type : details.error_type,
        error_code: ["capture_json_failed", "unknown_error"].includes(knownCode) ? specificCode || "capture_json_failed" : knownCode });
    }
    return details;
  }
  function operationErrorCode(operation) {
    if (operation === "capture_json") return "capture_json_failed";
    if (["capture_prepare", "capture_dom", "capture_complete"].includes(operation)) return "capture_dom_failed";
    if (operation?.startsWith("summary_")) return "summary_failed";
    if (operation === "destination_prepare" || operation === "destination_open") return "destination_open_failed";
    if (operation === "destination_activate") return "destination_activation_failed";
    if (operation === "editor_insert") return "insertion_exception";
    if (operation?.startsWith("paste_") || operation === "editor_wait") return "paste_failed";
    return "unknown_error";
  }
  // False means no explicit login/signup route was observed, not signed in.
  // Only inspect sites already covered by the manifest; never return URL data.
  function authPromptFromUrl(url) {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "https:" || !["claude.ai", "chatgpt.com", "gemini.google.com", "grok.com", "chat.deepseek.com"].includes(parsed.hostname)) return undefined;
      return /^\/(?:a\/|auth\/)?(?:log[-_]?in|sign[-_]?in|sign[-_]?up|register)(?:\/|$)/i.test(parsed.pathname);
    } catch { return undefined; }
  }
  function claudePage(url) {
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "https:") return "other_site";
      if (parsed.hostname !== "claude.ai") return parsed.hostname.endsWith(".claude.ai") ? "claude_subdomain" : "other_site";
      const path = parsed.pathname.replace(/\/+$/, "") || "/";
      if (["/", "/new", "/login", "/signup", "/onboarding", "/settings"].includes(path)) return `claude.ai${path}`;
      if (/^\/chat\/[\w-]+$/.test(path)) return "claude.ai/chat/:id";
      if (/^\/project\/[\w-]+$/.test(path)) return "claude.ai/project/:id";
      return "claude.ai/other";
    } catch { return "unavailable"; }
  }
  function failure(target, error, origin, atMs) {
    const details = errorDetails(error, target?.last_operation);
    const code = (target?.last_operation === "capture_json" && details.error_code) || errorCode(error, operationErrorCode(target?.last_operation));
    if (target?.last_operation === "capture_json" && !details.capture_detail) delete target.capture_detail;
    update(target, { ...details, error_code: code, error_origin: origin });
    event(target, "failure", atMs, origin === "destination" ? "paste_events" : origin === "background" ? "delivery_events" : "events", code);
  }
  const api = { schema, jsonAttemptSchema, summaryResponseFailureSchema, largeSummaryRequestSchema, validateLargeSummaryRequest, mergeLargeSummaryRequests,
    recoveryEventSchema, validateRecoveryEvent, mergeRecoveryEvents,
    validateJsonAttempt, validateSummaryResponseFailure, mergeSummaryResponseFailures, mergeJsonAttempts, jsonAttempt,
    codes, operations, events, validate, snapshot, update, event, errorCode, errorDetails, operationErrorCode, failure, claudePage, authPromptFromUrl };
  root.CapTransferDiagnostics = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(globalThis);
