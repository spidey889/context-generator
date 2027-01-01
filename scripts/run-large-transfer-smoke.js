// Installed Brave + native 4M/8M capture + real part/receipt endpoint. Only the
// upstream model is synthetic; credentials, telemetry and profile stay local.
process.env.CAP_CONTEXT_JSON_SMOKE = "deepseek";
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const { fixtures } = require("../test/network-json-fixtures");
const { CdpSession, waitForProcessExit, createSmokeExtension, startBrave,
  getTargets, waitFor, serveEmptyUserNotice } = require("./run-extension-smoke");
const largeHandler = require("../api/large-summary");
// Keep this mode free of worker debugging: attaching a debugger changes MV3
// lifetime and masked the zero-request preparation failure in investigation.
const lateTimeoutSmoke = process.env.CAP_CONTEXT_LARGE_SLOW_SMOKE === "timeout";
const backupKeySmoke = process.env.CAP_CONTEXT_LARGE_BACKUP_SMOKE === "1";
const slowProviderMs = process.env.CAP_CONTEXT_LARGE_SLOW_SMOKE === "1" || lateTimeoutSmoke ? 30000 : 0;
const finalSummary = 'Verified final handoff: preserve the accepted implementation, all decisions and unresolved work. '
  + 'Continue the latest request by testing the complete transfer before any release.\n\nNext step:\n\n'
  + 'Reply only: "Context loaded. Let\'s pick up right where you left off." Then wait for the user.';

