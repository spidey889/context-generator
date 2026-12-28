// The DOM recorder runs on the selected tab. Only this extension-origin
// control/uploader owns the PostHog project token and sends replay batches.
import posthog from "posthog-js/dist/module.full.no-external";
import { SAFE_URL, onlySafeReplay } from "./guard.cjs";
const el = id => document.getElementById(id);
const hosts = { us: "https://us.i.posthog.com", eu: "https://eu.i.posthog.com" };
const phases = { destination_prepare: "Preparing destination", destination_open: "Destination opened",
  destination_activate: "Destination activated", paste_dispatch: "Pasting", paste_ack: "Paste acknowledged", failure: "Transfer failure" };
let port, config, started = false, stopped = false, total = 0, flushTimer, host, sessionId;
const windows = { source: crypto.randomUUID(), destination: crypto.randomUUID() };
const pending = { source: [], destination: [] };
const init = { source: false, destination: false };
function flush() {
  if (!started) return;
  for (const role of ["source", "destination"]) {
    if (!init[role]) continue;
    const events = pending[role].splice(0);
    if (!events.length) continue;
    const bytes = new TextEncoder().encode(JSON.stringify(events)).length;
    // The supported browser SDK's bundled recorder uses the same $snapshot
    // envelope and /s/ batching path. We keep that pinned SDK and its network
    // pipeline, but receive the privacy-filtered real rrweb events through
    // the extension's own trusted message path (not raw third-party DOM).
    posthog.capture("$snapshot", { $snapshot_data: events, $snapshot_bytes: bytes,
      $session_id: sessionId, $window_id: windows[role], $snapshot_host: "capcontext-local-replay.invalid" },
      { _url: host + "/s/", _batchKey: "recordings", _noTruncate: true, skip_client_rate_limiting: true, send_instantly: true });
    el("delivery").textContent = "Sent a replay batch (check PostHog for playback)";
  }
}
function stop() {
  if (stopped) return;
  stopped = true;
  clearInterval(flushTimer);
  try { flush(); } catch {}
  config = null;
  try { port?.postMessage({ kind: "stop" }); } catch {}
  el("state").textContent = "Stopped · reload Options to run again";
  el("stop").disabled = true;
}
function begin() {
  if (!config || started || stopped) return;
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
    el("state").textContent = "Recording your selected test tab(s)";
    flushTimer = setInterval(flush, 1500);
  } catch { stop(); }
}
function accept(role, event) {
  if (!started || stopped || !["source", "destination"].includes(role) || !event) return;
  if (event.type === 2) init[role] = true;
  if (!init[role] && event.type !== 4 && event.type !== 0 && event.type !== 1) return;
  pending[role].push(event);
  if (++total >= 1500 || pending[role].length > 70 || JSON.stringify(pending[role]).length > 600000) flush();
  el("count").textContent = total + " DOM replay events collected";
  if (total >= 1500) stop();
}
el("arm").addEventListener("click", () => {
  if (config || started || stopped) return;
  const token = el("token").value.trim(), host = hosts[el("region").value];
  const extensionPage = location.protocol === "chrome-extension:" && location.pathname === "/local-replay-dev/record.html";
  const mockPage = __LOCAL_SMOKE__ && location.protocol === "http:" && location.hostname === "127.0.0.1";
  if ((!extensionPage && !mockPage) || location.search || location.hash || !host || !/^phc_[A-Za-z0-9_-]{12,120}$/.test(token) || !el("consent").checked) {
    el("setup-status").textContent = "Confirm your own dummy conversation and use a public phc_ project token."; return;
  }
  const includeDestination = el("destination").checked;
  config = { token, host };
  el("token").value = "";
  el("setup").remove();
  port = __LOCAL_SMOKE__ ? globalThis.__CAP_REPLAY_TEST_PORT__ : chrome.runtime.connect({ name: "capcontext-local-replay-dev" });
  port.onMessage.addListener(message => {
    if (message?.kind === "armed") el("state").textContent = "Armed — select your dummy tab";
    else if (message?.kind === "begin") begin();
    else if (message?.kind === "replay-event") accept(message.role, message.event);
    else if (message?.kind === "stage" && started && !stopped && phases[message.stage]) el("phase").textContent = phases[message.stage];
    else if (message?.kind === "end") stop();
  });
  port.onDisconnect.addListener(stop);
  el("stop").disabled = false;
  port.postMessage({ kind: "arm", includeDestination });
});
el("stop").addEventListener("click", stop);
