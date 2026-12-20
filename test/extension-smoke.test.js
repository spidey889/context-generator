const assert = require("node:assert/strict");
const test = require("node:test");
const { EventEmitter } = require("node:events");
const vm = require("node:vm");
const { clockTest } = require("./helpers/clock");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { CdpSession, dispatchTrustedFixtureInput, waitForProcessExit, startBrave } = require("../scripts/run-extension-smoke.js");

test("Brave startup abandons a stalled profile before retrying, even if its port arrives late", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cap-startup-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profiles = [];
  const stopped = [];
  function launch(_, [flag]) {
    const profile = flag.slice("--user-data-dir=".length);
    assert.deepEqual(stopped, profiles);
    profiles.push(profile);
    fs.mkdirSync(profile);
    const publish = port => fs.writeFileSync(path.join(profile, "DevToolsActivePort"), port + "\n/browser");
    if (profiles.length === 2) publish(9123);
    return Object.assign(new EventEmitter(), { pid: 1, exitCode: null, signalCode: null,
      kill(signal) {
        publish(9122);
        setImmediate(() => { stopped.push(profile); this.signalCode = signal; this.emit("exit"); });
      }
    });
  }
  const result = await startBrave(path.join(root, "profile"), [], { executable: "fake", launch, timeoutMs: 50 });
  assert.equal(result.port, 9123);
  assert.equal(new Set(profiles).size, 2);
  assert.deepEqual(stopped, [profiles[0]]);
});

test("Brave startup fails after two timeouts and never retries a missing executable", async () => {
  let kills = 0;
  const launch = () => Object.assign(new EventEmitter(), { pid: 1, exitCode: null, signalCode: null,
    kill(signal) { kills++; this.signalCode = signal; }
  });
  await assert.rejects(startBrave("unused", [], { executable: "fake", launch, timeoutMs: 0 }), /second launch/);
  assert.equal(kills, 2);
  let attempts = 0;
  await assert.rejects(startBrave("unused", [], { executable: "fake", launch() {
    attempts++;
    const child = new EventEmitter();
    process.nextTick(() => child.emit("error", new Error("ENOENT")));
    return child;
  } }), /ENOENT/);
  assert.equal(attempts, 1);
});

test("Brave startup releases an unconfirmed shutdown without launching another browser", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const captureOutput of [false, true]) {
    const calls = [];
    const onOutput = captureOutput ? () => {} : undefined;
    const pipe = name => Object.assign(new EventEmitter(), {
      destroy() { calls.push(name + " destroyed"); }
    });
    const child = Object.assign(new EventEmitter(), {
      pid: 123,
      exitCode: null,
      signalCode: null,
      stdout: captureOutput ? pipe("stdout") : null,
      stderr: captureOutput ? pipe("stderr") : null,
      kill(signal) { calls.push(signal); return true; },
      unref() { calls.push("unref"); }
    });
    const rejected = assert.rejects(startBrave("unused", [], {
      executable: "fake", onOutput, timeoutMs: 0,
      launch() { calls.push("launch"); return child; }
    }), error => {
      assert.deepEqual(calls, ["launch", "SIGKILL",
        ...(captureOutput ? ["stdout destroyed", "stderr destroyed"] : []), "unref"]);
      assert.match(error.message, /Brave did not stop after startup timeout \(PID 123\)/);
      return true;
    });

    t.mock.timers.tick(4999);
    await Promise.resolve();
    assert.deepEqual(calls, ["launch", "SIGKILL"]);
    t.mock.timers.tick(1);
    await rejected;
    assert.equal(child.listenerCount("exit"), 0);
  }
});

function nativeInputPage(deliveries, { obscured = false, closeOnInput = false } = {}) {
  const listeners = new Map();
  const calls = [];
  let inputs = 0, closed = false;
  const element = { contains: target => target === element,
    focus: () => { document.activeElement = element; },
    getBoundingClientRect: () => ({ x: 10, y: 20, width: 30, height: 40 }) };
  const document = { querySelector: () => element, visibilityState: "visible", hasFocus: () => true,
    elementFromPoint: () => obscured ? {} : element };
  const window = { addEventListener: (type, listener) => listeners.set(type, listener),
    removeEventListener: type => listeners.delete(type) };
  const context = vm.createContext({ window, document, requestAnimationFrame: setImmediate, Promise });
  return {
    calls, listeners, get closed() { return closed; },
    async evaluate(expression) {
      if (closed) throw new Error("DevTools connection closed");
      return vm.runInContext(expression, context);
    },
    async call(method, params = {}) {
      calls.push({ method, params });
      if (method !== "Input.dispatchKeyEvent" && !(method === "Input.dispatchMouseEvent" && params.type === "mouseReleased")) return;
      const delivery = deliveries[inputs++];
      if (!delivery) return;
      const type = method === "Input.dispatchKeyEvent" ? "keydown" : "click";
      listeners.get(type)?.({ isTrusted: true, key: params.key, target: delivery === "wrong" ? {} : element });
      if (closeOnInput) { closed = true; throw new Error("DevTools connection closed"); }
    }
  };
}

