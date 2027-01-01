const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const smoke = require("./run-extension-smoke");

// Probe the same sandboxed, windowed browser as the fixtures. The Brave wrapper
// can exit successfully even if the actual browser failed to start.
async function probe(executable, browser = smoke) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "brave-probe-"));
  const { child, port } = await browser.startBrave(profile, [
    "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check",
    "--disable-component-update", "--disable-background-networking", "--new-window",
    "data:text/html,<p>brave-ready</p>"
  ], { executable, timeoutMs: 4000 });
  let page;
  try {
    const target = await smoke.waitFor(async () => (await browser.getTargets(port))
      .find(item => item.type === "page" && item.url.startsWith("data:text/html,")), "cached Brave tab", 3000);
    page = await browser.CdpSession.connect(target.webSocketDebuggerUrl);
    await smoke.waitFor(() => page.evaluate("document.body?.innerText.trim() === 'brave-ready'"), "cached Brave rendering", 2000);
  } finally {
    if (page) {
      await page.call("Browser.close", {}, 1000).catch(() => {});
      page.close();
      await smoke.waitForProcessExit(child, 1000);
    }
    if (child.exitCode === null && !child.signalCode) child.kill();
  }
}

function checkVersion(actual, saved, stable) {
  if (!stable || actual !== saved || !actual.split(/\s+/).some(part => part === stable || part.endsWith("." + stable))) {
    throw new Error("Cached Brave version does not match " + stable);
  }
}

if (require.main === module) {
  const dir = process.argv[2];
  const version = execFileSync(path.join(dir, "brave"), ["--version"], { encoding: "utf8", timeout: 5000 }).trim();
  checkVersion(version, fs.readFileSync(path.join(dir, ".version"), "utf8").trim(), process.env.BRAVE_VERSION);
  probe(path.join(dir, "brave-browser")).then(() => console.log("Using cached " + version));
}

module.exports = { checkVersion, probe };