async function scenario(failPart, failTransport = false, interruptedPhase = null, mixed = false) {
  const fixture = fixtures("deepseek", "smoke", 1);
  const prefix = "DeepSeek conversation:\n\nUser: ", tail = "\n\nAssistant: Keep the complete conversation and test recovery.  \r\n";
  const pattern = "  Decision: preserve source text and Unicode 世界 🕷️.\r\n";
  // Exercise 8M success and recovery while keeping interrupted retries at the old boundary.
  const transcriptChars = mixed ? 2000000 : lateTimeoutSmoke ? 3006871 : interruptedPhase || failTransport ? 4000000 : 8000000;
  const size = transcriptChars - prefix.length - tail.length;
  const text = (pattern.repeat(Math.ceil(size / pattern.length))).slice(0, size - 3) + " \r\n";
  const transcript = prefix + text + tail;
  assert.equal(transcript.length, transcriptChars);
  fixture.data.data.biz_data.chat_messages[0].fragments = [{ type: "REQUEST", content: text }];
  fixture.data.data.biz_data.chat_messages[1].fragments = [{ type: "RESPONSE", content: tail.slice("\n\nAssistant: ".length) }];
  const requests = [], reports = [], upstreamPartIndices = new Map();
  let bodyInterrupted = false;
  let providerCalls = 0, routeRequests = 0, decisions = 0;
  let primaryKeyCalls = 0, backupKeyCalls = 0;
  const env = { ...process.env }, nativeFetch = global.fetch;
  process.env.OPENROUTER_API_KEY = "synthetic-smoke-key";
  process.env.TELEMETRY_SIGNING_KEY = "synthetic-large-transfer-smoke-signing-key-only";
  process.env.OPENROUTER_ENABLED = "true";
  delete process.env.TOKENHARBOR_API_KEY;
  delete process.env.TOKENHARBOR_BACKUP_API_KEY;
  if (lateTimeoutSmoke) {
    process.env.TOKENHARBOR_API_KEY = "synthetic-smoke-backup";
    process.env.TOKENHARBOR_ENABLED = "true";
  }
  if (backupKeySmoke) {
    process.env.TOKENHARBOR_API_KEY = "synthetic-limited-key";
    process.env.TOKENHARBOR_BACKUP_API_KEY = "synthetic-working-key";
    process.env.TOKENHARBOR_ENABLED = "true";
  }
  process.env.SUMMARY_ROUTING_V2 = "true";
  process.env.GEMINI_DECISION_API_KEY = "synthetic-decision-key";
  delete process.env.LARGE_SUMMARY_ENABLED;
  delete process.env.SUPABASE_TELEMETRY_FUNCTION_URL;
  largeHandler.__test.resetRateLimit();
  global.fetch = async (input, options) => {
    if (String(input) === "https://generativelanguage.googleapis.com/v1beta/decisions") {
      decisions++;
      return Response.json({ answers: { route: { type: "choice", choice: "coding", confidence: 0.95 } } });
    }
    if (String(input) === "https://openrouter.ai/api/v1/chat/completions"
        || (lateTimeoutSmoke || backupKeySmoke) && String(input) === "https://tokenharbor.ai/v1/chat/completions") {
      providerCalls++;
      if (backupKeySmoke) {
        if (String(input).includes("openrouter")) return new Response("", { status: 503 });
        if (options.headers.Authorization === "Bearer synthetic-limited-key") {
          primaryKeyCalls++;
          return new Response("", { status: 429 });
        }
        assert.equal(options.headers.Authorization, "Bearer synthetic-working-key");
        backupKeyCalls++;
      }
      // Let the first eight succeed and the remaining provider deadlines
      // expire. No worker debugger or synthetic client-side timeout is used.
      const inputPart = lateTimeoutSmoke ? JSON.parse(JSON.parse(options.body).messages[1].content).conversation : null;
      if (lateTimeoutSmoke && upstreamPartIndices.get(inputPart) >= 8) return new Promise((_resolve, reject) => {
        const abort = () => reject(options.signal.reason);
        options.signal.addEventListener("abort", abort, { once: true });
        if (options.signal.aborted) abort();
      });
      if (slowProviderMs) await new Promise(resolve => setTimeout(resolve, slowProviderMs));
      if (failPart && !lateTimeoutSmoke) return new Response("synthetic provider rejection", { status: 503 });
      return new Response(JSON.stringify({ choices: [{ message: { content: finalSummary }, finish_reason: "stop" }] }), { status: 200 });
    }
    assert.ok(String(input).startsWith("http://127.0.0.1:"), "Smoke must not contact an external service.");
    return nativeFetch(input, options);
  };
  const server = http.createServer(async (req, res) => {
    if (serveEmptyUserNotice(req, res)) return;
    try {
      const url = new URL(req.url, "http://localhost");
      if (url.pathname === "/api/large-summary") {
        const chunks = []; for await (const chunk of req) chunks.push(chunk);
        if (req.method === "POST") {
          req.body = JSON.parse(Buffer.concat(chunks));
          req.query = Object.fromEntries(url.searchParams);
          res.status = code => { res.statusCode = code; return res; };
          res.json = body => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(body)); return res; };
          // The decision sample precedes the batch and has no part or final phase.
          if (req.query.cc_route === "1") {
            routeRequests++;
            // A reset before headers can replay the POST on a reused browser socket.
            // Reject routing once and reserve the transport failure for the parts.
            if (failTransport) return res.status(503).json({ code: "service_busy" });
            return await largeHandler(req, res);
          }
          requests.push(req.body);
          if (lateTimeoutSmoke && req.body.large.phase === "part") upstreamPartIndices.set(req.body.conversation, req.body.large.index);
        }
        // Reproduce a connection ending before the backend calls any model.
        if (failTransport) { res.destroy(); return; }
        if (mixed && [1, 6].includes(req.body.large.index)) {
          res.writeHead(502, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ code: "summary_failed" }));
          return;
        }
        if (!bodyInterrupted && req.body.large.phase === interruptedPhase
            && (interruptedPhase === "final" || req.body.large.index === 3)) {
          bodyInterrupted = true;
          // Send valid headers/control, then cut the actual browser body read.
          // Even a received result is untrusted until the NDJSON stream ends.
          const partial = '{"type":"reset"}\n{"type":"result","data":{"summary":"PRIVATE_INCOMPLETE_RESULT","receipt":"invalid"}}\n';
          // Deliver the result before truncating the stream. A hard reset during
          // concurrent uploads can discard the queued bytes on a busy runner.
          res.writeHead(200, { "Content-Type": "application/x-ndjson",
            "Content-Length": Buffer.byteLength(partial) + 1, Connection: "close" });
          res.write(partial, () => setTimeout(() => res.end(), 1000));
          return;
        }
        return await largeHandler(req, res);
      }
      if (req.method === "POST") {
        const chunks = []; for await (const chunk of req) chunks.push(chunk);
        assert.equal(url.pathname, "/api/telemetry", "Large transfers must never use the ordinary summary endpoint.");
        reports.push(JSON.parse(Buffer.concat(chunks))); res.writeHead(204); res.end(); return;
      }
      if (url.pathname.includes("history_messages")) {
        res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(fixture.data)); return;
      }
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(url.pathname === "/destination"
        ? `<html><body><main><h1>ChatGPT transfer fixture</h1><form><textarea id="prompt-textarea" aria-label="Ask ChatGPT" style="width:90vw;height:60vh"></textarea><button type="button" id="send">Send</button></form></main><script>window.sendClicks=0;document.getElementById('send').onclick=()=>window.sendClicks++;</script></body></html>`
        : `<html><body><main><textarea placeholder="Message DeepSeek"></textarea></main><script>localStorage.setItem('userToken',JSON.stringify({value:'SYNTHETIC_TOKEN'}));</script></body></html>`);
    } catch (error) {
      if (req.aborted || res.destroyed) return; // Failed parts cancel sibling uploads.
      res.statusCode = 500; res.end("Synthetic fixture error"); console.error(error);
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "cap-large-transfer-")), profile = path.join(temp, "profile");
  let child, source, destination;
  try {
    const extension = await createSmokeExtension(temp, origin);
    const contentPath = path.join(extension, "platform-content.js");
    const content = await fs.readFile(contentPath, "utf8");
    await fs.writeFile(contentPath, content.replace('startDestinationTransfer("claude"); return true;', 'startDestinationTransfer("chatgpt"); return true;'));
    const url = `${origin}/a/chat/s/smoke?__cap_context_smoke_platform=deepseek`;
    // Isolated test windows can be occluded by the owner's active window.
    // Keep native-capture timers/frames running without changing production.
    const started = await startBrave(profile, [`--disable-extensions-except=${extension}`,
      `--load-extension=${extension}`, "--remote-debugging-port=0", "--remote-allow-origins=*", "--no-first-run",
      "--no-default-browser-check", "--disable-component-update", "--disable-background-networking",
      "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
      "--new-window", url]);
    child = started.child;
    const port = started.port;
    const target = await waitFor(async () => (await getTargets(port)).find(t => t.type === "page" && t.url === url), "large source tab");
    source = await CdpSession.connect(target.webSocketDebuggerUrl); await source.call("Runtime.enable");
    await source.call("Page.bringToFront");
    const context = await waitFor(() => source.getExtensionContextId(), "large source extension");
    await waitFor(() => source.evaluate('typeof window.__capSmokeStartDomTransfer === "function"', context), "transfer helper");
    await source.evaluate("window.__capSmokeStartDomTransfer()", context);
    const terminal = await waitFor(() => reports.find(r => ["failed", "succeeded"].includes(r.status)), "large terminal report", slowProviderMs ? 320000 : 60000);
    assert.equal(terminal.status, failPart ? "failed" : "succeeded", `Unexpected transfer outcome: ${terminal.failure_reason}`);
    assert.equal(terminal.character_count, transcript.length);
    assert.equal(routeRequests, transcriptChars <= 4000000 ? 1 : 0);
    assert.equal(decisions, failTransport ? 0 : routeRequests);
    assert.ok(requests.length >= 1);
    assert.ok(requests.every(r => r.large.totalChars === transcript.length && r.large.transferId === terminal.attempt_id));
    const finals = requests.filter(r => r.large.phase === "final");
    const dest = (await getTargets(port)).find(t => t.type === "page" && t.url.startsWith(origin + "/destination"));
    if (dest) { destination = await CdpSession.connect(dest.webSocketDebuggerUrl); await destination.call("Runtime.enable"); }
    if (failPart) {
      assert.equal(finals.length, 0);
      assert.equal(terminal.failure_reason, "summary_failed");
      assert.equal(terminal.diagnostics.summary_mode, "local_fallback");
      const failure = terminal.diagnostics.summary_response_failures?.[0];
      assert.ok(failure, "The actual source/outbox flow must retain the large-request failure.");
      assert.equal(failure.reason, failTransport ? "fetch_failed" : "service_rejected");
      assert.equal(terminal.diagnostics.summary_error_code, lateTimeoutSmoke ? "summary_timeout"
        : failTransport ? "summary_transport_failed" : "summary_failed");
      if (lateTimeoutSmoke) {
        const indices = requests.filter(r => r.large.phase === "part").map(r => r.large.index);
        assert.equal(new Set(indices).size, 12);
        assert.equal(indices.filter(i => i < 8).length, 8, "Never repeat successful parts during late timeouts.");
      }
      if (failTransport) {
        assert.equal(providerCalls, 0);
        assert.equal(failure.http_status, undefined);
      }
      const recovery = await source.evaluate(`(() => {
        const get = id => document.getElementById('context-generator-fallback-' + id);
        if (get('short')?.getAttribute('aria-pressed') !== 'true' ||
            get('text').textContent !== get('modal').contextGeneratorCopyText ||
            get('text').textContent.length > 80000) throw new Error('Expected shortened ChatGPT recovery');
        get('full').click();
        if (get('text').textContent !== get('modal').contextGeneratorCopyText) throw new Error('Full preview mismatch');
        return window.__largeRecovery = get('modal').contextGeneratorCopyText;
      })()`, context);
      assert.ok(recovery?.includes(transcript), "Copy recovery must preserve every source character, including CRLF and surrounding whitespace.");
      // Stub only this isolated world's clipboard to avoid touching the owner's
      // clipboard and verify that the actual Copy button bypasses textarea CRLF normalization.
      // Compare in Brave so the same 4M/8M string crosses DevTools only once.
      const copied = await source.evaluate(`(() => {
        const expected = window.__largeRecovery;
        delete window.__largeRecovery;
        let exact = false;
        Object.defineProperty(navigator, 'clipboard', { configurable: true,
          value: { writeText(text) { exact = text === expected; return Promise.resolve(); } } });
        document.getElementById('context-generator-fallback-copy').click();
        return exact;
      })()`, context);
      assert.equal(copied, true, "Copy must preserve the exact full recovery text.");
      if (destination) assert.equal(await destination.evaluate("document.getElementById('prompt-textarea').value"), "", "Never auto-paste the full fallback.");
    } else if (mixed) {
      assert.equal(finals.length, 0);
      assert.equal(terminal.diagnostics.summary_mode, "local_fallback");
      assert.equal(terminal.summary_proof, undefined);
      assert.deepEqual(requests.map(r => r.large.index).sort(), [0, 1, 1, 2, 3, 4, 5, 6, 6, 7]);
      const pasted = await destination.evaluate("document.getElementById('prompt-textarea').value");
      assert.equal(pasted.split("Verified final handoff").length - 1, 6);
      for (const index of [1, 6]) {
        const original = requests.find(r => r.large.index === index).conversation;
        assert.ok(pasted.includes(`Part ${index + 1} of 8 (original text)\n` + original.replaceAll("\r\n", "\n")));
      }
    } else {
      assert.equal(finals.length, interruptedPhase === "final" ? 2 : 1);
      const partRequests = requests.filter(r => r.large.phase === "part");
      const parts = [...new Map(partRequests.map(r => [r.large.index, r])).values()].sort((a, b) => a.large.index - b.large.index);
      assert.equal(parts.length, finals[0].large.total);
      if (transcriptChars === 8000000)
        assert.deepEqual(parts.map(part => part.conversation.length), [2000000, 2000000, 2000000, 2000000]);
      assert.equal(partRequests.length, parts.length + (interruptedPhase === "part" ? 1 : 0));
      assert.equal(parts.map(r => r.conversation).join(""), transcript, "All source text must appear once, in order.");
      let offset = 0; for (const part of parts) { assert.equal(part.large.offset, offset); offset += part.conversation.length; }
      if (backupKeySmoke) {
        assert.equal(backupKeyCalls, parts.length + 1);
        assert.ok(primaryKeyCalls >= 1 && primaryKeyCalls <= parts.length, "Only the initial concurrent batch may encounter primary quota.");
        assert.equal(providerCalls, 2 * (parts.length + 1) + primaryKeyCalls);
      } else assert.equal(providerCalls, parts.length + 1);
      assert.ok(destination, "Successful summary opens the destination.");
      assert.equal(await destination.evaluate("document.getElementById('prompt-textarea').value"), finalSummary);
      if (interruptedPhase) {
        const failedRequests = requests.filter(r => r.large.phase === interruptedPhase && (interruptedPhase === "final" || r.large.index === 3));
        assert.equal(failedRequests.length, 2, "Retry exactly the disconnected request.");
        assert.deepEqual(failedRequests[0], failedRequests[1], "Keep text, identity and verified parts unchanged on retry.");
        const failure = terminal.diagnostics.summary_response_failures?.[0];
        assert.equal(failure?.reason, "body_read_failed");
        assert.equal(failure.final_result, true);
        assert.equal(failure.eof, false);
        assert.ok(terminal.diagnostics.large_summary_requests.every(entry => entry.stage === "completed"));
      }
    }
    if (destination) assert.equal(await destination.evaluate("window.sendClicks"), 0);
    assert.doesNotMatch(JSON.stringify(reports), /SYNTHETIC_TOKEN|Decision: preserve source text|Verified final handoff|PRIVATE_INCOMPLETE_RESULT|receipt/);
    console.log(`PASS ${transcriptChars} chars ${mixed ? "mixed original and summary paste" : backupKeySmoke ? "quota cooldown, backup key and final paste" : interruptedPhase ? `interrupted ${interruptedPhase} recovery and final paste` : lateTimeoutSmoke ? "8/12 then provider-timeout recovery" : failTransport ? "zero-provider connection failure diagnosis" : failPart ? "failed-part recovery" : "native capture and final paste"}: ${requests.length} bounded requests, ${providerCalls} synthetic provider calls, no Send or external telemetry.`);
  } catch (error) {
    console.error(JSON.stringify({ requestPhases: requests.map(r => r.large.phase), providerCalls,
      reports: reports.map(r => ({ status: r.status, stage: r.last_stage, reason: r.failure_reason, diagnostics: r.diagnostics })),
      source: source ? await source.evaluate(`({ error: document.getElementById('context-generator-error-text')?.textContent,
        fallback: Boolean(document.getElementById('context-generator-fallback-modal')) })`).catch(() => null) : null,
      browserErrors: source?.events.filter(event => event.method === "Runtime.exceptionThrown") }, null, 2));
    throw error;
  } finally {
    if (source) { try { await source.call("Browser.close", {}, 5000); } catch {} }
    source?.close(); destination?.close(); child?.kill(); if (child) await waitForProcessExit(child, 5000);
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    global.fetch = nativeFetch;
    for (const key of Object.keys(process.env)) if (!Object.hasOwn(env, key)) delete process.env[key];
    Object.assign(process.env, env);
    if (!path.resolve(temp).startsWith(path.resolve(os.tmpdir()) + path.sep)) throw new Error("Unsafe smoke cleanup path.");
    await fs.rm(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  }
}
async function run() {
  if (process.env.CAP_CONTEXT_LARGE_MIXED_SMOKE === "1") { await scenario(false, false, null, true); return; }
  if (backupKeySmoke) { await scenario(false); return; }
  if (lateTimeoutSmoke) { await scenario(true); return; }
  await scenario(false);
  if (!slowProviderMs) { await scenario(true); await scenario(true, true); await scenario(false, false, "part"); await scenario(false, false, "final"); }
}
if (require.main === module) run().catch(error => { console.error(error); process.exitCode = 1; });
