// Limits shared by the extension worker and the summary endpoints. Keeping one
// source of truth prevents the worker from sending a 2-3M single request the
// server is guaranteed to reject, or from waiting when a chat fits.
(function (root) {
  const encoder = new TextEncoder();
  const limits = {
    LARGE_CONVERSATION_THRESHOLD: 350000,
    LEGACY_MAX_CONVERSATION_CHARS: 2000000,
    MAX_CONVERSATION_CHARS: 3000000,
    MAX_CONVERSATION_BYTES: 4000000,
    // Keep enough headroom for the full conversation while staying below
    // Vercel's 4.5 MB body limit.
    MAX_REQUEST_BYTES: 4400000,
    SINGLE_PROVIDER_MAX_BYTES: 3800000,
    // Only gzip uploads that exceeded a transport limit get this allowance.
    // Check both the inflated JSON and the final, independently escaped model input.
    MAX_INFLATED_REQUEST_BYTES: 8000000,
    COMPRESSED_PROVIDER_MAX_BYTES: 8000000,
    GZIP_CONTENT_TYPE: "application/octet-stream",
    // Reserve for the system prompt, prompt envelope and model settings outside
    // the double-escaped transcript. single-large-summary.test.js asserts the
    // real server body stays below this reserve, so prompt growth cannot
    // silently reintroduce a guaranteed server rejection.
    SINGLE_PROVIDER_ENVELOPE_BYTES: 16384
  };

  function utf8Bytes(value) {
    return encoder.encode(value).length;
  }

  // The provider receives the transcript JSON-escaped inside the prompt
  // envelope, then escaped again inside the provider request body.
  function wrappedProviderBytes(conversation) {
    return utf8Bytes(JSON.stringify(JSON.stringify(String(conversation))))
      + limits.SINGLE_PROVIDER_ENVELOPE_BYTES;
  }

  function fitsSingleProviderRequest(conversation) {
    return wrappedProviderBytes(conversation) <= limits.SINGLE_PROVIDER_MAX_BYTES;
  }

  // A sample is only for routing. Never rewrite the transcript used by the summarizer.
  function decisionSample(text, messages) {
    const users = messages ? messages.filter(turn => turn.role === "user").map(turn => turn.text)
      : text.split(/\r?\n\r?\n(?=User: |Assistant: )/).filter(turn => turn.startsWith("User: ")).map(turn => turn.slice(6));
    const source = users.join("\n").trim() || text;
    if (source.length <= 20000) return source;
    const window = (start, end) => {
      // Prefer complete turns/lines, but retain evidence from a single enormous turn.
      const chunk = source.slice(start, end);
      const first = start && source[start - 1] !== "\n" ? chunk.indexOf("\n") + 1 : 0;
      const last = end < source.length ? chunk.lastIndexOf("\n") : chunk.length;
      return (last - first >= chunk.length / 2 ? chunk.slice(first, last) : chunk)
        .replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, "");
    };
    const pieces = [window(0, 4000)];
    // Ten evenly spaced middle windows, reserving room for eleven separators.
    for (let i = 0; i < 10; i++) {
      const start = 4000 + Math.floor((source.length - 10000) * (i + 0.5) / 10) - 499;
      pieces.push(window(start, start + 998));
    }
    pieces.push(window(source.length - 6000, source.length));
    return pieces.join("\n");
  }

  const api = { ...limits, utf8Bytes, wrappedProviderBytes, fitsSingleProviderRequest, decisionSample };
  root.CapSummaryRequestLimits = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(globalThis);