clockTest("native smoke input retries a missing click, but never repeats a delivered product action", async () => {
  const page = nativeInputPage([false, true]);
  const previous = nativeInputPage([]);
  await dispatchTrustedFixtureInput(page, { selector: "button", previousSession: previous });
  assert.equal(page.calls.filter(call => call.params.type === "mouseReleased").length, 2);
  assert.deepEqual(previous.calls, [{ method: "Emulation.setFocusEmulationEnabled", params: { enabled: false } }]);
  assert.equal(page.listeners.size, 0);
});

test("native smoke input fails on an obscured or wrong target instead of retrying real actions", async () => {
  for (const obscured of [false, true]) {
    const page = nativeInputPage(["wrong", true], { obscured });
    await assert.rejects(dispatchTrustedFixtureInput(page, { selector: "button" }),
      obscured ? /button is obscured/ : /intended element/);
    assert.equal(page.calls.filter(call => call.params.type === "mouseReleased").length, obscured ? 0 : 1);
    assert.equal(page.listeners.size, 0);
  }
});

clockTest("native smoke Escape retries only missing key delivery and accepts destination closure before acknowledgement", async () => {
  for (const closeOnInput of [false, true]) {
    const page = nativeInputPage([false, true], { closeOnInput });
    await dispatchTrustedFixtureInput(page, { selector: "textarea", key: "Escape", isClosed: async () => page.closed });
    assert.equal(page.calls.filter(call => call.method === "Input.dispatchKeyEvent").length, 2);
  }
});

clockTest("native smoke input stays red when Brave never delivers input", async () => {
  const page = nativeInputPage([]);
  await assert.rejects(dispatchTrustedFixtureInput(page, { selector: "textarea", key: "Escape" }), /after three attempts/);
  assert.equal(page.calls.filter(call => call.method === "Input.dispatchKeyEvent").length, 3);
  assert.equal(page.listeners.size, 0);
});

class FakeSocket {
  constructor() { this.listeners = new Map(); }
  addEventListener(type, listener) { this.listeners.set(type, listener); }
  send(data) { this.sent = JSON.parse(data); }
  reply(data) { this.listeners.get("message")({ data: JSON.stringify(data) }); }
}

test("smoke DevTools commands time out and discard late responses", async () => {
  const socket = new FakeSocket();
  const session = new CdpSession(socket);
  await assert.rejects(session.call("Runtime.evaluate", {}, 10), /DevTools command timed out: Runtime.evaluate/);
  assert.equal(session.pending.size, 0);
  assert.doesNotThrow(() => socket.reply({ id: socket.sent.id, result: {} }));
});

test("smoke DevTools replies and socket closures clear pending commands", async () => {
  const socket = new FakeSocket();
  const session = new CdpSession(socket);
  const result = session.call("Runtime.evaluate");
  socket.reply({ id: socket.sent.id, result: { value: 42 } });
  assert.deepEqual(await result, { value: 42 });
  const closed = session.call("Runtime.evaluate");
  socket.listeners.get("close")();
  await assert.rejects(closed, /DevTools connection closed/);
  assert.equal(session.pending.size, 0);
});

test("smoke rejects malformed expressions and synchronous socket failures locally", async () => {
  const socket = new FakeSocket();
  const session = new CdpSession(socket);
  await assert.rejects(session.evaluate("'literal with\nnewline'"), /Invalid or unexpected token/);
  assert.equal(socket.sent, undefined);
  socket.send = () => { throw new Error("Socket not open"); };
  await assert.rejects(session.call("Runtime.evaluate"), /Socket not open/);
  assert.equal(session.pending.size, 0);
});

test("smoke shutdown handles exited, signalled and hung browsers without leftover listeners", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = () => Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
  await waitForProcessExit(null, 20);
  for (const outcome of [{ exitCode: 0 }, { signalCode: "SIGTERM" }]) {
    const stopped = Object.assign(child(), outcome);
    await waitForProcessExit(stopped, 20);
    assert.equal(stopped.listenerCount("exit"), 0);
  }
  const exiting = child();
  const exited = waitForProcessExit(exiting, 20);
  assert.equal(exiting.listenerCount("exit"), 1);
  exiting.emit("exit", 0);
  await exited;
  assert.equal(exiting.listenerCount("exit"), 0);

  const hung = child();
  let finished = false;
  const deadline = waitForProcessExit(hung, 20).then(() => { finished = true; });
  t.mock.timers.tick(19);
  await Promise.resolve();
  assert.equal(finished, false, "A running browser retains its shutdown grace period.");
  t.mock.timers.tick(1);
  await deadline;
  assert.equal(hung.listenerCount("exit"), 0);
  assert.doesNotThrow(() => hung.emit("exit", null, "SIGTERM"));
});
