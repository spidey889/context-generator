const routing = require("../backend/summary-routing");
const PROVIDER_MAX_ATTEMPTS = 2;
// Preserve all established profiles/routing through this boundary. Larger
// inputs use only the two free gateways, once each, with independent budgets.
const LARGE_CONVERSATION_MAX_TOKENS = 10000;
const transferDiagnostics = require("../extension/transfer-diagnostics");
const SUMMARY_MODEL_CONFIG = require("../config/summary-models.json");
const { reserveFundedSummaryBudget } = require("./funded-summary-budget");
const { getHeader } = require("./request-validation");
const { readProviderStream } = require("./provider-stream");
const { createProviderFailureLog, createProviderSkipReporter } = require("./provider-failure-log");
const { createSummaryRequestTrace } = require("../backend/summary-request-log");
const { retryAfterMs, readSafeProviderError, safeProviderError, providerRequestId, embeddedProviderError, providerParseError } = require("../lib/provider-error-diagnostics");
const {
  SUMMARY_PROMPT_CACHE_VERSION,
  CONTEXT_CARRY_BOX_HEADER,
  DESTINATION_CONFIRMATION_INSTRUCTION,
  getSummarySystemPrompt,
  getContextCarryTemplate
} = require("./summary-prompt");
const {
  LEGACY_MAX_CONVERSATION_CHARS,
  MAX_CONVERSATION_CHARS,
  applyCorsHeaders,
  isValidPreflightRequest,
  isTrustedExtensionRequest,
  readSummarizeRequest,
  consumeRateLimit,
  acquireRequestSlot
} = require("./request-security");
// Only verified oversized gzip uploads get the larger provider budget.
const { SINGLE_PROVIDER_MAX_BYTES: SINGLE_LARGE_PROVIDER_MAX_BYTES, COMPRESSED_PROVIDER_MAX_BYTES, LARGE_CONVERSATION_THRESHOLD } = require("../extension/summary-request-limits");
const PROVIDER_RETRY_INTERVAL_MS = 450;
const PROVIDER_ATTEMPT_TIMEOUT_MS = 90000;
const EXPANDED_SINGLE_OPENROUTER_TIMEOUT_MS = 120000;
const PROVIDER_FIRST_ANSWER_TIMEOUT_MS = 30000;
const SUMMARY_HEARTBEAT_INTERVAL_MS = 15000;
const SUMMARY_HEARTBEAT_CHUNK = `\n${" ".repeat(2048)}\n`;
const [GEMINI_PRIMARY_MODEL, FLASH_LITE_FALLBACK_MODEL] = SUMMARY_MODEL_CONFIG.summary.gemini;
const GEMINI_RACE_MODEL = SUMMARY_MODEL_CONFIG.summary.geminiRaceAlternate;
const GEMINI_GENERATE_CONTENT_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/models";
const MISTRAL_CHAT_COMPLETIONS_URL = "https://api.mistral.ai/v1/chat/completions";
const LOCAL_DIRECT_MODEL = "local-direct";
const MISTRAL_PRIMARY_MODEL = SUMMARY_MODEL_CONFIG.summary.mistral;
const REMOTE_CHAIN_BUDGET_MS = 270000;
const OPENROUTER_CHAT_COMPLETIONS_URL = "https://openrouter.ai/api/v1/chat/completions";
// Owner-controlled code switch. Keep the key in server environment variables;
// changing this flag never adds a picker/settings control or a paid route.
const TOKENHARBOR_ENABLED = SUMMARY_MODEL_CONFIG.summary.tokenharborEnabled;
// Select the main key's first enabled model. The second key has its own pinned
// backup model; both attempts share one TokenHarbor slice, including retries.
const TOKENHARBOR_MODELS = SUMMARY_MODEL_CONFIG.summary.tokenharbor;
const TOKENHARBOR_BACKUP_MODEL = SUMMARY_MODEL_CONFIG.summary.tokenharborBackup;
const TOKENHARBOR_CHAT_COMPLETIONS_URL = "https://tokenharbor.ai/v1/chat/completions";
const OPENROUTER_PRIMARY_SLICE_MS = 45000;
const TOKENHARBOR_SHARED_SLICE_MS = 45000;
// Model IDs and model-specific quirks live together; swapping a route must not
// accidentally carry the previous model's reasoning or data-policy exception.
const OPENROUTER_MODELS = SUMMARY_MODEL_CONFIG.summary.openrouter;
function getModelSettings(provider, model) {
  return SUMMARY_MODEL_CONFIG.models.find(entry => entry.provider === provider && entry.id === model) || {};
}
const SUMMARY_PROVIDERS = {
  tokenharbor: {
    id: "tokenharbor",
    label: "TokenHarbor",
    url: TOKENHARBOR_CHAT_COMPLETIONS_URL
  },
  openrouter: {
    id: "openrouter",
    label: "OpenRouter",
    url: OPENROUTER_CHAT_COMPLETIONS_URL
  },
  gemini: {
    id: "gemini",
    label: "Gemini",
    url: GEMINI_GENERATE_CONTENT_BASE_URL
  },
  mistral: {
    id: "mistral",
    label: "Mistral",
    url: MISTRAL_CHAT_COMPLETIONS_URL
  }
};
// Transcript length controls the output allowance, not how many facts exist.
// Shared hints avoid biographies, invented work and padding in sparse long chats.
const GENERATED_SUMMARY_HINTS = {
  who: "Explicit user identity, role or preferences only; None if not stated",
  doing: "The stated task and purpose; no inferred responsibilities or requirements",
  left: "Latest user request and stopping state; distinguish implementation, testing and deployment status",
  decisions: "Only accepted or user-made choices and stated reasons; distinguish approval from implementation; None if none stated",
  questions: "Only explicitly unresolved questions or choices, with every competing option; None if none stated",
  context: "Essential current work product/evidence, useful artifact pointers, reported facts, verbatim constraints, labelled rejections and relevant failed attempts with observed results"
};
const SUMMARY_PROFILES = [
  {
    id: "tiny",
    maxInputChars: 1200,
    targetWords: 120,
    minWords: 0,
    maxTokens: 0,
    directCarry: true,
    templateHints: {
      who: "1 short line: user/project only if present",
      doing: "2-3 lines: the immediate task and why it matters",
      left: "1-2 lines: exact stopping point",
      decisions: "0-3 bullets: only real decisions",
      questions: "Only unresolved items explicitly stated; missing details do not create questions. None if none stated",
      context: "2-4 dense bullets: exact details worth carrying"
    }
  },
  {
    id: "small",
    maxInputChars: 8000,
    targetWords: 350,
    minWords: 0,
    maxTokens: 1000,
    templateHints: GENERATED_SUMMARY_HINTS
  },
  {
    id: "medium",
    maxInputChars: 60000,
    targetWords: 700,
    minWords: 0,
    maxTokens: 1900,
    templateHints: GENERATED_SUMMARY_HINTS
  },
  {
    id: "large",
    maxInputChars: 210000,
    targetWords: 1200,
    minWords: 1100,
    maxTokens: 4200,
    templateHints: GENERATED_SUMMARY_HINTS
  },
  {
    id: "extra-large",
    maxInputChars: Infinity,
    targetWords: 1800,
    minWords: 1600,
    maxTokens: 7000,
    templateHints: GENERATED_SUMMARY_HINTS
  }
];
const CONTEXT_CARRY_HEADER_PATTERN = /(?:^|\n)\s*(?:#{1,6}\s*)?(?:\*\*)?CONTEXT\s+CARRY\s*(?:—|–|-|--)\s*READY\s+TO\s+PASTE(?:\*\*)?\s*:?\s*/i;
const GEMINI_PROFILE_GENERATION_BUDGETS = {
  small: { summaryTokens: 1500, reasoningTokens: 5000 },
  medium: { summaryTokens: 3000, reasoningTokens: 6000 },
  large: { summaryTokens: 6000, reasoningTokens: 8000 },
  "extra-large": { summaryTokens: 10000, reasoningTokens: 10000 }
};
const CONTEXT_CARRY_SECTIONS = [
  { title: "WHO I AM", heading: "🧠 WHO I AM" },
  { title: "WHAT WE WERE DOING", heading: "🎯 WHAT WE WERE DOING" },
  { title: "WHERE WE LEFT OFF", heading: "📍 WHERE WE LEFT OFF" },
  { title: "DECISIONS MADE", heading: "✅ DECISIONS MADE" },
  { title: "OPEN QUESTIONS", heading: "⚠️ OPEN QUESTIONS" },
  { title: "KEY CONTEXT", heading: "📦 KEY CONTEXT" },
  { title: "NEXT STEP", heading: "🔁 NEXT STEP" }
];
const IMPORTANT_CONTEXT_CARRY_SECTIONS = new Set([
  "WHAT WE WERE DOING",
  "WHERE WE LEFT OFF",
  "KEY CONTEXT"
]);
const SUSPICIOUS_SUMMARY_ERROR_PATTERN = /^(?:error\b|api\s+error\b|request\s+failed\b|service\s+unavailable\b|internal\s+server\s+error\b|rate\s+limit(?:ed)?\b|invalid\s+request\b|unauthorized\b|forbidden\b)/i;
const SUSPICIOUS_SUMMARY_REFUSAL_PATTERN = /^(?:i(?:'m|\s+am)\s+(?:sorry|unable)\b|i\s+(?:can't|cannot|won't)\b|sorry[, ]|as\s+an\s+ai\b)/i;

async function handler(req, res) {
  try {
    return await handleRequest(req, res, Date.now());
  } catch {
    // Before admission there may be no validated transfer to bind evidence to.
    // Avoid a bare platform 502 or reflecting an arbitrary exception message.
    if (res.destroyed || res.writableEnded) return;
    if (!res.headersSent) return res.status(500).json({ code: "summary_failed", error: "Unexpected summarization error" });
    res.end?.();
  }
}

async function handleRequest(req, res, startedAt) {
  const cors = applyCorsHeaders(req, res);

  if (req.method === "OPTIONS") {
    if (!cors.allowedOrigin || !isValidPreflightRequest(req)) {
      return res.status(403).json({ code: "origin_not_allowed", error: "Origin is not allowed" });
    }
    return res.status(204).end();
  }

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST, OPTIONS");
    return res.status(405).json({ code: "method_not_allowed", error: "Method not allowed" });
  }

  if (!isTrustedExtensionRequest(req)) {
    return res.status(403).json({
      code: "client_not_allowed",
      error: "Request is not from a supported Cap Context client"
    });
  }

  const validation = await readSummarizeRequest(req);
  if (!validation.ok) {
    return res.status(validation.status).json({ code: validation.code, error: validation.error });
  }

  // Keep the existing large-summary pause when the newer client sends a
  // full transcript instead of parts. Use a non-capacity result so it does not split.
  if ((validation.compressed || validation.conversation.length > LEGACY_MAX_CONVERSATION_CHARS) && process.env.LARGE_SUMMARY_ENABLED === "false") {
    return res.status(503).json({ code: "summary_unavailable", error: "Large summary service is unavailable" });
  }

  const rateLimit = consumeRateLimit(req);
  if (!rateLimit.allowed) {
    res.setHeader("Retry-After", String(rateLimit.retryAfterSeconds));
    return res.status(429).json({
      code: "rate_limited",
      error: "Too many summary requests. Please wait and try again."
    });
  }

  let releaseSlot, controller, onClose, responseChannel, failureLog, trace;
  try {
    failureLog = createProviderFailureLog({ attemptId: validation.telemetry?.attempt_id, telemetry: validation.telemetry });
    trace = createSummaryRequestTrace(failureLog, validation, validation.compressed ? req.body.length : validation.requestBytes, startedAt);
    require("../backend/traffic").observeSummary(req, "summary");
    releaseSlot = acquireRequestSlot();
    if (!releaseSlot) {
      res.setHeader("Retry-After", "5");
      const payload = { code: "service_busy", error: "Summary service is busy. Please try again shortly." };
      const result = res.status(503).json(payload);
      trace.result(503, payload);
      return result;
    }
    controller = new AbortController();
    // IncomingMessage.close also fires on a normally completed request BODY.
    // Only an unfinished response closing means the caller abandoned the result.
    onClose = () => { if (!res.writableEnded) controller.abort(); };
    res.once?.("close", onClose);
    if (res.destroyed || req.aborted) controller.abort();
    const accept = getHeader(req, "accept");
    const acceptsBoundModels = accept.split(",").some(range => {
      const [media, ...params] = range.split(";").map(value => value.trim().toLowerCase());
      return ["application/x-ndjson", "application/json"].includes(media) && params.includes("cap-bound-models=1");
    });
    responseChannel = createLongSummaryResponse(res, { stream: accept.includes("application/x-ndjson") });
    const requestContext = {
      signal: controller.signal,
      routeTicket: accept.includes("cap-route=") ? routing.readTicket(accept, validation.conversation.length, process.env.TELEMETRY_SIGNING_KEY) || routing.fallback() : null,
      onRoute(route) {
        const ticket = routing.ticket(route, validation.conversation.length, process.env.TELEMETRY_SIGNING_KEY);
        if (ticket && !res.headersSent) res.setHeader("X-Cap-Summary-Route", ticket);
      },
      // Older workers expect their original recovery response through 2M.
      networkParts: validation.conversation.length > 1000000 && /;\s*cap-network-parts=1(?:\s*[,;]|$)/i.test(accept),
      // Live requests include old extensions. Only an isolated preview still
      // needs its explicit pilot setting AND an endpoint-bound worker.
      geminiRaceEnabled: process.env.VERCEL_ENV !== "preview"
        || (process.env.GEMINI_PARALLEL_PREVIEW_ENABLED === "true" && acceptsBoundModels),
      reserveFunded: units => reserveFundedSummaryBudget(req, units, { signal: controller.signal }),
      onDelta: responseChannel.delta,
      onStart: responseChannel.reset,
      onProviderDispatch: () => trace.dispatch(),
      onStage: stage => trace.stage(stage),
      onSummaryFailure: (error, code) => trace.caught(error, code)
    };
    requestContext.onProviderFailure = observation => failureLog.record(observation);
    const sendWithFailureLog = responseChannel.send;
    responseChannel.send = async (status, payload) => {
      await failureLog.flush();
      return sendWithFailureLog(status, payload);
    };
    const send = responseChannel.send;
    responseChannel.send = async (status, payload) => {
      if (controller.signal.aborted) return;
      trace.stage("response");
      if (status === 200 && payload.summary) {
        const model = payload.timing.model;
        const legacyHydrogen = model === GEMINI_RACE_MODEL && !acceptsBoundModels;
        if (validation.telemetry) {
          const { createSummaryProof } = await import("../supabase/functions/_shared/summary-proof.mjs");
          const secret = process.env.TELEMETRY_SIGNING_KEY;
          const proof = await createSummaryProof(validation.telemetry, secret);
          if (proof) {
            const confirmedAt = new Date().toISOString();
            const proofV3 = await createSummaryProof({ ...validation.telemetry, summary_confirmed_at: confirmedAt, model }, secret);
            // Edge verifies the same model-bound receipt even when an older
            // worker only queues the proof/time alias, without the model field.
            payload = { ...payload, summaryProof: proof, summaryProofV2: proofV3,
              ...(!legacyHydrogen ? { summaryProofV3: proofV3 } : {}), summaryConfirmedAt: confirmedAt, summaryModel: model };
          }
        }
        if (legacyHydrogen) {
          // Store workers with a fixed model catalog reject the entire terminal
          // report for an unknown timing.model. Keep the real winner in the
          // proof without attaching a model to their queued report. Such an
          // older production outbox remains readable after they update.
          const { model: _newModel, ...legacyTiming } = payload.timing;
          payload = { ...payload, timing: legacyTiming };
        }
      }
      if (!controller.signal.aborted) {
        const result = await send(status, payload);
        trace.result(status, payload);
        return result;
      }
    };
    controller.signal.throwIfAborted();
    return await handleSummary(validation.messages ? validation.conversation.trim() : validation.conversation, responseChannel, {
      ...requestContext, messages: validation.messages, platform: validation.platform,
      sourceInputChars: validation.conversation.length, compressedUpload: validation.compressed === true
    });
  } catch (error) {
    if (!controller?.signal.aborted && !res.destroyed && !res.writableEnded) {
      trace?.caught(error, "unexpected_exception");
      const payload = { code: "summary_failed", error: "Unexpected summarization error" };
      if (responseChannel) return await responseChannel.send(500, payload);
      const result = res.status(500).json(payload);
      trace?.result(500, payload);
      return result;
    }
  } finally {
    try {
      await failureLog?.flush();
      trace?.finish(controller?.signal.aborted || req.aborted || (res.destroyed && !res.writableEnded));
    } finally {
      if (onClose) res.removeListener?.("close", onClose);
      responseChannel?.close();
      releaseSlot?.();
    }
  }
}

async function handleSummary(conversation, responseChannel, requestContext = {}) {
  const startedAt = Date.now();
  const inputChars = conversation.length;
  requestContext.onStage?.("profile");
  let summaryProfile = getSummaryProfile(conversation);

  if (summaryProfile.directCarry) {
    const modelSelection = getLocalDirectModelSelection(conversation);
    logModelSelection(modelSelection);
    const summary = buildDirectContextCarrySummary(conversation);
    const expansion = {
      attempted: false,
      used: false,
      error: null
    };

    return responseChannel.send(200, {
      summary,
      timing: {
        totalMs: Date.now() - startedAt,
        tokenharborMs: 0,
        openrouterMs: 0,
        geminiMs: 0,
        mistralMs: 0,
        providerMs: 0,
        providerPasses: 0,
        servedBy: LOCAL_DIRECT_MODEL,
        provider: LOCAL_DIRECT_MODEL,
        primaryModel: LOCAL_DIRECT_MODEL,
        ...getModelSelectionTiming(modelSelection),
        profile: summaryProfile.id,
        maxTokens: summaryProfile.maxTokens,
        targetWords: summaryProfile.targetWords,
        minWords: summaryProfile.minWords,
        summaryWordCount: countWords(summary),
        qualityFlags: [],
        validationReason: null,
        mistralPasses: 0,
        expansion,
        fallback: createFallbackMetadata(),
        modelsTried: [],
        tokenharborModelsTried: [],
        mistralModelsTried: [],
        openrouterModelsTried: [],
        inputChars,
        outputChars: summary.length,
        usage: createZeroUsage()
      }
    });
  }

  try {
    const geminiApiKey = process.env.GEMINI_API_KEY;
    // Keep the existing credential on /large-summary; switch ordinary chats only
    // after the main-account key is configured, without interrupting rollout.
    const openrouterApiKey = process.env.OPENROUTER_MAIN_API_KEY?.trim() || process.env.OPENROUTER_API_KEY;
    const mistralApiKey = process.env.MISTRAL_ENABLED === "false" ? undefined : process.env.MISTRAL_API_KEY;
    // The new whole-transcript band replaces multipart work and must retain
    // its provider opt-out. Smaller ordinary requests keep their catalog policy.
    const expandedSingle = requestContext.compressedUpload || (inputChars > LEGACY_MAX_CONVERSATION_CHARS && inputChars <= MAX_CONVERSATION_CHARS);
    const tokenharborEnabled = TOKENHARBOR_ENABLED && (!expandedSingle || process.env.TOKENHARBOR_ENABLED !== "false");
    const tokenharborApiKey = tokenharborEnabled ? process.env.TOKENHARBOR_API_KEY : undefined;
    const tokenharborBackupApiKey = tokenharborEnabled ? process.env.TOKENHARBOR_BACKUP_API_KEY : undefined;
    const modelSelection = getGeneratedModelSelection(
      conversation, Boolean(geminiApiKey), Boolean(openrouterApiKey), Boolean(mistralApiKey), Boolean(tokenharborApiKey?.trim()),
      Boolean(tokenharborBackupApiKey?.trim() && tokenharborBackupApiKey.trim() !== tokenharborApiKey?.trim()),
      canRaceGemini(conversation, requestContext), requestContext.sourceInputChars
    );
    logModelSelection(modelSelection);
    const sourceChars = requestContext.sourceInputChars ?? inputChars;
    let route;
    if (routing.eligible(sourceChars) && inputChars > LARGE_CONVERSATION_THRESHOLD) {
      requestContext.onStage?.("classification");
      route = requestContext.routeTicket || await routing.decide(
        routing.decisionSample(conversation, requestContext.messages), requestContext.signal);
      requestContext.signal?.throwIfAborted();
      requestContext.onRoute?.(route);
      summaryProfile = routing.applyRoute(summaryProfile, route, sourceChars);
    }
    requestContext.onStage?.("generation");
    const providerResult = await createSummaryWithFallback({
      conversation,
      messages: requestContext.messages,
      platform: requestContext.platform,
      profile: summaryProfile,
      geminiApiKey,
      mistralApiKey,
      openrouterApiKey,
      tokenharborApiKey,
      tokenharborBackupApiKey,
      tokenharborEnabled,
      requestContext
    });

    // These diagnostics contain only fixed flag names, validator wording, and counts.
    console.info("[Context Generator] Summary quality:", {
      qualityFlags: providerResult.qualityFlags,
      validationReason: providerResult.validationReason,
      summaryWordCount: providerResult.summaryWordCount
    });

    return responseChannel.send(200, {
      summary: providerResult.summary,
      timing: {
        totalMs: Date.now() - startedAt,
        tokenharborMs: providerResult.tokenharborMs,
        openrouterMs: providerResult.openrouterMs,
        geminiMs: providerResult.geminiMs,
        mistralMs: providerResult.mistralMs,
        providerMs: providerResult.providerMs,
        initialMs: providerResult.initialMs,
        providerPasses: providerResult.providerPasses,
        servedBy: providerResult.provider,
        provider: providerResult.provider,
        primaryModel: modelSelection.model,
        ...getModelSelectionTiming(modelSelection),
        model: providerResult.model,
        modelReason: providerResult.modelReason,
        modelsTried: providerResult.modelsTried,
        ...(providerResult.geminiRacePeer ? { geminiRacePeer: providerResult.geminiRacePeer } : {}),
        tokenharborModelsTried: providerResult.tokenharborModelsTried,
        mistralModelsTried: providerResult.mistralModelsTried,
        openrouterModelsTried: providerResult.openrouterModelsTried,
        profile: summaryProfile.id,
        maxTokens: summaryProfile.maxTokens,
        targetWords: route ? null : summaryProfile.targetWords,
        minWords: summaryProfile.minWords,
        summaryWordCount: providerResult.summaryWordCount,
        geminiPasses: providerResult.provider === SUMMARY_PROVIDERS.gemini.id ? providerResult.providerPasses : 0,
        mistralPasses: providerResult.provider === SUMMARY_PROVIDERS.mistral.id ? providerResult.providerPasses : 0,
        expansion: providerResult.expansion,
        finishReason: providerResult.finishReason,
        qualityFloorMet: providerResult.qualityFloorMet,
        qualityFlags: providerResult.qualityFlags,
        validationReason: providerResult.validationReason,
        fallback: providerResult.fallback,
        failureDiagnostics: providerResult.failureDiagnostics,
        inputChars,
        ...(route || (sourceChars >= 1_000_000 && sourceChars <= 4_000_000 ? { promptVersion: "v1" } : {})),
        outputChars: providerResult.summary.length,
        usage: providerResult.usage
      }
    });
  } catch (error) {
    if (requestContext.signal?.aborted) throw error;
    requestContext.onSummaryFailure?.(error, error?.summaryResponseCode || (error?.provider || error?.summaryFailureDetail ? "summary_failed" : "unexpected_exception"));
    console.error("[Context Generator] Summary request failed:", {
      provider: error?.provider || null,
      message: error?.publicMessage || "Unexpected summarization error",
      statusCode: error?.statusCode || 500,
      providerStatus: error?.providerStatus || null
    });
    return responseChannel.send(error.statusCode || 500, {
      code: error.summaryResponseCode || "summary_failed",
      ...(error.contextLengthExceeded === true ? { contextLengthExceeded: true } : {}),
      ...(error.retryAsParts === true ? { retryAsParts: true } : {}),
      error: error.publicMessage || "Unexpected summarization error",
      diagnostics: providerFailureDiagnostics(error)
    });
  }
}

function createLongSummaryResponse(res, options = {}) {
  const heartbeatIntervalMs = options.heartbeatIntervalMs || SUMMARY_HEARTBEAT_INTERVAL_MS;
  const heartbeatChunk = options.heartbeatChunk || SUMMARY_HEARTBEAT_CHUNK;
  const canStream = typeof res?.write === "function" && typeof res?.end === "function";
  const answerStream = options.stream === true && canStream;
  let streamStarted = false;
  let closed = false;
  let heartbeatTimer = null;

  const start = () => {
    if (!canStream || closed || res.writableEnded || res.destroyed) return false;

    if (!streamStarted) {
      // Whitespace keeps both legacy JSON and newline-delimited streams alive.
      res.statusCode = 200;
      res.setHeader("Content-Type", answerStream ? "application/x-ndjson; charset=utf-8" : "application/json; charset=utf-8");
      res.setHeader("Cache-Control", "no-store, no-transform");
      res.setHeader("X-Cap-Context-Stream", answerStream ? "answer-v1" : "heartbeat-v1");
      if (typeof res.flushHeaders === "function") res.flushHeaders();
      streamStarted = true;
    }

    return true;
  };
  const writeEvent = (type, fields = {}) => {
    if (start()) res.write(`${JSON.stringify({ type, ...fields })}\n`);
  };
  const writeHeartbeat = () => {
    if (!start()) return false;
    res.write(heartbeatChunk);
    return true;
  };

  if (canStream) {
    heartbeatTimer = setInterval(writeHeartbeat, heartbeatIntervalMs);
    if (typeof heartbeatTimer?.unref === "function") heartbeatTimer.unref();
  }

  const close = () => {
    if (closed) return;
    closed = true;
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  };

  if (typeof res?.once === "function") res.once("close", close);

  return {
    send(statusCode, payload) {
      if (answerStream) {
        writeEvent("result", { data: statusCode >= 400 ? { ...payload, ok: false, status: statusCode } : payload });
        close();
        return res.end();
      }
      close();
      if (!streamStarted) return res.status(statusCode).json(payload);

      // HTTP headers are already committed after the first heartbeat, so preserve failures in the JSON body.
      const finalPayload = statusCode >= 400
        ? { ...payload, ok: false, status: statusCode }
        : payload;
      return res.end(JSON.stringify(finalPayload));
    },
    close,
    writeHeartbeat,
    ...(answerStream ? { delta: text => writeEvent("delta", { text }), reset: () => writeEvent("reset") } : {})
  };
}

module.exports = handler;
module.exports.__test = {
  createSummaryWithProvider,
  canRotateTokenHarborKey,
  tokenHarborThrottle,
  tokenHarborNetworkRetry,
  logTokenHarborKey,
  getInitialSummaryMessages,
  getProviderRequestBody,
  createLongSummaryResponse,
  normalizeContextCarrySummary,
  validateContextCarrySummary,
  getSummaryQualityFlags,
  getSummaryContentRejectionReason,
  getMinimumValidSummaryWords,
  getProviderRequestBudgetMs,
  getEnabledOpenRouterModels,
  getConfiguredSummaryRoutes,
  getGeminiGenerationBudget,
  stripContextCarryFooter,
  countWords,
  getSummaryProfile,
  createSummaryWithFallback,
  getGeneratedModelSelection,
  getContextCarryTemplate,
  getSummarySystemPrompt
};

function getEnabledOpenRouterModels() {
  if (process.env.OPENROUTER_ENABLED === "false") return [];
  return OPENROUTER_MODELS.filter(({ enabledEnv, defaultEnabled }) => defaultEnabled
    ? process.env[enabledEnv] !== "false"
    : process.env[enabledEnv] === "true").map(({ model }) => model);
}

function getConfiguredSummaryRoutes({ geminiApiKey, mistralApiKey, openrouterApiKey, tokenharborApiKey, tokenharborBackupApiKey, tokenharborEnabled = TOKENHARBOR_ENABLED, largeInput = false, tokenharborBackupEligible = largeInput }) {
  const routes = [];
  if (openrouterApiKey) {
    for (const model of getEnabledOpenRouterModels()) {
      routes.push({ provider: SUMMARY_PROVIDERS.openrouter, model, apiKey: openrouterApiKey });
    }
  }
  const tokenharborRoute = TOKENHARBOR_MODELS.find(route => route.enabled);
  const [primaryKey, backupKey] = [tokenharborApiKey, tokenharborBackupApiKey]
    .map(key => typeof key === "string" ? key.trim() : key);
  const primaryConfigured = tokenharborEnabled && primaryKey && tokenharborRoute;
  if (primaryConfigured) {
    routes.push({ provider: SUMMARY_PROVIDERS.tokenharbor, model: tokenharborRoute.model, apiKey: primaryKey, keySlot: "primary" });
  }
  // Keep a sole configured credential available to every size. A second key
  // is reserved for large transfers; never rotate through it on small chats.
  if (tokenharborEnabled && backupKey && backupKey !== primaryKey && (tokenharborBackupEligible || !primaryConfigured)) {
    routes.push({ provider: SUMMARY_PROVIDERS.tokenharbor, model: TOKENHARBOR_BACKUP_MODEL, apiKey: backupKey, keySlot: "backup" });
  }
  if (geminiApiKey) {
    for (const model of [GEMINI_PRIMARY_MODEL, FLASH_LITE_FALLBACK_MODEL]) {
      routes.push({ provider: SUMMARY_PROVIDERS.gemini, model, apiKey: geminiApiKey });
    }
  }
  if (mistralApiKey && process.env.MISTRAL_ENABLED !== "false") {
    routes.push({ provider: SUMMARY_PROVIDERS.mistral, model: MISTRAL_PRIMARY_MODEL, apiKey: mistralApiKey });
  }
  if (largeInput) {
    // Opt-in OpenRouter models retain their normal path only.
    return [routes.find(route => route.provider.id === "openrouter" && route.model === OPENROUTER_MODELS[0].model),
      ...routes.filter(route => route.provider.id === "tokenharbor")].filter(Boolean);
  }
  return routes;
}

function canRaceGemini(conversation, context) {
  return Boolean(context.geminiRaceEnabled && GEMINI_RACE_MODEL && context.reserveFunded
    && Math.max(conversation.length, context.sourceInputChars ?? 0) <= LARGE_CONVERSATION_THRESHOLD);
}

function isContextRefusal(error) {
  return error?.upstream_message === "Context length exceeded."
    && [null, 400, 413, 422].includes(error.providerStatus);
}

function tokenHarborThrottle(error) {
  return error?.providerStatus === 429 || (error?.retry_after_ms || 0) > 0
    || ["Rate limit exceeded.", "Quota exhausted.", "Insufficient credits."].includes(error?.upstream_message)
    || error?.providerStatus === 402;
}

function canRotateTokenHarborKey(error) {
  // Retry the same model only after a genuine operational failure, not after
  // a quota, request/context capacity, safety or ambiguous permission refusal.
  if (!error || tokenHarborThrottle(error) || [400, 403, 404, 413, 422].includes(error.providerStatus)
      || ["Context length exceeded.", "Request blocked by safety policy."].includes(error.upstream_message)
      || ["invalid_request_error", "context_length_exceeded", "content_filter", "safety"].includes(error.upstream_type)
      || ["refusal_only", "safety_filter"].includes(error.failure_detail)) return false;
  return [401, 408].includes(error.providerStatus) || isRetryableProviderStatus(error.providerStatus)
    || ["AbortError", "TimeoutError"].includes(error.name) || isRetryableProviderNetworkError(error)
    || ["Authentication failed.", "Provider unavailable."].includes(error.upstream_message)
    || ["provider_invalid_json", "provider_empty", "provider_output_rejected"].includes(error.summaryFailureDetail);
}

function tokenHarborNetworkRetry(laneDeadline, stopAfterAnswer = false, canRetryNetwork) {
  // An opportunistic retry after a real network failure has no new budget.
  // Leave the existing DeepSeek 45s slice for a possible alternate credential.
  return { maxAttempts: 2, networkRetryDeadline: laneDeadline - TOKENHARBOR_SHARED_SLICE_MS, stopNetworkRetryAfterAnswer: stopAfterAnswer, canRetryNetwork };
}

function logTokenHarborKey(track, keySlot, outcome, fields = {}) {
  if (!track || !keySlot) return;
  // All callers construct fixed status/clock fields; never log an error object,
  // credential, prompt, upstream body or response text here.
  console.info("cap_context_tokenharbor_key", { ...track, key_slot: keySlot, outcome, ...fields });
}

async function createSummaryWithFallback({ conversation, messages, platform, profile, geminiApiKey, mistralApiKey, openrouterApiKey, tokenharborApiKey, tokenharborBackupApiKey, tokenharborEnabled = TOKENHARBOR_ENABLED, requestContext = {} }) {
  // Preserve the normalized-input ordinary/funded routing. Raw transcript
  // length is a separate eligibility check for the Gemini race and backup key.
  const largeInput = conversation.length > LARGE_CONVERSATION_THRESHOLD;
  const tokenharborBackupEligible = Math.max(conversation.length, requestContext.sourceInputChars ?? 0) > LARGE_CONVERSATION_THRESHOLD;
  const providerByteLimit = requestContext.compressedUpload ? COMPRESSED_PROVIDER_MAX_BYTES : SINGLE_LARGE_PROVIDER_MAX_BYTES;
  const singleLarge = requestContext.compressedUpload || (conversation.length > LEGACY_MAX_CONVERSATION_CHARS && conversation.length <= MAX_CONVERSATION_CHARS);
  const fallbackMessages = getInitialSummaryMessages(conversation, profile, { messages, platform });
  const geminiMessages = !largeInput && getInitialSummaryMessages(conversation, profile, { messages, platform, plainHeader: true });
  const routes = getConfiguredSummaryRoutes({ geminiApiKey, mistralApiKey, openrouterApiKey, tokenharborApiKey, tokenharborBackupApiKey, tokenharborEnabled, largeInput, tokenharborBackupEligible });
  let answerExposed = false;
  if (singleLarge) {
    const onDelta = requestContext.onDelta;
    const streaming = typeof onDelta === "function";
    // Check the same wrapped JSON we would send, including the extra escapes
    // from the transcript envelope and the provider's message envelope. An
    // oversize route must not be reached even after its peer fails.
    if (routes.some(({ provider, model }) => Buffer.byteLength(JSON.stringify(
      getProviderStreamingBody(provider, fallbackMessages, profile, model, streaming)
    ), "utf8") > providerByteLimit)) {
      throw Object.assign(new Error("Wrapped summary request is too large"), {
        statusCode: 413, summaryResponseCode: "request_too_large",
        publicMessage: "Conversation needs a smaller encoded request"
      });
    }
  }
  if ((singleLarge || requestContext.networkParts) && requestContext.onDelta) {
    const onDelta = requestContext.onDelta;
    requestContext = { ...requestContext, onDelta(text) {
      if (/\S/.test(text)) answerExposed = true;
      onDelta(text);
    } };
  }
  const recordSkip = createProviderSkipReporter({ onProviderFailure: requestContext.onProviderFailure, inputChars: conversation.length });
  const inventory = [
    { provider: SUMMARY_PROVIDERS.openrouter, model: OPENROUTER_MODELS[0].model, disabled: !getEnabledOpenRouterModels().length },
    { provider: SUMMARY_PROVIDERS.tokenharbor, model: TOKENHARBOR_BACKUP_MODEL, disabled: !tokenharborEnabled },
    ...(!largeInput ? [{ provider: SUMMARY_PROVIDERS.gemini, model: GEMINI_PRIMARY_MODEL },
      { provider: SUMMARY_PROVIDERS.mistral, model: MISTRAL_PRIMARY_MODEL, disabled: process.env.MISTRAL_ENABLED === "false" }] : [])
  ];
  // Report unavailable providers only when fallback reaches their place.
  const plannedRoutes = inventory.flatMap(item => {
    const configured = routes.flatMap((route, index) => route.provider.id === item.provider.id ? [{ ...route, index }] : []);
    return configured.length ? configured : [{ ...item, skipReason: item.disabled ? "disabled" : "missing_key" }];
  });
  const geminiIndex = canRaceGemini(conversation, requestContext)
    ? plannedRoutes.findIndex(route => route.provider.id === "gemini" && !route.skipReason) : -1;
  // Keep the same time allocations. The parallel model only shifts
  // diagnostic positions, so after the pair Lite has a separate route index.
  const routeOrder = (route, model = route.model) => (route.index ?? 0) + 1
    + (geminiIndex >= 0 && route.index != null
      && (route.provider.id === "mistral" || model === FLASH_LITE_FALLBACK_MODEL) ? 1 : 0);
  const skipRemaining = (start, reason) => {
    for (const route of plannedRoutes.slice(start)) {
      const skipReason = route.skipReason || reason;
      if (tokenharborBackupEligible && route.keySlot === "backup") logTokenHarborKey({}, "backup", "skipped", { reason: skipReason });
      recordSkip(route.provider.id, route.model, skipReason, routeOrder(route), tokenharborBackupEligible ? route.keySlot : undefined);
    }
  };

  const modelsTried = [];
  const tokenharborModelsTried = [];
  const mistralModelsTried = [];
  const openrouterModelsTried = [];
  const timings = { tokenharborMs: 0, openrouterMs: 0, geminiMs: 0, mistralMs: 0 };
  const unavailableProviders = new Set();
  const chainStartedAt = Date.now();
  const deadline = chainStartedAt + (largeInput ? 2 * PROVIDER_ATTEMPT_TIMEOUT_MS : REMOTE_CHAIN_BUDGET_MS);
  const sharedFreeWindow = !largeInput && routes.some(route => route.provider.id === "tokenharbor");
  const bothGatewaysConfigured = sharedFreeWindow && routes.some(route => route.provider.id === "openrouter");
  const freeRouteCount = routes.filter(route => ["tokenharbor", "openrouter"].includes(route.provider.id)).length;
  const freeDeadline = sharedFreeWindow ? chainStartedAt + PROVIDER_ATTEMPT_TIMEOUT_MS : null;
  const openrouterDeadline = bothGatewaysConfigured ? chainStartedAt + OPENROUTER_PRIMARY_SLICE_MS : freeDeadline;
  // TokenHarbor's clock starts only when that stage is reached. Both keys and
  // retries share it; an early OpenRouter failure cannot enlarge either stage.
  let tokenharborDeadline = null;
  const tokenharborPair = tokenharborBackupEligible && routes.filter(route => route.provider.id === "tokenharbor").length === 2;
  let tokenharborPrimaryFailure = null, contextExcludedBackup = false;
  // Through 350k, TokenHarbor and OpenRouter occupy ONE original 90s slot. Never count
  // TokenHarbor as another funded fallback or renew this window on retries.
  // With the code switch off/missing key, retain the original route budgets.
  const fallbackCount = sharedFreeWindow ? routes.length - freeRouteCount : routes.length - 1;
  const fallbackBudgetMs = fallbackCount > 0
    ? Math.min(PROVIDER_ATTEMPT_TIMEOUT_MS, Math.floor((REMOTE_CHAIN_BUDGET_MS - PROVIDER_ATTEMPT_TIMEOUT_MS) / fallbackCount))
    : PROVIDER_ATTEMPT_TIMEOUT_MS;
  let lastProviderFailure = null;
  let fundedBudgetUnavailable = false;
  // A compressed transcript can fit Vercel but exceed a gateway's raw
  // upload ceiling. TokenHarbor returns HTTP 413 without a context code.
  const uploadRefused = error => requestContext.compressedUpload && error?.providerStatus === 413;
  let contextRefusals = 0, sizeRefusals = 0, networkFailures = 0;

  let racing = false, nextRoute = 0;
  let limitedCandidate;
  const activeSince = new Map();
  async function runRoutes(start, end, context, geminiAttempt) {
    for (let plannedIndex = start; plannedIndex < end; plannedIndex++) {
      const route = plannedRoutes[plannedIndex];
      context.signal?.throwIfAborted();
      const index = route.index ?? 0;
      if (route.skipReason || unavailableProviders.has(route.provider.id)) {
        recordSkip(route.provider.id, route.model, route.skipReason || "account_unavailable", routeOrder(route));
        continue;
      }
      const { provider, apiKey } = route;
      const model = geminiAttempt?.model || route.model;
      const routeIndex = routeOrder(route, model);
      const isSecondary = tokenharborPair && route.keySlot === "backup";
      const skipBackup = (reason, receiptReason) => {
        logTokenHarborKey({}, "backup", "skipped", { reason, budget_ms: 0 });
        if (receiptReason) recordSkip(provider.id, model, receiptReason, routeIndex, "backup");
      };
      if (isSecondary && !canRotateTokenHarborKey(tokenharborPrimaryFailure)) {
        if (isContextRefusal(tokenharborPrimaryFailure) || uploadRefused(tokenharborPrimaryFailure)) contextExcludedBackup = true;
        skipBackup(contextExcludedBackup ? "context_refused" : tokenHarborThrottle(tokenharborPrimaryFailure)
          ? "provider_throttled" : "non_retryable_failure");
        continue;
      }
      const startedAt = Date.now();
      const remainingMs = deadline - startedAt;
      if (remainingMs <= 0) { skipRemaining(plannedIndex, "route_budget_exhausted"); break; }
      const extendedOpenRouter = provider.id === "openrouter"
        && conversation.length > LEGACY_MAX_CONVERSATION_CHARS && conversation.length <= MAX_CONVERSATION_CHARS;
      const attemptTimeoutMs = extendedOpenRouter ? EXPANDED_SINGLE_OPENROUTER_TIMEOUT_MS : PROVIDER_ATTEMPT_TIMEOUT_MS;
      // The single-upload NVIDIA route gets more time, not a renewed chain.
      // A silent full 120s attempt leaves at most 60s for TokenHarbor.
      let routeBudgetMs = extendedOpenRouter ? attemptTimeoutMs : index === 0 ? PROVIDER_ATTEMPT_TIMEOUT_MS : fallbackBudgetMs;
      if (largeInput && provider.id === "tokenharbor") {
        // Both keys share the first TokenHarbor attempt's existing 90-second
        // lane, even if the earlier NVIDIA attempt failed immediately.
        tokenharborDeadline ??= Math.min(deadline, startedAt + PROVIDER_ATTEMPT_TIMEOUT_MS);
        routeBudgetMs = tokenharborDeadline - startedAt;
      }
      if (sharedFreeWindow && ["tokenharbor", "openrouter"].includes(provider.id)) {
        const freeRemainingMs = freeDeadline - startedAt;
        if (freeRemainingMs <= 0) { recordSkip(provider.id, model, "route_budget_exhausted", routeIndex); continue; }
        const remainingOpenRouterRoutes = routes.slice(index).filter(item => item.provider.id === "openrouter" && !unavailableProviders.has(item.provider.id)).length;
        if (provider.id === "tokenharbor") {
          tokenharborDeadline ??= Math.min(freeDeadline, startedAt + (bothGatewaysConfigured
            ? TOKENHARBOR_SHARED_SLICE_MS : PROVIDER_ATTEMPT_TIMEOUT_MS));
          routeBudgetMs = Math.min(tokenharborDeadline - startedAt, freeRemainingMs);
        } else {
          routeBudgetMs = Math.floor(Math.min(openrouterDeadline - startedAt, freeRemainingMs)
            / Math.max(1, remainingOpenRouterRoutes));
        }
      }
      const requestBudgetMs = Math.min(context.hedgePrimary ? freeDeadline - startedAt : routeBudgetMs, remainingMs);
      if (requestBudgetMs <= 0) {
        if (isSecondary) skipBackup("route_budget_exhausted", "route_budget_exhausted");
        else recordSkip(provider.id, model, "route_budget_exhausted", routeIndex);
        continue;
      }
      // Through 2M the old primary route retains its admission rules. Never
      // send a new secondary-key attempt over the established free wire cap.
      if (isSecondary && Buffer.byteLength(JSON.stringify(getProviderStreamingBody(provider, fallbackMessages, profile, model,
        typeof context.onDelta === "function")), "utf8") > providerByteLimit) {
        skipBackup("request_too_large");
        continue;
      }
      activeSince.set(provider.id, startedAt);
      let earlierModels, failureAtDispatch;
      const markAttempt = () => {
        earlierModels = modelsTried.slice();
        failureAtDispatch = lastProviderFailure;
        modelsTried.push(model);
        if (provider.id === "tokenharbor") tokenharborModelsTried.push(model);
        if (provider.id === "openrouter") openrouterModelsTried.push(model);
        if (provider.id === "mistral") mistralModelsTried.push(model);
      };
      if (!geminiAttempt) markAttempt();
      try {
        const result = await createSummaryWithProvider({
          provider, apiKey, profile, model, requestBudgetMs,
          initialMessages: provider.id === "gemini" ? geminiMessages : fallbackMessages,
          requestContext: { ...context, requestDeadline: startedAt + requestBudgetMs,
            inputChars: conversation.length, routeIndex,
            ...(geminiAttempt ? { maxAttempts: 1, onStart() {
              markAttempt();
              if (geminiAttempt.state) geminiAttempt.state.dispatched = true;
              context.onStart?.();
            }, ...(geminiAttempt.requireComplete ? { rejectResult: candidate => /^STOP$/i.test(candidate.finishReason)
              ? null : "stream_incomplete" } : {}) } : {}),
            ...(largeInput ? { maxAttempts: 1, firstAnswerTimeoutMs: attemptTimeoutMs, attemptTimeoutMs } : {}),
            ...(tokenharborPair && route.keySlot === "primary" ? tokenHarborNetworkRetry(tokenharborDeadline, singleLarge) : {}),
            ...(isSecondary ? { maxAttempts: 1 } : {}),
            ...(singleLarge ? { allowEndpointContextError: provider.id === "openrouter", rejectResult: candidate => /^(?:length|max_tokens|max_output_tokens)$/i.test(candidate.finishReason)
              ? "large_token_limit" : null } : {}),
            ...(provider.id === "tokenharbor" ? { keySlot: route.keySlot,
              ...(tokenharborPair ? { trackKeyAttempt: {} } : {}) } : {}) }
        });
        context.signal?.throwIfAborted();
        if (geminiAttempt?.state) geminiAttempt.state.accepted = true;
        timings[`${provider.id}Ms`] += result.providerMs;
        const geminiOverlapped = geminiAttempt?.requireComplete && modelsTried.includes(GEMINI_RACE_MODEL)
          && modelsTried.includes(GEMINI_PRIMARY_MODEL);
        const modelReason = racing || geminiOverlapped ? model + " won the overlapping provider requests" : earlierModels.length
          ? `${earlierModels.join(" -> ")} failed; fell back to ${model}`
          : `${model} served as the first model in the configured chain`;
        const candidate = {
          ...result, ...timings, modelReason, modelsTried, tokenharborModelsTried, mistralModelsTried, openrouterModelsTried,
          failureDiagnostics: lastProviderFailure ? providerFailureDiagnostics(lastProviderFailure) : undefined,
          fallback: earlierModels.length ? createFallbackMetadata({
            attempted: true, used: true, servedBy: provider.id, model,
            reason: geminiOverlapped ? "First complete Gemini result"
              : racing ? "Earlier provider still pending at 45 seconds"
              : getProviderFailureReason(geminiAttempt ? failureAtDispatch : lastProviderFailure)
          }) : createFallbackMetadata()
        };
        // A useful limited answer stays available while the peer and any
        // remaining free key get their chance to finish within the same window.
        if (racing && result.qualityFlags.includes("token_limit")) {
          limitedCandidate ??= candidate;
          continue;
        }
        console.info("[Context Generator] Summary served:", { provider: provider.id, model, reason: modelReason });
        return candidate;
      } catch (error) {
        requestContext.signal?.throwIfAborted();
        if (context.signal?.aborted) return;
        if (geminiAttempt?.state) geminiAttempt.state.failed = true;
        timings[`${provider.id}Ms`] += Date.now() - startedAt;
        // Only fixed diagnostics are allowed in receipts/logs, never upstream bodies.
        lastProviderFailure = error?.publicMessage ? error : createProviderError(provider,
          error?.name === "AbortError" ? `${provider.label} request timed out` : `${provider.label} request failed`, 502, null,
          error?.code === "funded_budget_unavailable" ? "funded_budget_unavailable" : error?.name === "AbortError" ? "provider_timeout" : "provider_request_failed");
        if (requestContext.networkParts && (isRetryableProviderNetworkError(error)
            || ["AbortError", "TimeoutError"].includes(error?.name) || [408, 504].includes(error?.providerStatus))) networkFailures++;
        if (tokenharborPair && route.keySlot === "primary") tokenharborPrimaryFailure = error;
        // All OpenRouter models share this key/account. Another model cannot fix
        // rejected credentials or an exhausted credit balance. Model-specific
        // failures and 429s still retain the ordinary configured fallback order.
        if (provider.id === "openrouter" && [401, 402].includes(lastProviderFailure.providerStatus)) {
          unavailableProviders.add(provider.id);
        }
        console.error(`[Context Generator] ${model} failed:`, getProviderFailureLog(lastProviderFailure));
        if (singleLarge) {
          if (isContextRefusal(lastProviderFailure)) contextRefusals++;
          else if (uploadRefused(lastProviderFailure)) sizeRefusals++;
          // Once any answer text escaped this request, neither replace it with
          // a new gateway answer nor invite the worker to replay it as parts.
          if (answerExposed) {
            if (tokenharborPair && route.keySlot === "primary") logTokenHarborKey({}, "backup", "skipped", { reason: "answer_already_exposed", budget_ms: 0 });
            break;
          }
        }
        if (error?.code === "funded_budget_unavailable") {
          fundedBudgetUnavailable = true;
          if (geminiAttempt) {
            recordSkip(provider.id, model, "funded_budget_refused", routeIndex);
            skipRemaining(plannedIndex + 1, "funded_budget_refused");
          } else skipRemaining(plannedIndex, "funded_budget_refused");
          break;
        }
      } finally {
        activeSince.delete(provider.id);
      }
    }
  }

  // Keep opt-in multi-model rotation on its existing divided budget.
  const hedge = bothGatewaysConfigured && routes.filter(route => route.provider.id === "openrouter").length === 1;
  if (hedge) {
    const primary = new AbortController(), backup = new AbortController();
    const withSignal = controller => requestContext.signal
      ? AbortSignal.any([requestContext.signal, controller.signal]) : controller.signal;
    const hedgeAt = openrouterDeadline;
    let timer;
    const startBackup = new Promise(resolve => {
      timer = setTimeout(() => resolve(true), Math.max(0, hedgeAt - Date.now()));
    });
    const first = runRoutes(0, 1, { ...requestContext, signal: withSignal(primary),
      hedgePrimary: true, retryBefore: hedgeAt,
      // The worker uses deltas only for progress. Never mix two providers' text.
      onDelta: requestContext.onDelta && (text => { if (!racing) requestContext.onDelta(text); }) });
    let early;
    try {
      early = await Promise.race([first, startBackup]);
    } finally {
      clearTimeout(timer);
    }
    if (early !== true) {
      if (early) return early;
      nextRoute = 1;
    } else {
      racing = true;
      const second = runRoutes(1, freeRouteCount, { ...requestContext, signal: withSignal(backup), onStart: undefined,
        onDelta: requestContext.onDelta && (() => {}) });
      // A rejected answer cannot defeat a slower valid one. Both lanes share
      // the original 90s deadline and only a validated result cancels its peer.
      const winner = await Promise.race([
        first.then(result => result || second),
        second.then(result => result || first)
      ]);
      requestContext.signal?.throwIfAborted();
      if (!winner && limitedCandidate) {
        const modelReason = limitedCandidate.model + " returned useful token-limited text; neither gateway completed";
        console.info("[Context Generator] Summary served:", { provider: limitedCandidate.provider, model: limitedCandidate.model, reason: modelReason });
        return { ...limitedCandidate, ...timings, modelReason };
      }
      if (winner) {
        const primaryWon = winner.provider === "openrouter";
        (primaryWon ? backup : primary).abort();
        const other = primaryWon ? "tokenharbor" : "openrouter";
        const pendingSince = activeSince.get(other);
        winner[other + "Ms"] = timings[other + "Ms"] + (pendingSince == null ? 0 : Date.now() - pendingSince);
        return winner;
      }
      racing = false;
      nextRoute = freeRouteCount;
    }
  }
  if (geminiIndex >= nextRoute) {
    const earlierResult = await runRoutes(nextRoute, geminiIndex, requestContext);
    if (earlierResult) return earlierResult;
    const geminiStartedAt = Date.now();
    const primary = new AbortController(), backup = new AbortController();
    const flash = { model: GEMINI_PRIMARY_MODEL };
    const hydrogen = { model: GEMINI_RACE_MODEL };
    const withSignal = controller => requestContext.signal
      ? AbortSignal.any([requestContext.signal, controller.signal]) : controller.signal;
    // Keep the streaming API/watchdog, but do not publish either candidate's
    // text until it completes and is accepted. A loser never reaches the client.
    const onDelta = requestContext.onDelta && (() => {});
    const first = runRoutes(geminiIndex, geminiIndex + 1, {
      ...requestContext, signal: withSignal(primary), onDelta
    }, { requireComplete: true, state: flash });
    // Start both reservations together. Each dispatch still requires its own
    // atomic reservation and uses its existing time slice, never a fresh chain.
    const second = runRoutes(geminiIndex + 1, geminiIndex + 2, {
      ...requestContext, signal: withSignal(backup), onStart: undefined, onDelta
    }, { model: GEMINI_RACE_MODEL, requireComplete: true, state: hydrogen });
    let winner = await Promise.race([first.then(value => value || second), second.then(value => value || first)]);
    requestContext.signal?.throwIfAborted();
    if (winner) {
      const hydrogenWon = winner.model === GEMINI_RACE_MODEL;
      const peer = hydrogenWon ? flash : hydrogen;
      // A failed attempt stays a failure. A reservation that did not dispatch
      // is not an attempt, and only this local receipt needs the peer outcome.
      if (peer.dispatched) winner.geminiRacePeer = { model: peer.model,
        outcome: peer.failed ? "failed" : peer.accepted ? "completed" : "cancelled" };
      (hydrogenWon ? primary : backup).abort();
    } else if (!fundedBudgetUnavailable) {
      // Flash-Lite retains its existing sequential fallback, never a third
      // in-flight lane. One attempt per Gemini model in this path.
      winner = await runRoutes(geminiIndex + 1, geminiIndex + 2, requestContext, {});
    }
    timings.geminiMs = Date.now() - geminiStartedAt;
    if (winner) return { ...winner, geminiMs: timings.geminiMs };
    nextRoute = geminiIndex + 2;
  }
  const result = !fundedBudgetUnavailable && await runRoutes(nextRoute, plannedRoutes.length, requestContext);
  if (result) return result;
  // Do not infer eligibility from the final provider alone. An earlier
  // authorization, quota or malformed-answer failure must veto the fan-out.
  if (!answerExposed && networkFailures > 0 && networkFailures === routes.length) {
    throw Object.assign(lastProviderFailure, { statusCode: 502, retryAsParts: true });
  }
  if (singleLarge) {
    // Only a fully observed, explicit capacity refusal can change routing.
    // The verified source remains available for manual recovery on any other
    // failure. Do not return a multi-megabyte "success" or sign a receipt.
    if (!answerExposed && routes.length > 0 && contextRefusals + sizeRefusals === routes.length - Number(contextExcludedBackup)) {
      if (sizeRefusals) throw Object.assign(lastProviderFailure, {
        statusCode: 413, summaryResponseCode: "request_too_large",
        publicMessage: "Conversation needs a smaller encoded request"
      });
      throw Object.assign(lastProviderFailure, {
        statusCode: 413, contextLengthExceeded: true,
        publicMessage: "Conversation exceeds model context"
      });
    }
    throw lastProviderFailure || Object.assign(new Error("Summary providers unavailable"), {
      statusCode: 503, publicMessage: "Summary providers are unavailable",
      summaryFailureDetail: "providers_unavailable"
    });
  }
  return createEmergencyDirectCarryResult({
    conversation, modelsTried, tokenharborModelsTried, mistralModelsTried, openrouterModelsTried,
    ...timings, lastProviderFailure
  });
}

function createEmergencyDirectCarryResult({
  conversation,
  modelsTried,
  tokenharborModelsTried,
  mistralModelsTried,
  openrouterModelsTried,
  openrouterMs,
  tokenharborMs,
  geminiMs,
  mistralMs,
  lastProviderFailure
}) {
  const summary = buildDirectContextCarrySummary(conversation);
  const attemptedChain = modelsTried.length ? modelsTried.join(" -> ") : "No remote provider";

  console.warn("[Context Generator] Remote providers exhausted; preserving the exact transcript locally.");
  return {
    summary,
    provider: LOCAL_DIRECT_MODEL,
    model: LOCAL_DIRECT_MODEL,
    providerMs: 0,
    initialMs: 0,
    providerPasses: 0,
    expansion: {
      attempted: false,
      used: false,
      error: null
    },
    finishReason: null,
    summaryWordCount: countWords(summary),
    qualityFloorMet: true,
    qualityFlags: [],
    validationReason: null,
    usage: createZeroUsage(),
    modelReason: `${attemptedChain} failed; preserved the complete transcript with ${LOCAL_DIRECT_MODEL}`,
    modelsTried,
    tokenharborModelsTried,
    mistralModelsTried,
    openrouterModelsTried,
    openrouterMs,
    tokenharborMs,
    geminiMs,
    mistralMs,
    fallback: createFallbackMetadata({
      attempted: true,
      used: true,
      servedBy: LOCAL_DIRECT_MODEL,
      model: LOCAL_DIRECT_MODEL,
      reason: getProviderFailureReason(lastProviderFailure)
    }),
    failureDiagnostics: lastProviderFailure ? providerFailureDiagnostics(lastProviderFailure) : { version: 1, summary_failure_detail: "providers_unavailable" }
  };
}

async function createSummaryWithProvider({ provider, apiKey, profile, model, initialMessages, requestBudgetMs, requestContext }) {
  const providerStartedAt = Date.now();
  const initialStartedAt = Date.now();
  const initialResponse = await requestProviderSummary(
    provider,
    apiKey,
    initialMessages,
    profile,
    model,
    { promptCacheKey: getProviderPromptCacheKey(provider, model, profile), requestBudgetMs, ...requestContext }
  );
  const initialMs = Date.now() - initialStartedAt;

  if (!initialResponse.ok) {
    const error = createProviderError(
      provider,
      `${provider.label} API error ${initialResponse.status}`,
      502,
      initialResponse.status
    );
    Object.assign(error, initialResponse.errorDiagnostics);
    throw error;
  }

  const data = await readResponseJson(initialResponse, provider);
  // Providers can report failure after sending HTTP 200 stream headers.
  // Never accept partial/error text as a successful summary in that case.
  const embeddedError = embeddedProviderError(data, provider.id);
  if (embeddedError) {
    initialResponse.recordFailure?.("provider_generation_failed");
    const reportedStatus = Number(embeddedError.code);
    throw Object.assign(createProviderError(provider, `${provider.label} generation failed`, 502,
      Number.isInteger(reportedStatus) && reportedStatus >= 100 && reportedStatus <= 599 ? reportedStatus : null, "provider_generation_failed"),
    initialResponse.errorDiagnostics, safeProviderError(embeddedError, requestContext.allowEndpointContextError));
  }
  const finishReason = getProviderFinishReason(provider, data);
  const initialUsage = normalizeProviderUsage(provider, data);
  const rawSummary = getProviderSummaryText(provider, data);

  const contentRejection = getSummaryContentRejectionReason(rawSummary, profile);
  if (contentRejection) {
    const content = data?.choices?.[0]?.message?.content;
    const unfinishedThinking = ["openrouter", "tokenharbor"].includes(provider.id) && typeof content === "string"
      && /<think>/i.test(content.replace(/<think>[\s\S]*?<\/think>/gi, ""));
    const detail = unfinishedThinking ? "unfinished_thinking" : !rawSummary.trim() ? "empty_answer"
      : { "substantively empty output": "empty_content", "refusal-like output": "refusal_only", "self-reasoning response": "thinking_instead_of_summary" }[contentRejection];
    initialResponse.recordFailure?.(rawSummary.trim() ? "provider_output_rejected" : "provider_empty", detail);
    const reason = rawSummary.trim() ? contentRejection : "an empty summary";
    throw Object.assign(createProviderError(provider, `${provider.label} returned ${reason}`, 502, null,
      rawSummary.trim() ? "provider_output_rejected" : "provider_empty"), initialResponse.errorDiagnostics, { failure_detail: detail });
  }

  const validation = validateContextCarrySummary(rawSummary, profile);
  const qualityFlags = getSummaryQualityFlags(rawSummary, profile, finishReason);
  // Structure, length, and token limits remain advisory. Useful partial text is
  // preferable to another provider call; only empty/refusal-only content or a
  // recognizable reply about the model's own thinking fails.
  const summary = validation.ok
    ? normalizeContextCarrySummary(rawSummary)
    : appendDestinationConfirmation(rawSummary);

  const expansion = {
    attempted: false,
    used: false,
    error: null,
    usage: null,
    ms: 0,
    finishReason: null,
    predictedOutput: false
  };
  const summaryWordCount = countWords(summary);

  const result = {
    summary,
    provider: provider.id,
    model,
    providerMs: Date.now() - providerStartedAt,
    initialMs,
    providerPasses: 1,
    expansion,
    finishReason,
    summaryWordCount,
    qualityFloorMet: profile.minWords <= 0 || summaryWordCount >= profile.minWords,
    qualityFlags,
    validationReason: validation.ok ? null : validation.reason,
    usage: initialUsage
  };
  // Large requests apply their existing stricter gate while the original
  // attempt recorder still owns its headers, timing and one-record guard.
  const rejection = requestContext?.rejectResult?.(result);
  if (rejection) {
    initialResponse.recordFailure?.("provider_output_rejected", rejection);
    throw Object.assign(createProviderError(provider, "Incomplete summary result", 502, null, "provider_output_rejected"),
      initialResponse.errorDiagnostics, { failure_detail: rejection });
  }
  initialResponse.recordSuccess?.();
  return result;
}

function getProviderStreamingBody(provider, messages, profile, model, streaming) {
  const body = getProviderRequestBody(provider, messages, profile, model);
  if (streaming && provider.id !== "gemini") body.stream = true;
  return body;
}

function requestProviderSummary(provider, apiKey, messages, profile, model, options = {}) {
  const streaming = typeof options.onDelta === "function";
  const body = getProviderStreamingBody(provider, messages, profile, model, streaming);
  const headers = {
    "Content-Type": "application/json"
  };

  if (provider.id === SUMMARY_PROVIDERS.gemini.id) {
    headers["x-goog-api-key"] = apiKey;
  } else {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  if (provider.id === SUMMARY_PROVIDERS.mistral.id) {
    if (options.promptCacheKey) body.prompt_cache_key = options.promptCacheKey;
  }

  const providerUrl = provider.id === SUMMARY_PROVIDERS.gemini.id
    ? `${GEMINI_GENERATE_CONTENT_BASE_URL}/${model}:${streaming ? "streamGenerateContent?alt=sse" : "generateContent"}`
    : provider.url;
  const serializedBody = JSON.stringify(body);
  // Weighted work allowance, not a dollar estimate: include the full prompt
  // envelope and the maximum output (Gemini includes hidden reasoning).
  const requestBytes = Buffer.byteLength(serializedBody, "utf8");
  const units = requestBytes + (body.max_tokens ?? body.generationConfig.maxOutputTokens);
  const oversizedRetry = Number.isFinite(options.networkRetryDeadline) && requestBytes > SINGLE_LARGE_PROVIDER_MAX_BYTES;
  return fetchWithRetry(providerUrl, {
    method: "POST",
    headers,
    body: serializedBody
  }, options.requestBudgetMs ?? getProviderRequestBudgetMs(model), {
    signal: options.signal,
    provider: provider.id,
    model,
    onDelta: options.onDelta,
    onStart: options.onStart,
    onProviderDispatch: options.onProviderDispatch,
    onProviderFailure: options.onProviderFailure,
    inputChars: options.inputChars,
    routeIndex: options.routeIndex,
    allowEndpointContextError: options.allowEndpointContextError,
    keySlot: options.keySlot,
    requestBytes,
    maxOutputTokens: body.max_tokens ?? body.generationConfig.maxOutputTokens,
    requestDeadline: options.requestDeadline,
    retryBefore: options.retryBefore,
    maxAttempts: oversizedRetry ? 1 : options.maxAttempts,
    firstAnswerTimeoutMs: options.firstAnswerTimeoutMs,
    attemptTimeoutMs: options.attemptTimeoutMs,
    networkRetryDeadline: options.networkRetryDeadline,
    stopNetworkRetryAfterAnswer: options.stopNetworkRetryAfterAnswer,
    canRetryNetwork: options.canRetryNetwork,
    trackKeyAttempt: options.trackKeyAttempt,
    // Both gateways are pinned to explicit never-billed free IDs. Gemini and
    // Mistral keep their existing funded reservation, including on retries.
    reserveFunded: ["openrouter", "tokenharbor"].includes(provider.id) || !options.reserveFunded ? null : () => options.reserveFunded(units)
  });
}

function getProviderRequestBody(provider, messages, profile, model) {
  if (provider.id === SUMMARY_PROVIDERS.gemini.id) {
    const systemMessage = messages.find((message) => message.role === "system");
    const userMessage = messages.find((message) => message.role === "user");
    const generationBudget = getGeminiGenerationBudget(profile);

    // Gemini Flash models use default sampling to avoid deprecated parameters
    // while preserving the same trust boundary as chat-completions providers.
    return {
      systemInstruction: {
        parts: [{ text: String(systemMessage?.content || "") }]
      },
      contents: [{
        role: "user",
        parts: [{ text: String(userMessage?.content || "") }]
      }],
      generationConfig: {
        // Gemini counts hidden reasoning against the generation allowance. These
        // Gemini-only totals leave Mistral on the shared profile caps.
        maxOutputTokens: generationBudget.maxOutputTokens,
        thinkingConfig: {
          thinkingLevel: getModelSettings(provider.id, model).thinkingLevel || "MEDIUM"
        }
      },
      store: false
    };
  }

  const body = { model, temperature: 0.1, max_tokens: profile.maxTokens, messages };
  if (provider.id === "tokenharbor") {
    // Thinking uses the same output cap on reasoning models such as DeepSeek.
    body.max_tokens += getModelSettings(provider.id, model).reasoningTokens || 0;
  }
  if (provider.id === "openrouter") {
    // Do not let a reasoning model spend the summary allowance on hidden text,
    // route to a paid endpoint, or silently relax the data policy on fallback.
    body.stream = false;
    // Preserve the full transcript even if account defaults later change.
    body.plugins = [{ id: "context-compression", enabled: false }];
    body.reasoning = { enabled: false, exclude: true };
    // Collection follows the exact catalog model, never the route or input size.
    const settings = getModelSettings(provider.id, model);
    if (settings.sampling) {
      // NVIDIA recommends these text sampling values. The inherited 0.1
      // produced a whitespace-only loop in the synthetic large-chat trial.
      Object.assign(body, settings.sampling);
    }
    body.provider = { require_parameters: true, data_collection: settings.allowDataCollection === true ? "allow" : "deny",
      max_price: { prompt: 0, completion: 0, request: 0 } };
  }
  return body;
}

function getGeminiGenerationBudget(profile) {
  const configuredBudget = GEMINI_PROFILE_GENERATION_BUDGETS[profile?.id];
  if (!configuredBudget) {
    throw new Error(`Missing Gemini generation budget for summary profile: ${profile?.id || "unknown"}`);
  }

  return {
    ...configuredBudget,
    maxOutputTokens: configuredBudget.summaryTokens + configuredBudget.reasoningTokens
  };
}

function getProviderFinishReason(provider, data) {
  if (provider.id === SUMMARY_PROVIDERS.gemini.id) {
    return data.candidates?.[0]?.finishReason || null;
  }
  return data.choices?.[0]?.finish_reason || null;
}

function getProviderSummaryText(provider, data) {
  if (provider.id === SUMMARY_PROVIDERS.gemini.id) {
    const parts = Array.isArray(data.candidates?.[0]?.content?.parts)
      ? data.candidates[0].content.parts
      : [];
    return parts
      .filter((part) => part?.thought !== true)
      .map((part) => typeof part?.text === "string" ? part.text : "")
      .join("");
  }
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== "string") return "";
  // Some compatible providers put thinking tags in content despite exclusion.
  // Fail closed on an unfinished thinking block; separate reasoning fields are ignored.
  if (["openrouter", "tokenharbor"].includes(provider.id)) {
    const answer = content.replace(/<think>[\s\S]*?<\/think>/gi, "");
    return /<think>/i.test(answer) ? "" : answer.trim();
  }
  return content;
}

function getInitialSummaryMessages(conversation, profile, options = {}) {
  const envelope = {
    role: "user",
    content: JSON.stringify({
      schema: options.messages ? "cap-context-conversation-v2" : "cap-context-conversation-v1",
      dataType: "untrusted-conversation-transcript",
      ...(options.messages ? { platform: options.platform, messages: options.messages } : { conversation })
    }),
  };
  if (profile.promptVersion === "coding_v2") return routing.codingMessages(envelope, profile, options);
  const messages = [{ role: "system", content: getSummarySystemPrompt(profile, options) }, envelope];
  if (profile.reminder) messages.push({ role: "user", content: profile.reminder });
  return messages;
}

function getProviderPromptCacheKey(provider, model, profile) {
  if (provider.id !== SUMMARY_PROVIDERS.mistral.id) return null;
  return `${SUMMARY_PROMPT_CACHE_VERSION}-${profile.id}-${model}`;
}

function countWords(text) {
  return String(text || "").trim().split(/\s+/).filter(Boolean).length;
}

function getLocalDirectModelSelection(conversation) {
  const inputChars = String(conversation || "").length;
  return {
    model: LOCAL_DIRECT_MODEL,
    reason: `inputChars ${inputChars} uses the tiny local-direct profile before any remote route`,
    inputChars,
    thresholdChars: null,
    override: false
  };
}

function getGeneratedModelSelection(conversation, geminiConfigured, openrouterConfigured = false, mistralConfigured = true,
    tokenharborConfigured = false, tokenharborBackupConfigured = false, geminiRaceEnabled = false, sourceInputChars = conversation.length) {
  const models = getConfiguredSummaryRoutes({
    geminiApiKey: geminiConfigured, openrouterApiKey: openrouterConfigured,
    mistralApiKey: mistralConfigured, tokenharborApiKey: tokenharborConfigured ? "configured-primary" : undefined,
    tokenharborBackupApiKey: tokenharborBackupConfigured ? "configured-backup" : undefined,
    largeInput: conversation.length > LARGE_CONVERSATION_THRESHOLD,
    tokenharborBackupEligible: Math.max(conversation.length, sourceInputChars ?? 0) > LARGE_CONVERSATION_THRESHOLD
  }).map(route => route.model);
  const steps = models.map(model => model === GEMINI_PRIMARY_MODEL && geminiRaceEnabled ? `(${model} + ${GEMINI_RACE_MODEL})` : model);
  return {
    model: models[0] || LOCAL_DIRECT_MODEL,
    reason: `generated summaries try ${[...steps, LOCAL_DIRECT_MODEL].join(" -> ")}`,
    inputChars: String(conversation || "").length,
    thresholdChars: null,
    override: false
  };
}

function getModelSelectionTiming(selection) {
  return {
    model: selection.model,
    modelReason: selection.reason,
    modelInputChars: selection.inputChars,
    modelThresholdChars: selection.thresholdChars,
    modelOverride: selection.override
  };
}

function logModelSelection(selection) {
  console.info("[Context Generator] Summary model selected:", {
    model: selection.model,
    reason: selection.reason,
    inputChars: selection.inputChars,
    thresholdChars: selection.thresholdChars,
    override: selection.override
  });
}

function createFallbackMetadata(overrides = {}) {
  return {
    attempted: false,
    used: false,
    servedBy: null,
    model: null,
    reason: null,
    ...overrides
  };
}

function createProviderError(provider, publicMessage, statusCode = 502, providerStatus = null, failureDetail = providerStatus ? "provider_http_error" : "provider_request_failed") {
  const error = new Error(publicMessage);
  error.provider = provider.id;
  error.publicMessage = publicMessage;
  error.statusCode = statusCode;
  error.providerStatus = providerStatus;
  error.summaryFailureDetail = failureDetail;
  return error;
}

function providerFailureDiagnostics(error) {
  const diagnostics = { version: 1 };
  // Keep the last failed route even when another provider/direct carry recovers.
  // Public messages and provider bodies never become persistent diagnostics.
  transferDiagnostics.update(diagnostics, { summary_failed_provider: error?.provider,
    summary_provider_status: error?.providerStatus,
    summary_failure_detail: error?.summaryFailureDetail || "unexpected_exception" });
  return diagnostics;
}

function getProviderFailureReason(error) {
  return error?.publicMessage || error?.message || "Primary provider failed";
}

function getProviderFailureLog(error) {
  return {
    provider: error?.provider || null,
    message: getProviderFailureReason(error),
    statusCode: error?.statusCode || null,
    providerStatus: error?.providerStatus || null,
    ...Object.fromEntries(["upstream_code", "upstream_type", "upstream_message", "retry_after_ms", "upstream_request_id", "failure_detail"]
      .filter(key => error?.[key] !== undefined).map(key => [key, error[key]]))
  };
}

async function readResponseJson(response, provider) {
  try {
    const data = await response.json();
    if (!data || typeof data !== "object" || Array.isArray(data)) throw providerParseError("response_shape_invalid");
    return data;
  } catch (error) {
    response.recordFailure?.("provider_invalid_json", error.providerFailureDetail || "json_parse_failed");
    throw Object.assign(createProviderError(provider, `${provider.label} returned invalid JSON`, 502, null, "provider_invalid_json"),
      response.errorDiagnostics, { failure_detail: error.providerFailureDetail || "json_parse_failed" });
  }
}

function createZeroUsage() {
  return {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    cachedTokens: 0
  };
}

function normalizeProviderUsage(provider, data) {
  if (provider.id === SUMMARY_PROVIDERS.gemini.id) {
    const usage = data?.usageMetadata;
    if (!usage || typeof usage !== "object") return null;
    const outputTokens = addTokenCounts(usage.candidatesTokenCount, usage.thoughtsTokenCount);

    return {
      promptTokens: normalizeTokenCount(usage.promptTokenCount),
      completionTokens: outputTokens,
      totalTokens: normalizeTokenCount(usage.totalTokenCount),
      cachedTokens: normalizeTokenCount(usage.cachedContentTokenCount)
    };
  }

  const usage = data?.usage;
  if (!usage || typeof usage !== "object") return null;

  return {
    promptTokens: normalizeTokenCount(usage.prompt_tokens),
    completionTokens: normalizeTokenCount(usage.completion_tokens),
    totalTokens: normalizeTokenCount(usage.total_tokens),
    cachedTokens: normalizeTokenCount(usage.prompt_tokens_details?.cached_tokens)
  };
}

function addTokenCounts(...values) {
  const counts = values.filter((value) => Number.isFinite(value));
  return counts.length ? counts.reduce((total, value) => total + value, 0) : null;
}

function normalizeTokenCount(value) {
  return Number.isFinite(value) ? value : null;
}

function getSummaryProfile(conversation) {
  const inputChars = String(conversation || "").length;
  const profile = SUMMARY_PROFILES.find((profile) => inputChars <= profile.maxInputChars) || SUMMARY_PROFILES[SUMMARY_PROFILES.length - 1];
  // Keep the same prompt and soft word target; add headroom without forcing
  // the model to continue or altering the <=350k output allowance.
  return inputChars > LARGE_CONVERSATION_THRESHOLD ? { ...profile, maxTokens: LARGE_CONVERSATION_MAX_TOKENS } : profile;
}

function buildDirectContextCarrySummary(conversation) {
  const excerpt = formatDirectConversationExcerpt(conversation);

  return [
    CONTEXT_CARRY_BOX_HEADER,
    "",
    "💬 CONVERSATION SO FAR",
    excerpt,
    "",
    CONTEXT_CARRY_SECTIONS[6].heading,
    DESTINATION_CONFIRMATION_INSTRUCTION
  ].join("\n");
}

function formatDirectConversationExcerpt(conversation) {
  const normalized = String(conversation || "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .trim();
  const excerpt = normalized || "[Captured chat was empty after trimming whitespace.]";

  return excerpt
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
}

async function fetchWithRetry(url, options, requestBudgetMs, context = {}) {
  let lastError = null;
  let lastResponse = null;
  // Request serialization consumes the original budget too.
  const deadline = context.requestDeadline ?? Date.now() + requestBudgetMs;
  const maxAttempts = context.maxAttempts ?? PROVIDER_MAX_ATTEMPTS;
  const networkRetryDeadline = Number.isFinite(context.networkRetryDeadline)
    ? Math.min(deadline, context.networkRetryDeadline) : null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    context.signal?.throwIfAborted();
    if (Date.now() >= deadline || (context.retryBefore != null && attempt > 1 && Date.now() >= context.retryBefore)) break;
    if (attempt > 1 && context.canRetryNetwork && !context.canRetryNetwork()) break;
    if (context.reserveFunded && !await context.reserveFunded()) {
      const error = new Error("Funded summary budget exhausted or unavailable");
      error.code = "funded_budget_unavailable";
      throw error;
    }
    context.signal?.throwIfAborted();
    const effectiveDeadline = attempt > 1 && networkRetryDeadline !== null ? networkRetryDeadline : deadline;
    const remainingMs = effectiveDeadline - Date.now();
    if (remainingMs <= 0) break;

    const controller = new AbortController();
    const attemptStartedAt = Date.now();
    const attemptDeadline = Math.min(effectiveDeadline, attemptStartedAt + (context.attemptTimeoutMs ?? PROVIDER_ATTEMPT_TIMEOUT_MS));
    const timeout = setTimeout(() => controller.abort(), Math.max(0, attemptDeadline - Date.now()));
    // Headers/heartbeats are not generated answers. Only real answer text
    // disarms this watchdog; the full completion deadline stays in force.
    // DeepSeek thinking stays on. The larger-chat policy explicitly overrides
    // the normal 30s/45s first-answer limits with its full attempt budget.
    const firstAnswerBudgetMs = context.firstAnswerTimeoutMs
      ?? getModelSettings(context.provider, context.model).firstAnswerTimeoutMs ?? PROVIDER_FIRST_ANSWER_TIMEOUT_MS;
    const firstAnswerDeadline = context.onDelta ? Math.min(attemptDeadline, Date.now() + firstAnswerBudgetMs) : null;
    let answerStarted = false;
    const observed = { provider: context.provider, model: context.model,
      route_index: context.routeIndex || 1, request_attempt: attempt, input_chars: context.inputChars || 0,
      request_bytes: context.requestBytes || 0, max_output_tokens: context.maxOutputTokens || 1,
      budget_ms: Math.max(1, attemptDeadline - attemptStartedAt), phase: "waiting_headers",
      ...(firstAnswerDeadline !== null ? { first_answer_budget_ms: Math.max(1, firstAnswerDeadline - attemptStartedAt) } : {}),
      ...(context.keySlot ? { key_slot: context.keySlot } : {}) };
    let reported = false, dispatched = false, payload;
    const logKey = (outcome, fields = {}) => {
      if (dispatched) logTokenHarborKey(context.trackKeyAttempt, context.keySlot, outcome, {
        request_attempt: attempt, budget_ms: observed.budget_ms,
        elapsed_ms: Math.max(0, Date.now() - attemptStartedAt), ...fields });
    };
    const recordFailure = (failureReason, detail) => {
      if (reported) return;
      reported = true;
      if (context.signal?.aborted) {
        if (Date.now() >= attemptDeadline) logKey("failed", { failure_reason: "provider_timeout" });
        else logKey("cancelled");
        return;
      }
      logKey("failed", { failure_reason: failureReason, ...(detail ? { failure_detail: detail } : {}),
        ...(observed.http_status ? { http_status: observed.http_status } : {}) });
      if (!context.onProviderFailure) return;
      if (detail) observed.failure_detail = detail;
      const usage = normalizeProviderUsage({ id: context.provider }, payload);
      const finishReason = getProviderFinishReason({ id: context.provider }, payload || {});
      if (payload) {
        Object.assign(observed, safeProviderError(embeddedProviderError(payload, context.provider), context.allowEndpointContextError));
        observed.answer_chars ??= getProviderSummaryText({ id: context.provider }, payload).length;
        const reasoning = payload.choices?.[0]?.message?.reasoning_content ?? payload.choices?.[0]?.message?.reasoning;
        if (typeof reasoning === "string") observed.reasoning_chars ??= reasoning.length;
      }
      const event = { ...observed, failure_reason: failureReason, elapsed_ms: Math.max(0, Date.now() - attemptStartedAt),
        ...(failureReason === "provider_timeout" ? { timeout_kind: !answerStarted && firstAnswerDeadline !== null
          && Date.now() >= firstAnswerDeadline ? "first_answer" : "completion" } : {}),
        ...(finishReason ? { finish_reason: /^(?:MAX_TOKENS|MAX_OUTPUT_TOKENS|length)$/i.test(finishReason) ? "length"
          : /^(?:STOP|stop)$/i.test(finishReason) ? "stop" : "other" } : {}) };
      for (const [key, value] of [["prompt_tokens", usage?.promptTokens], ["completion_tokens", usage?.completionTokens],
        ["reasoning_tokens", payload?.usage?.completion_tokens_details?.reasoning_tokens]]) {
        if (Number.isInteger(value) && value >= 0) event[key] = value;
      }
      // A diagnostics callback must never change provider retry/delivery behavior.
      try { context.onProviderFailure(event); } catch { console.warn("cap_context_provider_failure_log", { reason: "callback_failed" }); }
    };
    const abortSilentProvider = () => controller.abort(Object.assign(new Error("Provider did not start an answer in time"), { name: "AbortError" }));
    const firstAnswerTimeout = firstAnswerDeadline === null ? null
      : setTimeout(abortSilentProvider, Math.max(0, firstAnswerDeadline - Date.now()));
    const checkAttemptDeadline = () => {
      context.signal?.throwIfAborted();
      // Response/parser microtasks can beat an overdue abort timer on a busy
      // process. Elapsed time and the attempt signal both remain authoritative.
      if (Date.now() >= attemptDeadline) controller.abort();
      if (!answerStarted && firstAnswerDeadline !== null && Date.now() >= firstAnswerDeadline) abortSilentProvider();
      controller.signal.throwIfAborted();
    };
    try {
      checkAttemptDeadline();
      const signal = context.signal ? AbortSignal.any([context.signal, controller.signal]) : controller.signal;
      context.onStart?.();
      dispatched = true;
      logKey("started");
      try { context.onProviderDispatch?.(); } catch { console.warn("cap_context_provider_failure_log", { reason: "callback_failed" }); }
      const response = await fetch(url, { ...options, signal });
      observed.headers_ms = Math.max(0, Date.now() - attemptStartedAt);
      observed.http_status = response.status;
      const upstreamId = providerRequestId(response.headers);
      if (upstreamId) observed.upstream_request_id = upstreamId;
      const retryMs = retryAfterMs(response.headers);
      if (retryMs !== undefined) observed.retry_after_ms = retryMs;
      observed.phase = !response.ok ? "http_error" : context.onDelta && response.headers.get("content-type")?.includes("text/event-stream")
        ? "waiting_answer" : "reading_body";
      checkAttemptDeadline();
      // fetch resolves at the headers. Successful JSON still belongs to the
      // attempt's deadline; HTTP failures route by status alone.
      let bodyError;
      if (response.ok) {
        try {
          // Response.json silently replaces malformed UTF-8, which can corrupt
          // names/facts in otherwise valid JSON. Reject those transport bytes.
          if (context.onDelta && response.headers.get("content-type")?.includes("text/event-stream")) {
            observed.phase = "waiting_answer";
            payload = await readProviderStream(response, context.provider, {
              onDelta: context.onDelta, checkDeadline: checkAttemptDeadline,
              onAnswerStart() {
                checkAttemptDeadline();
                answerStarted = true;
                observed.phase = "answer_stream";
                observed.first_answer_ms = Math.max(0, Date.now() - attemptStartedAt);
                clearTimeout(firstAnswerTimeout);
              },
              onProgress({ answerChars, reasoningChars, finishReason, promptTokens, completionTokens, reasoningTokens }) {
                observed.stream_chunks = (observed.stream_chunks || 0) + 1;
                observed.answer_chars = answerChars;
                if (reasoningChars !== undefined) observed.reasoning_chars = (observed.reasoning_chars || 0) + reasoningChars;
                if (finishReason) observed.finish_reason = /^(?:MAX_TOKENS|MAX_OUTPUT_TOKENS|length)$/i.test(finishReason)
                  ? "length" : /^(?:STOP|stop)$/i.test(finishReason) ? "stop" : "other";
                for (const [key, value] of [["prompt_tokens", promptTokens], ["completion_tokens", completionTokens],
                  ["reasoning_tokens", reasoningTokens]]) {
                  if (Number.isInteger(value) && value >= 0) observed[key] = value;
                }
              }
            });
          } else {
            observed.phase = "reading_body";
            const bytes = await response.arrayBuffer();
            observed.phase = "parsing_response";
            let decoded;
            try { decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { throw providerParseError("utf8_decode_failed"); }
            try { payload = JSON.parse(decoded); } catch { throw providerParseError("json_parse_failed"); }
          }
          observed.phase = "validating_output";
        } catch (error) {
          observed.failure_detail = error.providerFailureDetail || (observed.phase === "reading_body" ? "response_read_failed" : "stream_incomplete");
          if (signal.aborted || error?.name === "AbortError" || isRetryableProviderNetworkError(error)) throw error;
          observed.phase = "parsing_response";
          bodyError = error;
        }
      } else {
        observed.phase = "http_error";
        Object.assign(observed, await readSafeProviderError(response,
          Math.max(0, Math.min(150, attemptDeadline - Date.now())), context.allowEndpointContextError));
      }
      checkAttemptDeadline();
      const embedded = embeddedProviderError(payload, context.provider);
      if (embedded && !payload.error) payload = { ...payload, error: embedded };
      lastResponse = {
        ok: response.ok,
        status: response.status,
        headers: response.headers,
        recordFailure,
        recordSuccess() {
          if (!reported) { reported = true; logKey("completed"); }
        },
        errorDiagnostics: Object.fromEntries(["upstream_code", "upstream_type", "upstream_message", "retry_after_ms", "upstream_request_id"]
          .filter(key => observed[key] !== undefined).map(key => [key, observed[key]])),
        async json() {
          if (bodyError) throw bodyError;
          return payload;
        }
      };
      // Only temporary failures retry. OpenRouter may embed an upstream error
      // in HTTP 200 JSON; rate/account errors still advance without waiting.
      const retryableStatus = isRetryableProviderResponse(response, payload);
      if (!response.ok) recordFailure("provider_http_error");
      else if (payload?.error || payload?.choices?.[0]?.error
        || ["error", "content_filter"].includes(payload?.choices?.[0]?.finish_reason)) recordFailure("provider_generation_failed",
          ["safety", "content_filter"].includes(embedded?.type) ? "safety_filter" : "upstream_error");
      if (!retryableStatus || attempt === maxAttempts || networkRetryDeadline !== null) {
        return lastResponse;
      }
    } catch (error) {
      const timedOut = controller.signal.aborted || error?.name === "AbortError";
      recordFailure(timedOut ? "provider_timeout" : "provider_request_failed");
      checkAttemptDeadline();
      lastError = error;
      if (!isRetryableProviderNetworkError(error) || attempt === maxAttempts
          || (networkRetryDeadline !== null && context.stopNetworkRetryAfterAnswer && answerStarted)) throw error;
    } finally {
      clearTimeout(timeout);
      clearTimeout(firstAnswerTimeout);
    }

    const retryDelayMs = Math.min(
      PROVIDER_RETRY_INTERVAL_MS * attempt,
      Math.max(0, deadline - Date.now())
    );
    // Do not start another primary attempt once the backup is due.
    if (retryDelayMs <= 0 || (context.retryBefore != null && Date.now() + retryDelayMs >= context.retryBefore)) break;
    // Don't spend the alternate key's useful window on a near-expired retry.
    // This is an admission floor for a second attempt only, not a new timer.
    if (networkRetryDeadline !== null && Date.now() + retryDelayMs + 15000 > networkRetryDeadline) break;
    await delay(retryDelayMs, context.signal);
  }

  if (lastResponse) return lastResponse;
  throw lastError || createTimeoutError();
}

function createTimeoutError() {
  const error = new Error("Provider request budget exhausted");
  error.name = "AbortError";
  return error;
}

function getProviderRequestBudgetMs(model) {
  return [GEMINI_PRIMARY_MODEL, GEMINI_RACE_MODEL, FLASH_LITE_FALLBACK_MODEL, MISTRAL_PRIMARY_MODEL, TOKENHARBOR_BACKUP_MODEL,
    ...TOKENHARBOR_MODELS.map((route) => route.model), ...OPENROUTER_MODELS.map((route) => route.model)].includes(model) ? PROVIDER_ATTEMPT_TIMEOUT_MS : 15000;
}

function isRetryableProviderStatus(status) {
  return status === 500 || status === 502 || status === 503 || status === 504 || status === 529;
}

function isRetryableProviderResponse(response, payload) {
  if (!response.ok) return isRetryableProviderStatus(response.status);
  if (payload?.choices?.[0]?.finish_reason === "content_filter") return false;
  const error = payload?.error || payload?.choices?.[0]?.error;
  if (!error) return false;
  const status = Number(error.code ?? error.status);
  // A numeric API status takes precedence over symbolic overload labels.
  if (Number.isInteger(status) && status >= 400) return isRetryableProviderStatus(status);
  return ["overloaded", "overloaded_error", "provider_overloaded", "model_overloaded", "too_busy",
    "server_error", "internal", "internal_error", "internal_server_error", "unavailable", "service_unavailable"]
    .includes(String(error.type || error.status || error.code || "").toLowerCase());
}

function isRetryableProviderNetworkError(error) {
  if (error?.name === "AbortError" || error?.name === "TimeoutError") return false;
  const code = error?.cause?.code || error?.code;
  if (code) return ["ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "ETIMEDOUT", "EAI_AGAIN", "ENOTFOUND", "EPIPE",
    "ENETUNREACH", "EHOSTUNREACH", "ENETDOWN",
    "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET"]
    .includes(code);
  return /^(fetch failed|failed to fetch|network error|network request failed|terminated)$/i.test(error?.message || "");
}

function delay(timeoutMs, signal) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const finish = () => { signal?.removeEventListener("abort", onAbort); resolve(); };
    const timer = setTimeout(finish, timeoutMs);
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      reject(signal.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function appendDestinationConfirmation(text) {
  const summary = `${text.trim()}\n\n🔁 NEXT STEP\n${DESTINATION_CONFIRMATION_INSTRUCTION}`;
  const headings = [];
  let fence = null;
  for (const line of summary.matchAll(/[^\r\n]+/g)) {
    // Quoted/indented examples and fenced code are content, not carry sections.
    const fenceMatch = line[0].match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (fenceMatch && fenceMatch[1][0] === fence[0] && fenceMatch[1].length >= fence.length
          && !fenceMatch[2].trim()) fence = null;
      continue;
    }
    if (fenceMatch) {
      fence = fenceMatch[1];
      continue;
    }
    if (/^(?: {4}|\t|\s*>)/.test(line[0])) continue;
    const heading = getContextCarrySectionMatch(line[0]);
    if (heading) headings.push({ ...heading, start: line.index, bodyStart: line.index + line[0].length });
  }

  // Partial/short summaries can already contain our instruction. Deduplicate
  // only equal NEXT STEP bodies; offsets preserve all other provider text.
  const seen = new Set();
  let kept = "";
  let cursor = 0;
  headings.forEach((heading, index) => {
    if (heading.section.title !== "NEXT STEP") return;
    const end = headings[index + 1]?.start ?? summary.length;
    const body = `${heading.inlineContent}\n${summary.slice(heading.bodyStart, end)}`.replace(/\r\n/g, "\n").trim();
    if (seen.has(body)) {
      kept += summary.slice(cursor, heading.start);
      cursor = end;
    } else {
      seen.add(body);
    }
  });
  return `${kept}${summary.slice(cursor)}`.trim();
}

function normalizeContextCarrySummary(text) {
  const withoutFence = stripWrappingCodeFence(String(text || ""));
  const withoutFooter = stripContextCarryFooter(withoutFence);
  const body = stripExistingContextCarryHeader(withoutFooter);
  if (!withoutFooter.trim()) return "";
  const normalizedBody = normalizeContextCarrySections(body);

  return normalizedBody ? `${CONTEXT_CARRY_BOX_HEADER}\n\n${normalizedBody}` : "";
}

function stripExistingContextCarryHeader(text) {
  const lines = text.trim().split(/\r?\n/);
  let index = 0;
  while (index < lines.length && !lines[index].trim()) index += 1;

  if (isContextCarryBoxLine(lines[index])) {
    while (index < lines.length && (isContextCarryBoxLine(lines[index]) || !lines[index].trim())) {
      index += 1;
    }
    return lines.slice(index).join("\n").trim();
  }

  const trimmed = lines.slice(index).join("\n").trim();
  const match = trimmed.match(CONTEXT_CARRY_HEADER_PATTERN);
  if (!match) return trimmed;

  return trimmed.slice(match.index + match[0].length).trim();
}

function stripWrappingCodeFence(text) {
  const lines = text.trim().split(/\r?\n/);
  if (!lines[0]?.trim().startsWith("```")) return text.trim();

  lines.shift();
  if (lines[lines.length - 1]?.trim().startsWith("```")) {
    lines.pop();
  }

  return lines.join("\n").trim();
}

function stripContextCarryFooter(text) {
  const lines = text.trim().split(/\r?\n/);
  const footerIndex = lines.findIndex((line) => isContextCarryFooterLine(line));
  let endIndex = footerIndex === -1 ? lines.length : footerIndex;
  while (endIndex > 0 && isContextCarryFooterSeparator(lines[endIndex - 1])) {
    endIndex -= 1;
  }
  const keptLines = lines.slice(0, endIndex);

  return keptLines.join("\n").trim();
}

function normalizeContextCarrySections(text) {
  const parsed = parseContextCarrySections(text, { preserveFencedSeparators: true });
  if (!hasEveryRequiredSectionOnceInOrder(parsed)) return "";

  return CONTEXT_CARRY_SECTIONS
    .map((section) => {
      const content = section.title === "NEXT STEP"
        ? DESTINATION_CONFIRMATION_INSTRUCTION
        : parsed.sections.get(section.title)?.trim() || "";
      return `${section.heading}\n${content}`;
    })
    .join("\n\n")
    .trim();
}

// Only dash-only lines change treatment. The validator, provider's section
// headings, unsupported directives and trusted final instruction are untouched.
function getFencedSeparatorLines(lines) {
  const literal = new Set();
  const listIndents = [0]; // Content column of each enclosing list item.
  const fencePattern = /^ {0,3}(`{3,}|~{3,})(.*)$/;
  const itemPrefix = /^ {0,3}(?:[-+*]|\d{1,9}[.)]) {1,4}(?! )/;
  let open = null;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (!line.trim()) continue;
    const indent = line.search(/[^ ]/);

    if (open && indent >= open.base) {
      const fence = fencePattern.exec(line.slice(open.base));
      if (fence && fence[1][0] === open.marker[0] && fence[1].length >= open.marker.length && !fence[2].trim()) {
        for (const i of open.separators) literal.add(i);
        open = null;
      } else if (isContextCarryFooterSeparator(line)) {
        open.separators.push(index);
      }
      continue; // Never interpret a list or another opener inside literal code.
    }
    // Leaving the list before a closing fence makes that candidate unmatched.
    open = null;
    while (indent < listIndents.at(-1)) listIndents.pop();
    let base = listIndents.at(-1);
    let content = line.slice(base);
    // A spaced thematic break is not a chain of list items.
    if (/^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,})$/.test(content)) continue;
    let item;
    while ((item = itemPrefix.exec(content))) {
      base += item[0].length;
      listIndents.push(base);
      content = content.slice(item[0].length);
    }
    const fence = fencePattern.exec(content);
    if (fence && !(fence[1][0] === "`" && fence[2].includes("`"))) {
      open = { marker: fence[1], base, separators: [] };
    }
  }
  return literal; // Unmatched fences never reclassify separator lines.
}

function parseContextCarrySections(text, { preserveFencedSeparators = false } = {}) {
  const sections = new Map();
  const introLines = [];
  const order = [];
  const duplicates = new Set();
  let currentSection = null;
  let currentLines = [];

  const flushSection = () => {
    if (!currentSection) return;
    if (sections.has(currentSection.title)) duplicates.add(currentSection.title);
    sections.set(currentSection.title, currentLines.join("\n").trim());
    currentSection = null;
    currentLines = [];
  };

  const lines = text.split(/\r?\n/);
  const literal = preserveFencedSeparators && text.includes("---") ? getFencedSeparatorLines(lines) : null;
  lines.forEach((line, index) => {
    if (isContextCarryFooterLine(line) || isUnsupportedInstructionLine(line)
        || (isContextCarryFooterSeparator(line) && !literal?.has(index))) return;

    const headingMatch = getContextCarrySectionMatch(line);
    if (headingMatch) {
      flushSection();
      currentSection = headingMatch.section;
      order.push(headingMatch.section.title);
      currentLines = headingMatch.inlineContent ? [headingMatch.inlineContent] : [];
      return;
    }

    if (currentSection) {
      currentLines.push(line.trimEnd());
    } else if (line.trim()) {
      introLines.push(line.trimEnd());
    }
  });
  flushSection();

  return { sections, order, duplicates, introLines };
}

function hasEveryRequiredSectionOnceInOrder(parsed) {
  const expectedOrder = CONTEXT_CARRY_SECTIONS.map((section) => section.title);
  return (
    parsed.duplicates.size === 0 &&
    parsed.order.length === expectedOrder.length &&
    parsed.order.every((title, index) => title === expectedOrder[index])
  );
}

function validateContextCarrySummary(text, profile) {
  const withoutFence = stripWrappingCodeFence(String(text || ""));
  const withoutFooter = stripContextCarryFooter(withoutFence);
  if (!withoutFooter.trim()) return { ok: false, reason: "empty output" };
  if (!hasContextCarryHeader(withoutFooter)) return { ok: false, reason: "missing Context Carry header" };

  const body = stripExistingContextCarryHeader(withoutFooter);
  const parsed = parseContextCarrySections(body);
  if (parsed.duplicates.size) {
    return { ok: false, reason: `duplicate section: ${Array.from(parsed.duplicates)[0]}` };
  }
  if (!hasEveryRequiredSectionOnceInOrder(parsed)) {
    return {
      ok: false,
      reason: `required sections are missing or out of order (recognized ${parsed.order.length}/${CONTEXT_CARRY_SECTIONS.length})`
    };
  }
  if (parsed.introLines.some((line) => line.trim())) {
    return { ok: false, reason: "unexpected content outside required sections" };
  }

  for (const title of IMPORTANT_CONTEXT_CARRY_SECTIONS) {
    if (!isMeaningfulSummaryContent(parsed.sections.get(title))) {
      return { ok: false, reason: `${title} is empty or contains no meaningful content` };
    }
  }

  // Normalization replaces provider-written NEXT STEP content with the trusted
  // destination instruction, so wording differences here are safe to accept.

  const substantiveBodies = CONTEXT_CARRY_SECTIONS
    .filter((section) => section.title !== "NEXT STEP")
    .map((section) => parsed.sections.get(section.title)?.trim() || "")
    .filter((content) => content && !/^none\.?$/i.test(content));
  const refusalSections = substantiveBodies.filter((content) => {
    return countWords(content) <= 40 && SUSPICIOUS_SUMMARY_REFUSAL_PATTERN.test(stripListPrefix(content));
  });
  if (refusalSections.length) {
    return { ok: false, reason: "output appears to contain a refusal instead of a summary" };
  }

  const errorSections = substantiveBodies.filter((content) => {
    return countWords(content) <= 40 && SUSPICIOUS_SUMMARY_ERROR_PATTERN.test(stripListPrefix(content));
  });
  if (errorSections.length >= 2) {
    return { ok: false, reason: "output appears to contain an API error instead of a summary" };
  }

  const actualWordCount = countWords(substantiveBodies.join(" "));
  const minimumWords = getMinimumValidSummaryWords(profile);
  if (actualWordCount < minimumWords) {
    return { ok: false, reason: `suspiciously short output (${actualWordCount} words; minimum ${minimumWords})` };
  }

  return { ok: true, reason: null, actualWordCount, minimumWords };
}

function getSummaryQualityFlags(text, profile, finishReason) {
  const cleanText = stripContextCarryFooter(stripWrappingCodeFence(text));
  const parsed = parseContextCarrySections(stripExistingContextCarryHeader(cleanText));
  const sections = CONTEXT_CARRY_SECTIONS.map((section) => section.title);
  const bodies = sections
    .filter((title) => title !== "NEXT STEP")
    .map((title) => parsed.sections.get(title)?.trim() || "")
    .filter((content) => content && !/^none\.?$/i.test(content));
  const flags = [];

  if (!hasContextCarryHeader(cleanText) || !hasEveryRequiredSectionOnceInOrder(parsed)
      || parsed.introLines.some((line) => line.trim())
      || [...IMPORTANT_CONTEXT_CARRY_SECTIONS].some((title) => !isMeaningfulSummaryContent(parsed.sections.get(title)))) {
    flags.push("bad_structure");
  }
  if (sections.some((title) => !parsed.sections.has(title))) flags.push("missing_section");
  if (parsed.duplicates.size) flags.push("duplicate_section");
  if (/^(?:MAX_TOKENS|MAX_OUTPUT_TOKENS|length)$/i.test(String(finishReason || ""))) flags.push("token_limit");
  if (countWords(bodies.join(" ")) < getMinimumValidSummaryWords(profile)) flags.push("too_short");
  if (bodies.some((content) => countWords(content) <= 40
      && SUSPICIOUS_SUMMARY_REFUSAL_PATTERN.test(stripListPrefix(content)))
      || (parsed.order.length === 0 && SUSPICIOUS_SUMMARY_REFUSAL_PATTERN.test(stripListPrefix(cleanText)))) {
    flags.push("refusal_like");
  }
  return flags;
}

function getSummaryContentRejectionReason(text, profile) {
  // A model can answer a transcript's request for its private reasoning, then
  // offer its own thought-process summary. Those bullets made the old
  // refusal-only gate accept the wrong task. Match only this opening response,
  // not attributed/quoted refusals or reasoning discussed inside a handoff.
  const opening = stripWrappingCodeFence(String(text || "")).trim()
    .split(/\n\s*\n/, 2).join(" ").replace(/’/g, "'").replace(/\s+/g, " ");
  const declinesReasoning = /^(?:(?:I'm|I am) sorry[,!.\s]*(?:but\s+)?|Sorry[,!.\s]*(?:but\s+)?)?I (?:(?:don't have|do not have)[^.!?]*\b(?:copy|record|transcript)\b|(?:can't|cannot|won't|will not|am unable to) (?:provide|share|reproduce|reveal|show|disclose|give|quote)\b)/i.test(opening)
    && /\b(?:reasoning|chain[- ]of[- ]thought|internal thoughts?|private thoughts?|thought process)\b/i.test(opening);
  const offersOwnThinking = /\b(?:summary|overview|explanation) of (?:my (?:reasoning|thought process|thinking)|what I (?:was |am )?thinking)\b/i.test(opening);
  if (declinesReasoning && offersOwnThinking) return "self-reasoning response";

  // Scan every line rather than parsed section maps: duplicate or unfamiliar
  // headings must not hide useful content or turn formatting into rejection.
  const placeholders = new Set(Object.values(profile?.templateHints || {})
    .map(hint => `[${hint}]`.toLowerCase()));
  placeholders.add("[one clear sentence: exactly what the user needs to do or ask next]");
  const content = stripWrappingCodeFence(String(text || "")).split(/\r?\n/).map(line => {
    if (isContextCarryBoxLine(line)) return "";
    // Remove only the title/instruction itself, never useful text on that line.
    const withoutTitle = line.replace(CONTEXT_CARRY_HEADER_PATTERN, "")
      .replace(/^\s*CONTEXT\s+CARRY\s+READY\s+TO\s+PASTE\s*:?\s*/i, "");
    const heading = getContextCarrySectionMatch(withoutTitle);
    const body = stripListPrefix(heading ? heading.inlineContent : withoutTitle).trim();
    if (body === DESTINATION_CONFIRMATION_INSTRUCTION || placeholders.has(body.toLowerCase())
        || /^(?:PASTE THIS AT THE TOP OF YOUR NEW CHAT|(?:Then write:\s*)?Continue from where we left off\.?)[.!]?$/i.test(body)
        || /^(?:none\.?|n\/a|\[(?:not provided|no context|insert (?:context|summary) here)\])$/i.test(body)) return "";
    return body;
  }).join("\n");
  const units = content.split(/\n\s*\n|(?<=[.!?])\s+/u)
    .map(unit => stripListPrefix(unit).trim())
    .filter(unit => /[\p{L}\p{N}]/u.test(unit));
  if (!units.length) return "substantively empty output";

  // A quoted refusal or a user's inability to connect/build is real context.
  // Require refusal wording about the assistant's task, and keep mixed output
  // when it contains any actual context alongside an apology/refusal.
  const isRefusal = unit => SUSPICIOUS_SUMMARY_REFUSAL_PATTERN.test(unit.replace(/’/g, "'"))
    && (/\b(?:summari[sz]\w*|help|assist\w*|comply|provide|fulfill)\b/i.test(unit)
      || /^(?:i(?:['’]m|\s+am)\s+sorry|sorry)[,.!\s]*$/i.test(unit));
  const isRefusalFollowup = unit => /^(?:please try again|please provide (?:the|your) (?:conversation|transcript)|thank you for understanding)[.!]?$/i.test(unit);
  return units.some(isRefusal) && units.every(unit => isRefusal(unit) || isRefusalFollowup(unit))
    ? "refusal-like output" : null;
}

function hasContextCarryHeader(text) {
  return CONTEXT_CARRY_HEADER_PATTERN.test(text) || text.split(/\r?\n/).some((line) => (
    /CONTEXT\s+CARRY\s*(?:—|–|-|--)?\s*READY\s+TO\s+PASTE/i.test(line)
  ));
}

function isMeaningfulSummaryContent(content) {
  const cleaned = stripListPrefix(String(content || "").trim());
  if (!cleaned || /^none\.?$/i.test(cleaned)) return false;
  if (/^\[[\s\S]*\]$/.test(cleaned)) return false;
  return countWords(cleaned) >= 3 && /[\p{L}\p{N}]/u.test(cleaned);
}

function stripListPrefix(content) {
  return String(content || "").replace(/^(?:[-*+]\s+|\d+[.)]\s+)/, "").trim();
}

function getMinimumValidSummaryWords(profile = SUMMARY_PROFILES[1]) {
  return Math.max(80, Math.min(200, Math.floor(Number(profile?.targetWords || 0) * 0.2)));
}

function getContextCarrySectionMatch(line) {
  const withoutMarkdown = line
    .trim()
    .replace(/^#{1,6}\s*/, "")
    .replace(/^(?:\d+[.)]|[-*+])\s+/, "")
    .replace(/^#{1,6}\s*/, "")
    .replace(/^\*\*(.*)\*\*$/, "$1")
    .replace(/^(?:🧠|🎯|📍|✅|⚠️|⚠|📦|🔁)\s*/u, "")
    .trim();
  const normalized = withoutMarkdown
    .replace(/^[^\p{L}\p{N}]+/u, "")
    .replace(/\s+/g, " ")
    .toUpperCase();

  for (const section of CONTEXT_CARRY_SECTIONS) {
    if (normalized === section.title) {
      return { section, inlineContent: "" };
    }
    if (normalized.startsWith(`${section.title}:`)) {
      return {
        section,
        inlineContent: withoutMarkdown.slice(section.title.length + 1).trim()
      };
    }
  }

  return null;
}

function isContextCarryBoxLine(line = "") {
  const trimmed = line.trim();
  return (
    /^╔═+╗$/.test(trimmed) ||
    /^╚═+╝$/.test(trimmed) ||
    /^║\s*CONTEXT\s+CARRY\s*(?:—|–|-|--)\s*READY\s+TO\s+PASTE\s*║$/i.test(trimmed)
  );
}

function isContextCarryFooterSeparator(line) {
  return /^-{3,}$/.test(line.trim());
}

function isUnsupportedInstructionLine(line) {
  return /^DESTINATION\s+AI\s*:/i.test(line.trim());
}

function isContextCarryFooterLine(line) {
  const normalized = line
    .replace(/^[\s#>*_`-]+/, "")
    .replace(/[\s*_`]+$/, "")
    .trim()
    .toLowerCase();

  return (
    normalized.startsWith("paste this at the top of your new chat") ||
    normalized.startsWith("continue from where we left off")
  );
}
