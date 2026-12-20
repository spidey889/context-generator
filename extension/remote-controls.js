(function (root) {
  const STORAGE_KEY = "context-generator-remote-controls-v1";
  const ALARM = "refresh-cap-context-remote-controls";
  const INTERVAL_MS = 60000;
  // A minute alarm can land just before a one-minute TTL (fetch time, wake jitter).
  // Renew on that tick instead of making a later transfer start the request.
  const RENEW_AHEAD_MS = 5000;
  // Older clients still expect the v1 transfer list in the wire/cache schema.
  const FEATURES = ["transfers", "inlineOrb", "jsonCapture", "automaticPaste"];
  const PLATFORMS = ["*", "claude", "chatgpt", "gemini", "grok", "deepseek"];
  const defaults = () => ({ version: 1, disabled: Object.fromEntries(FEATURES.map(key => [key, []])) });

  // Remote data can only turn packaged behavior off. Never accept code, URLs,
  // selectors or arbitrary commands here. Reject mistakes as a whole so a bad
  // edit cannot accidentally clear an already active emergency stop.
  function validate(value) {
    if (!value || value.version !== 1 || Object.keys(value).some(key => !["version", "disabled"].includes(key))
        || !value.disabled || typeof value.disabled !== "object" || Array.isArray(value.disabled)
        || Object.keys(value.disabled).some(key => !FEATURES.includes(key))) return null;
    const config = defaults();
    for (const key of FEATURES) {
      const sites = Object.hasOwn(value.disabled, key) ? value.disabled[key] : [];
      if (!Array.isArray(sites) || sites.length > PLATFORMS.length || sites.some(site => !PLATFORMS.includes(site))) return null;
      // Keep legacy stops in the shared cache for older builds or rollback,
      // even though this build never uses them to gate a transfer.
      config.disabled[key] = [...new Set(sites)];
    }
    return config;
  }

  function disabled(config, feature, ...platforms) {
    if (feature === "transfers") return false;
    const sites = config?.disabled?.[feature] || [];
    return sites.includes("*") || platforms.some(site => site && sites.includes(site));
  }

  function create({ chrome, endpoint, headers = () => ({}), fetchImpl = (...args) => fetch(...args),
    now = Date.now, timeoutMs = 3000 } = {}) {
    let config = defaults(), checkedAt = 0, failedAt = 0, failedEarly = false, inflight = null;
    let saving = false, queuedSave = null;
    // Storage is a restart cache and a notification channel, not a prerequisite
    // for using validated settings. One write at a time prevents late saves
    // from overwriting newer decisions; keep only the latest waiting snapshot.
    function saveInBackground(state) {
      queuedSave = state;
      if (saving) return;
      saving = true;
      void (async () => {
        while (queuedSave) {
          const next = queuedSave;
          queuedSave = null;
          try { await chrome.storage.local.set({ [STORAGE_KEY]: next }); } catch {}
        }
        saving = false;
      })();
    }
    const ready = Promise.resolve().then(() => chrome.storage.local.get(STORAGE_KEY)).then(stored => {
      const state = stored?.[STORAGE_KEY];
      const saved = validate(state?.config);
      if (saved) {
        config = saved;
        checkedAt = Number.isFinite(state.checkedAt) ? state.checkedAt : 0;
        // Refresh rather than applying an ambiguous failure throttle from an
        // older snapshot. Its known stop, if any, still stays in effect.
        if (typeof state.failedEarly === "boolean" && Number.isFinite(state.failedAt)) {
          failedAt = state.failedAt;
          failedEarly = state.failedEarly;
        }
      }
    }).catch(() => {});

    async function refresh({ proactive = false } = {}) {
      await ready;
      const time = now();
      const age = time - checkedAt;
      const fresh = hasFreshDecision(time);
      // A renewal of a still-valid decision must not stall a click.
      if (fresh && (!proactive || age < INTERVAL_MS - RENEW_AHEAD_MS)) return config;
      if (inflight) {
        // A due click can join an early renewal that then fails. Recheck
        // freshness rather than granting that click the expired decision.
        await inflight;
        return refresh({ proactive });
      }
      // Keep the offline retry throttle separate from successful freshness.
      // A failed early renewal suppresses more warmups, but never spends the
      // next real check once that decision expires.
      const failureAge = time - failedAt;
      if (failedAt && failureAge >= 0 && failureAge < INTERVAL_MS && (fresh || !failedEarly)) return config;
      inflight = (async () => {
        const controller = new AbortController();
        let timer, reader;
        try {
          const next = await Promise.race([(async () => {
            const url = endpoint();
            const response = await fetchImpl(url, { method: "GET", credentials: "omit", redirect: "error",
              cache: "no-store", headers: headers(url), signal: controller.signal });
            if (response.status !== 200 || response.redirected
                || !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") || "")) throw new Error("invalid_controls");
            // Bound bytes while streaming, including responses without a length.
            if (controller.signal.aborted) throw new Error("controls_timeout");
            reader = response.body.getReader();
            try {
              let size = 0;
              const chunks = [];
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                size += value.byteLength;
                if (size > 8192) throw new Error("invalid_controls");
                chunks.push(value);
              }
              const bytes = new Uint8Array(size);
              let offset = 0;
              for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
              const result = validate(JSON.parse(new TextDecoder().decode(bytes)));
              if (!result) throw new Error("invalid_controls");
              return result;
            } finally { void reader.cancel().catch(() => {}); }
          })(), new Promise((_, reject) => {
            timer = setTimeout(() => { controller.abort(); reject(new Error("controls_timeout")); }, timeoutMs);
          })]);
          config = next;
          checkedAt = now();
          failedAt = 0;
          failedEarly = false;
        } catch {
          // Offline, invalid and missing configurations retain the last good
          // stop indefinitely. A first install without a cached stop stays usable.
          failedAt = now();
          // Use the state at request start, even if the timeout arrives on the
          // other side of the original freshness deadline.
          failedEarly = fresh;
        } finally {
          clearTimeout(timer);
          controller.abort();
          if (reader) void reader.cancel().catch(() => {});
          saveInBackground({ config, checkedAt, failedAt, failedEarly });
        }
        return config;
      })();
      try { return await inflight; } finally { inflight = null; }
    }
    function hasFreshDecision(time = now()) {
      const age = time - checkedAt;
      return Boolean(checkedAt) && age >= 0 && age < INTERVAL_MS;
    }
    return { ready, refresh, current: () => config };
  }

  root.CapRemoteControls = { STORAGE_KEY, ALARM, INTERVAL_MS, defaults, validate, disabled, create };
  if (typeof module !== "undefined") module.exports = root.CapRemoteControls;
})(globalThis);
