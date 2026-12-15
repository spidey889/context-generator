const { active, route } = require("../lib/opencode-preview");
const model = "muse-ember-1.1-free";
const fs = require("node:fs");
const { pipeline } = require("node:stream/promises");
const { promisify } = require("node:util");
const run = promisify(require("node:child_process").execFile);

module.exports = async (req, res) => {
  if (!active || req.method !== "POST") return res.status(404).end();
  const { apiKey } = route();
  const cwd = await fs.promises.mkdtemp("/tmp/hi-");
  const start = Date.now();
  const bin = cwd + "/opencode-bin";
  try {
    await pipeline(fs.createReadStream(process.cwd() + "/lib/preview-cli.gz"),
      require("node:zlib").createGunzip(), fs.createWriteStream(bin, { mode: 0o700 }));
    // Give the CLI no project files, tools or unrelated Vercel secrets.
    const env = { HOME: cwd, TMPDIR: cwd, BUN_JSC_useJIT: "0", OPENCODE_DISABLE_AUTOUPDATE:"1", OPENCODE_DISABLE_DEFAULT_PLUGINS:"1", OPENCODE_DISABLE_LSP_DOWNLOAD:"1", OPENCODE_DISABLE_SHARE:"1", PATH: process.env.PATH, OPENCODE_API_KEY: apiKey,
      OPENCODE_CONFIG_CONTENT: JSON.stringify({permission: {"*":"deny"}, share:"disabled"}) };
    const task = run(bin, ["run","--print-logs","--log-level","info","--model","opencode/"+model,"hi"],
      { cwd, env, timeout: 90000, killSignal: "SIGKILL" });
    task.child.stdin.end();
    const { stdout } = await task;
    res.json({ model, reply: stdout.trim().slice(0,500), ms: Date.now()-start });
  } catch (e) {
    res.status(502).json({ code:e.code, signal:e.signal, ms:Date.now()-start,
      detail: String(e.stderr || e.stdout || e.message).replaceAll(apiKey,"[hidden]").replace(/Bearer \S+/gi,"[hidden]").slice(-1200) });
  } finally {
    await fs.promises.rm(cwd, { recursive:true, force:true });
  }
};
