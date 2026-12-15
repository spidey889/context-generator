const { active, route } = require("../lib/opencode-preview");
const model = "muse-ember-1.1-free";
const fs = require("node:fs");
const { pipeline } = require("node:stream/promises");
const { promisify } = require("node:util");
const run = promisify(require("node:child_process").execFile);

// Shutdown messages often bury the failure. Keep CLI diagnostics from both streams.
function failureDetail(e, apiKey) {
  const lines = [e.stderr, e.stdout, !e.stderr && !e.stdout ? e.message : ""]
    .filter(Boolean).join("\n").replace(/\x1b\[[0-9;]*m/g, "")
    .replaceAll(apiKey, "[hidden]").replace(/Bearer\s+\S+|oc_sk_[\w-]+/gi, "[hidden]")
    .split(/\r?\n/).filter(line => line.trim() && !/watcher stopped/i.test(line));
  const errors = lines.filter(line => !/level=(INFO|DEBUG|TRACE)\b/.test(line)
    || /error|fail|denied|unauthorized|limit reached/i.test(line));
  return (errors.length ? errors : lines).map(line => line.slice(0, 1000)).join("\n").slice(-3200);
}
// Concurrent invocations share /tmp. Unpack the binary once per warm instance,
// but keep each request's HOME, workspace and session files private.
let binaryReady;
function getBinary() {
  if (!binaryReady) binaryReady = (async () => {
    const dir = await fs.promises.mkdtemp("/tmp/preview-bin-");
    const bin = dir + "/opencode-bin";
    try {
      await pipeline(fs.createReadStream(process.cwd() + "/lib/preview-cli.gz"),
        require("node:zlib").createGunzip(), fs.createWriteStream(bin, { mode: 0o500 }));
      return bin;
    } catch (error) {
      await fs.promises.rm(dir, { recursive: true, force: true });
      throw error;
    }
  })().catch(error => { binaryReady = undefined; throw error; });
  return binaryReady;
}
module.exports = async (req, res) => {
  if (!active || req.method !== "POST") return res.status(404).end();
  const { apiKey } = route();
  const cwd = await fs.promises.mkdtemp("/tmp/hi-");
  const start = Date.now();

  try {
    const bin = await getBinary();
    // Require approval for every tool. No auto-approval or interactive input.
    const env = { HOME: cwd, TMPDIR: cwd, BUN_JSC_useJIT: "0", OPENCODE_DISABLE_AUTOUPDATE:"1", OPENCODE_DISABLE_DEFAULT_PLUGINS:"1", OPENCODE_DISABLE_LSP_DOWNLOAD:"1", OPENCODE_DISABLE_SHARE:"1", PATH: process.env.PATH, OPENCODE_API_KEY: apiKey,
      OPENCODE_CONFIG_CONTENT: JSON.stringify({permission: {"*":"ask"}, share:"disabled"}) };
    // Keep preview prompts fixed so callers cannot supply CLI instructions.
    const prompt = req.query?.lines === "100"
      ? Array.from({ length: 100 }, (_, i) => i === 99
        ? "100. Say anything in reply, and mention the bird on line 52."
        : (i+1) + ". At pond " + (i+1) + " I saw a " + ["heron", "kingfisher", "swan", "mallard", "crane"][i%5] + " near the reeds.").join("\n")
      : "hi";
    const sample = ["2000000", "3000000", "3250000", "3500000", "4000000"].includes(req.query?.chars) ? require("./opencode-sample")(0, Number(req.query.chars))
      : req.query?.chars === "1000000" ? require("./opencode-sample")(0, 1000000)
      : req.query?.chars === "350000" ? require("./opencode-sample")(/^[1-5]$/.test(req.query.case) ? Number(req.query.case) : 0) : null;
    // A large transcript exceeds Linux single-argument limits. Use stdin for this test.
    const task = run(bin, ["run","--print-logs","--log-level","info","--model","opencode/"+model,...(sample ? [] : [prompt])],
      { cwd, env, timeout: sample ? 240000 : 90000, killSignal: "SIGKILL" });
    task.child.stdin.on("error", err => { if (err.code !== "EPIPE") task.child.kill(); });
    task.child.stdin.end(sample?.prompt);
    const { stdout } = await task;
    if (sample) return res.json({ model, startedAt: start, chars: sample.chars, turns: sample.turns,
      promptChars: sample.prompt.length, ms: Date.now()-start, ...sample.check(stdout.trim()), reply: stdout.trim().slice(0,12000) });
    res.json({ model, lines: prompt.split("\n").length, reply: stdout.trim().slice(0,500), ms: Date.now()-start });
  } catch (e) {
    res.status(502).json({ startedAt: start, code:e.code, signal:e.signal, ms:Date.now()-start,
      detail: failureDetail(e, apiKey) });
  } finally {
    await fs.promises.rm(cwd, { recursive:true, force:true });
  }
};
module.exports.__test = { getBinary };
