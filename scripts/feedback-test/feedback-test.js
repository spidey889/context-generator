(() => {
  const button = document.getElementById("reset"), status = document.getElementById("status");
  let busy = false;
  const explain = state => {
    if (state?.reset) return "Reset complete. Open an AI chat and make a new transfer.";
    if (state?.ready) return "Ready to reset this test build.";
    switch (state?.reason) {
      case "close_ai_tabs": return "Close all AI tabs in this test profile, then return here.";
      case "pending_outbox": return "Waiting for saved reports to be delivered. Do not delete them; try again shortly.";
      case "pending_feedback": return "A first-transfer feedback check is still pending. Let it finish before resetting.";
      case "pending_transfer": return "A transfer or delivery is still active. Let it finish before resetting.";
      case "consent_disabled": return "Telemetry is disabled. Reset is unavailable without its normal consent.";
      case "not_test_build": return "Reset is only available in the dedicated unpacked test build.";
      default: return "Could not check safely. Reload the test build and try again.";
    }
  };
  async function request(type) {
    try { return await chrome.runtime.sendMessage({ type }); }
    catch { return { allowed: false, reason: "storage_unavailable" }; }
  }
  async function preview() {
    if (busy) return;
    const state = await request("DEV_FEEDBACK_TEST_PREVIEW");
    if (busy) return;
    status.textContent = explain(state);
    button.disabled = !state?.allowed;
  }
  button.addEventListener("click", async event => {
    if (!event.isTrusted || busy) return;
    busy = true;
    button.disabled = true;
    const state = await request("DEV_FEEDBACK_TEST_PREVIEW");
    if (!state?.ready || !window.confirm("Reset only this dedicated feedback-test installation? Existing test records stay in the database.")) {
      status.textContent = explain(state);
      busy = false;
      button.disabled = !state?.allowed;
      return;
    }
    const result = await request("DEV_FEEDBACK_TEST_RESET");
    status.textContent = explain(result);
    busy = false;
    button.disabled = !result?.allowed;
  });
  window.addEventListener("focus", preview);
  preview();
})();
