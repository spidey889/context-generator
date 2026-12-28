import posthog from "posthog-js/dist/module.full.no-external";

import { SAFE_URL, onlySafeReplay } from "./guard.cjs";
const HOSTS = Object.freeze({ us: "https://us.i.posthog.com", eu: "https://eu.i.posthog.com" });
const el = id => document.getElementById(id);
const messages = el("messages");
const fixtures = messages.innerHTML;
let started = false;
let stopping = false;
let tick = null;

function appendDummyMessage(role, content) {
  const article = document.createElement("article");
  article.className = "message " + (role === "You" ? "user-message" : "assistant-message");
  const label = document.createElement("span");
  label.className = "role";
  label.textContent = role;
  const bubble = document.createElement("div");
  bubble.className = "bubble";
  bubble.textContent = role === "You" ? "What is the next example?" : "This is a second synthetic answer.";
  const privateBlock = document.createElement("div");
  privateBlock.className = "ph-no-capture";
  const privateText = document.createElement("span");
  privateText.textContent = content;
  privateText.dataset.messageId = "CC_DUMMY_DYNAMIC_ID_23AF";
  privateBlock.append(privateText);
  bubble.append(privateBlock);
  article.append(label, bubble);
  messages.append(article);
}

el("new-chat").addEventListener("click", () => {
  messages.innerHTML = fixtures;
  el("transfer-status").textContent = "Ready";
});
el("send").addEventListener("click", () => {
  appendDummyMessage("You", "CC_DUMMY_NEXT_6B99: Fixed synthetic follow-up.");
  appendDummyMessage("Demo AI", "CC_DUMMY_ANSWER_12BD: Fixed synthetic response.");
  el("draft").value = "CC_DUMMY_INPUT_CHANGED_44EE";
});
el("transfer").addEventListener("click", () => {
  el("transfer-status").textContent = "Preparing";
  setTimeout(() => { el("transfer-status").textContent = "Transferred (simulation)"; }, 600);
});

el("start").addEventListener("click", () => {
  if (started || stopping) return;
  const token = el("project-token").value.trim();
  const host = HOSTS[el("region").value];
  if (!host || !/^phc_[A-Za-z0-9_-]{12,120}$/.test(token)) {
    el("setup-status").textContent = "Enter a public phc_ project token, not a personal or secret key.";
    return;
  }
  const extensionPage = location.protocol === "chrome-extension:" && location.pathname === "/fixture.html";
  const mockPage = __LOCAL_SMOKE__ && location.protocol === "http:" && location.hostname === "127.0.0.1" && location.pathname === "/fixture.html";
  if ((!extensionPage && !mockPage) || location.search || location.hash) {
    el("setup-status").textContent = "Open the dedicated unpacked test extension page without URL parameters.";
    return;
  }
  started = true;
  // Credentials are never rendered into a recorder-accessible DOM. Remove the
  // entire setup panel before initialising anything; do not persist the token.
  el("project-token").value = "";
  el("setup").remove();
  el("stop").disabled = false;
  el("recording-status").textContent = "Starting test recorder…";
  try {
    posthog.init(token, {
      api_host: host,
      ui_host: host,
      persistence: "memory",
      person_profiles: "never",
      // The only traffic is a deliberately synthetic lab test; accept headless smoke browsers.
      opt_out_useragent_filter: true,
      capture_pageview: false,
      capture_pageleave: false,
      autocapture: false,
      disable_external_dependency_loading: true,
      disable_surveys: true,
      disable_product_tours: true,
      disable_web_experiments: true,
      disable_conversations: true,
      disable_web_vitals: true,
      disable_session_recording: true,
      capture_performance: false,
      capture_heatmaps: false,
      capture_dead_clicks: false,
      capture_exceptions: false,
      enable_recording_console_log: false,
      advanced_disable_feature_flags_on_first_load: true,
      get_current_url: () => SAFE_URL,
      before_send: onlySafeReplay,
      session_recording: {
        blockClass: "ph-no-capture",
        blockSelector: ".ph-no-capture, input, textarea, select, iframe, img, video, canvas",
        maskAllInputs: true,
        maskTextSelector: ".ph-no-capture",
        maskTextFn: () => "████████",
        maskInputFn: () => "████████",
        compress_events: false,
        recordHeaders: false,
        recordBody: false,
        maskCapturedNetworkRequestFn: () => ({ name: SAFE_URL }),
        recordCanvas: false,
        recordCrossOriginIframes: false,
      },
    });
    posthog.startSessionRecording();
    tick = setInterval(() => {
      if (posthog.sessionRecordingStarted()) el("recording-status").textContent = "Recording this dummy page";
    }, 500);
  } catch {
    el("recording-status").textContent = "Recorder could not start";
    el("stop").disabled = true;
  }
});
el("stop").addEventListener("click", () => {
  if (!started || stopping) return;
  stopping = true;
  clearInterval(tick);
  posthog.stopSessionRecording();
  el("recording-status").textContent = "Stopped. Reload this page to start another test.";
  el("stop").disabled = true;
});
