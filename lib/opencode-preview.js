// Isolate the experiment from production, other previews and published model IDs.
const active = process.env.VERCEL_ENV === "preview"
  && process.env.VERCEL_GIT_COMMIT_REF === "codex/opencode-summary-preview";
const model = "deepseek-v4.1-flash-free";
const provider = { id: "opencode", label: "OpenCode",
  url: "https://opencode.ai/inference/openai/v1/chat/completions" };

function route() {
  const apiKey = process.env.OPENCODE_API_KEY?.trim();
  if (!active || !apiKey) throw Object.assign(new Error("Preview unavailable"),
    { statusCode: 503, publicMessage: "OpenCode preview is not configured" });
  return { provider, model, apiKey };
}

module.exports = { active, model, route };
