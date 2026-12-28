const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

function project() {
  const data = JSON.parse(execFileSync("hog", ["--no-telemetry", "--raw", "api", "call", "project-get"], {
    encoding: "utf8", windowsHide: true
  }));
  if (!/^phc_[\w-]{15,}$/.test(data.api_token) || data.api_host !== "https://us.i.posthog.com" ||
      !data.session_recording_opt_in || data.id !== 350534) throw Error("Expected the configured US replay project 350534.");
  return data.api_token;
}

// Instrument only the disposable unpacked copy. Fail if a lifecycle hook moves.
function instrument(dir, token) {
  const file = name => path.join(dir, name);
  const manifest = JSON.parse(fs.readFileSync(file("manifest.json"), "utf8"));
  const entry = manifest.content_scripts.find(e => e.js.includes("platform-content.js"));
  if (!entry || manifest.background.service_worker !== "background.js") throw Error("Extension entry points changed");
  let code = fs.readFileSync(file("platform-content.js"), "utf8").replace(/\r\n/g, "\n");
  function hook(anchor, add) {
    if (code.split(anchor).length !== 2) throw Error("Expected one hook at " + anchor);
    code = code.replace(anchor, () => anchor + "\n" + add);
  }
  hook("toggleDestinationSheet({ pointer });",
    "      if (event.isTrusted && isDestinationSheetOpen()) transferReplay.open();");
  hook("function hideDestinationSheet({ immediate = false, preserveBackdrop = false, restoreFocus = true } = {}) {",
    "    transferReplay.closePicker();");
  hook('markTransferTrace(trace, "destination click", { destination: destinationId });',
    "    transferReplay.select(trace.id);");
  hook("trace.completed = true;",
    "    transferReplay.finishSource(trace.id, telemetryFailureReason || trace.cancelled);");
  hook("const finishStatus = showDestinationPasteStatus() || (() => {});",
    "      transferReplay.arrive(message.transferId, message.text);");
  hook("destinationCopyDismissed = true;", "              transferReplay.end(message.transferId, 'dismissed');");
  hook("if (userSent) stopWaitingForBackup();", "          transferReplay.pasted(message.transferId);");
  hook("finishStatus([\"user_cancelled\", \"destination_chat_changed\"].includes(error.code) || error.destinationCopyShown || isSignInRecovery(error) ? null : false);",
    "          transferReplay.end(message.transferId, 'paste_failed');");
  hook('if (!landing() && !hasSavedSourceConversation()) { phase = "unsupported_route";',
    "      transferReplay.end(transferId, 'unsupported_route');");
  hook('function stop(reason = "stopped") {', "      transferReplay.end(transferId, 'observation_ended');");
  hook("      count = next;", "      transferReplay.turn(transferId, count);");
  fs.writeFileSync(file("platform-content.js"), code);
  const bundle = path.join(path.dirname(require.resolve("@rrweb/record")), "record.umd.min.cjs");
  fs.copyFileSync(bundle, file("rrweb.js"));
  fs.copyFileSync(path.join(__dirname, "capture.js"), file("transfer-replay.js"));
  entry.js.splice(entry.js.indexOf("platform-content.js"), 0, "rrweb.js", "transfer-replay.js");
  manifest.name += " (PostHog replay test)";
  fs.writeFileSync(file("manifest.json"), JSON.stringify(manifest, null, 2));
  const worker = fs.readFileSync(path.join(__dirname, "worker.js"), "utf8");
  fs.appendFileSync(file("background.js"), "\n;(" + worker + ")(" + JSON.stringify(token) + ");\n");
}

if (require.main === module) {
  const root = path.resolve(__dirname, "../..");
  const token = project();
  const dist = path.join(root, "dist");
  fs.mkdirSync(dist, { recursive: true });
  const output = fs.mkdtempSync(path.join(dist, "transfer-replay-"));
  fs.cpSync(path.join(root, "extension"), output, { recursive: true,
    filter: f => !/\.zip$|local-preview-auth\.js$/i.test(f) });
  instrument(output, token);
  console.log("Personal unpacked test only. Pasted context goes to PostHog project 350534. Never distribute this folder.\n" + output);
}
module.exports = { instrument, project };
