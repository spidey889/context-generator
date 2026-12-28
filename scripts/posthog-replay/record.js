// The DOM recorder runs on the selected tab. Only this extension-origin
// control/uploader owns the PostHog project token and sends replay batches.
import posthog from "posthog-js/dist/module.slim.no-external";
import { SAFE_URL, onlySafeReplay } from "./guard.cjs";
const el = id => document.getElementById(id);
const hosts = { us: "https://us.i.posthog.com", eu: "https://eu.i.posthog.com" };
const diagnostics = {
  snapshot_ready: "Full DOM snapshot captured",
  snapshot_compacted: "Full DOM snapshot captured (offscreen layout bounded)",
  snapshot_oversize: "Full DOM snapshot exceeded the local byte limit",
  snapshot_complexity: "Full DOM snapshot exceeded the local node/depth limit",
  snapshot_invalid: "Full DOM snapshot had unsupported structure",
};
let port, config, eligible = false, started = false, stopped = false, total = 0, flushTimer, host, sessionId, lastSnapshotDiagnostic;
const windows = { destination: crypto.randomUUID() };
const pending = { destination: [] };
const init = { destination: false };
function flush() {
  if (!started) return;
  for (const role of ["destination"]) {
    if (!init[role]) continue;
    const events = pending[role].splice(0);
    if (!events.length) continue;
    const bytes = new TextEncoder().encode(JSON.stringify(events)).length;
    // The supported browser SDK's bundled recorder uses the same $snapshot
    // envelope and /s/ batching path. We keep that pinned SDK and its network
    // pipeline, but receive the privacy-filtered real rrweb events through
    // the extension's own trusted message path (not raw third-party DOM).
    try {
      const captured = posthog.capture("$snapshot", { $snapshot_data: events, $snapshot_bytes: bytes,
        $session_id: sessionId, $window_id: windows[role], $snapshot_host: "capcontext-local-replay.invalid" },
        { _url: host + "/s/", _batchKey: "recordings", _noTruncate: true, skip_client_rate_limiting: true, send_instantly: true });
      el("delivery").textContent = captured ? "Replay batch submitted to SDK; check PostHog for receipt" : "SDK did not accept replay batch";
    } catch { el("delivery").textContent = "SDK could not submit replay batch"; }
  }
}
function stop(reason = "Stopped") {
  if (stopped) return;
  stopped = true;
  clearInterval(flushTimer);
  try { flush(); } catch {}
  config = null;
  try { port?.postMessage({ kind: "stop" }); } catch {}
  el("state").textContent = "Stopped · reload Options to run again";
  if (!init.destination) {
    const rejected = ["snapshot_oversize", "snapshot_complexity", "snapshot_invalid"].includes(lastSnapshotDiagnostic);
    el("delivery").textContent = "Nothing sent: " + (rejected ? diagnostics[lastSnapshotDiagnostic] : "no full DOM snapshot accepted by uploader");
  }
  el("phase").textContent = reason;
  el("stop").disabled = true;
}
function begin() {
  if (!eligible || !config || started || stopped) return;
  started = true;
  host = config.host;
  try {
    posthog.init(config.token, { api_host: host, ui_host: host,
      persistence: "memory", person_profiles: "never", opt_out_useragent_filter: true,
      capture_pageview: false, capture_pageleave: false, autocapture: false, disable_session_recording: true,
      disable_external_dependency_loading: true, opt_in_site_apps: false, disable_surveys: true,
      disable_product_tours: true, disable_web_experiments: true, disable_conversations: true,
      capture_performance: false, capture_heatmaps: false, capture_dead_clicks: false,
      capture_exceptions: false, enable_recording_console_log: false,
      advanced_disable_feature_flags_on_first_load: true, get_current_url: () => SAFE_URL,
      before_send: onlySafeReplay,
    });
    sessionId = posthog.get_session_id() || crypto.randomUUID();
    config = null;
    el("state").textContent = "Recording your own chosen destination";
    el("phase").textContent = "Waiting for the first full DOM snapshot";
    flushTimer = setInterval(flush, 1500);
  } catch { stop(); }
}
function accept(role, event) {
  if (!started || stopped || !["destination"].includes(role) || !event) return;
  if (event.type === 2) init[role] = true;
  if (!init[role] && event.type !== 4 && event.type !== 0 && event.type !== 1) return;
  pending[role].push(event);
  if (++total >= 1500 || pending[role].length > 70 || JSON.stringify(pending[role]).length > 600000) flush();
  el("count").textContent = total + " DOM replay events collected";
  if (total >= 1500) stop();
}
el("arm").addEventListener("click", async () => {
  if (!eligible || config || started || stopped) return;
  const token = el("token").value.trim(), host = hosts[el("region").value];
  const extensionPage = location.protocol === "chrome-extension:" && location.pathname === "/posthog-local/record.html";
  const mockPage = __LOCAL_SMOKE__ && location.protocol === "http:" && location.hostname === "127.0.0.1";
  if ((!extensionPage && !mockPage) || location.search || location.hash || !host || !/^phc_[A-Za-z0-9_-]{12,120}$/.test(token) || !el("consent").checked) {
    el("setup-status").textContent = "Confirm your own dummy conversation and use a public phc_ project token."; return;
  }
  const region = el("region").value;
  const origins = [host + "/*", host.replace(".i.", "-assets.i.") + "/*"];
  if (!mockPage && !await chrome.permissions.request({ origins }).catch(() => false)) {
    el("setup-status").textContent = "PostHog project permission is required for your own test."; return;
  }
  if (config || stopped) return;
  config = { token, host };
  el("token").value = "";
  el("setup").remove();
  port = __LOCAL_SMOKE__ ? globalThis.__CAP_REPLAY_TEST_PORT__ : chrome.runtime.connect({ name: "capcontext-owner-replay" });
  port.onMessage.addListener(message => {
    if (message?.kind === "armed") el("state").textContent = "Armed — transfer your own fresh dummy chat normally";
    else if (message?.kind === "begin") begin();
    else if (message?.kind === "replay-event") accept(message.role, message.event);
    else if (message?.kind === "diagnostic" && started && !stopped && diagnostics[message.code]) {
      lastSnapshotDiagnostic = message.code;
      el("phase").textContent = diagnostics[message.code];
      if (!init.destination && message.code !== "snapshot_ready" && message.code !== "snapshot_compacted") el("delivery").textContent = "Waiting for a valid full DOM snapshot";
    }
    else if (message?.kind === "end") stop(message.reason || "Recording ended");
  });
  port.onDisconnect.addListener(() => stop("Options connection ended"));
  el("stop").disabled = false;
  port.postMessage({ kind: "arm", region });
});
el("stop").addEventListener("click", () => stop("Stopped manually"));

(async () => {
  const mockPage = __LOCAL_SMOKE__ && location.protocol === "http:" && location.hostname === "127.0.0.1";
  try { eligible = mockPage || (location.protocol === "chrome-extension:" &&
    location.pathname === "/posthog-local/record.html" && !location.search && !location.hash &&
    (await chrome.management.getSelf()).installType === "development" && !chrome.extension.inIncognitoContext); } catch {}
  if (!eligible) {
    el("setup").remove();
    el("state").textContent = "Unavailable in this installation";
    el("instructions").textContent = "Replay testing is disabled outside an unpacked developer installation.";
    return;
  }
  el("arm").disabled = false;
})().catch(() => {});
