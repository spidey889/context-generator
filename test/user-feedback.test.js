const test = require("node:test");
const assert = require("node:assert/strict");
const { createDelivery, showCard, validQuestion, STORAGE } = require("../extension/user-feedback");

const INSTALL = "context-generator-install-id-v1";
const install = "b22a4567-3873-4ba3-b2b2-f03c20698aeb";
const id = "9f5c59ec-8641-4ae1-bee5-dcdc939b020b";
const feedback = { id, question: "Why did you transfer again?", options: ["Fresh chat", "Missing details"], allow_text: true };
const sender = tabId => ({ tab: { id: tabId }, documentId: "doc" + tabId });
const submit = { feedback_id: id, event: "submit", option_index: 0, text: "A short reply" };
const skip = { feedback_id: id, event: "skip" };

function fixture() {
  const data = { [INSTALL]: install }, log = [], calls = [], cards = new Map(), liveTabs = new Set([1, 2]);
  let current = 100000, online = true, consent = true, completed = false;
  let allowDisplay = true, missingRoute = false;
  let ownerWrite;
  const copy = structuredClone;
  const chrome = {
    storage: { local: {
      get: async keys => Object.fromEntries(keys.map(key => [key, copy(data[key])])),
      set: async values => { if (values[STORAGE]?.owner) await ownerWrite?.(); Object.assign(data, copy(values)); },
      remove: async key => { delete data[key]; }
    } },
    tabs: { sendMessage: async (tab, message, options) => {
      assert.equal(options.documentId, "doc" + tab);
      if (!liveTabs.has(tab)) throw new Error("No tab with id");
      if (message.type === "CHECK_USER_FEEDBACK_CARD") return { shown: cards.get(tab) === message.feedbackId };
      assert.equal(message.type, "SHOW_USER_FEEDBACK");
      if (allowDisplay) cards.set(tab, message.feedback.id);
      return { shown: allowDisplay };
    } }
  };
  function make() {
    return createDelivery({ chrome, endpoint: () => "https://fixture.invalid/api/user-feedback",
      now: () => current, hasConsent: async () => consent, log: (...args) => log.push(args),
      fetchImpl: async (_url, request) => {
        const body = JSON.parse(request.body);
        calls.push(body);
        assert.equal(body.install_id, install);
        if (!online) throw new Error("PRIVATE_NETWORK_BODY");
        if (body.event) {
          if (missingRoute) return new Response("Not found", { status: 404 });
          completed = true; return new Response(null, { status: 204 });
        }
        return new Response(JSON.stringify({ feedback: completed ? null : feedback }));
      }
    });
  }
  return { data, log, calls, cards, liveTabs, make, tick: () => { current += 60001; },
    online: value => { online = value; }, consent: value => { consent = value; },
    allowDisplay: value => { allowDisplay = value; }, missingRoute: value => { missingRoute = value; },
    holdOwnerWrite: fn => { ownerWrite = fn; } };
}

test("one matching question across simultaneous tabs; closure without a reply leaves it pending", async () => {
  const f = fixture();
  const worker = f.make();
  const [one, two] = await Promise.all([worker.check(sender(1)), worker.check(sender(2))]);
  assert.deepEqual([one.shown, two.shown], [true, false]);
  assert.equal(f.calls.length, 1);
  assert.equal((await worker.respond(sender(2), submit)).accepted, false, "a different document cannot reply");
  f.liveTabs.delete(1);
  f.cards.delete(1);
  // Durable ownership is restored by a new worker, then checked against
  // the old document. The server has not consumed the question.
  f.tick();
  assert.equal((await f.make().check(sender(2))).shown, true);
  assert.equal(f.cards.get(2), id);
  assert.equal(f.calls.filter(call => call.event).length, 0);
});

test("the question remains eligible when the chat cannot show it yet", async () => {
  const f = fixture(), worker = f.make();
  f.allowDisplay(false);
  assert.equal((await worker.check(sender(1))).shown, false);
  assert.equal(f.data[STORAGE].owner, undefined);
  f.allowDisplay(true);
  assert.equal((await worker.check(sender(2))).shown, true);
  assert.equal(f.calls.length, 1, "reuse the worker's bounded one-minute lookup");
});

test("offline lookup retries when the user returns; no raw network error reaches logs", async () => {
  const f = fixture(), worker = f.make();
  f.online(false);
  assert.equal((await worker.check(sender(1))).shown, false);
  assert.equal((await worker.check(sender(2))).shown, false);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.log[0], ["cap_context_user_feedback", { stage: "extension", reason: "request_failed" }]);
  assert.doesNotMatch(JSON.stringify(f.log), /PRIVATE_NETWORK_BODY/);
  f.online(true);
  f.tick();
  assert.equal((await worker.check(sender(1))).shown, true);
});

test("explicit reply is saved before closing and retried after network failure and worker restart", async () => {
  const f = fixture(), worker = f.make();
  assert.equal((await worker.check(sender(1))).shown, true);
  f.online(false);
  assert.equal((await worker.respond(sender(1), submit)).accepted, true);
  await worker.check(sender(2)); // wait for initial flush and verify no new card
  assert.deepEqual(f.data[STORAGE].pending, submit);
  assert.equal(f.cards.has(2), false);
  f.online(true);
  f.tick();
  const restored = f.make();
  assert.equal((await restored.check(sender(2))).shown, false);
  assert.equal(f.data[STORAGE].pending, undefined);
  assert.deepEqual(f.calls.filter(call => call.event), [
    { install_id: install, ...submit }, { install_id: install, ...submit }
  ]);
});

test("Skip is explicit and no second reply can be queued; disabled consent cleans storage", async () => {
  const f = fixture(), worker = f.make();
  await worker.check(sender(1));
  assert.equal((await worker.respond(sender(1), skip)).accepted, true);
  assert.equal((await worker.respond(sender(1), submit)).accepted, false);
  await worker.check(sender(2));
  assert.deepEqual(f.calls.filter(call => call.event), [{ install_id: install, ...skip }]);
  f.consent(false);
  const calls = f.calls.length;
  assert.equal((await worker.check(sender(2))).shown, false);
  assert.equal(f.calls.length, calls);
  assert.equal(f.data[STORAGE], undefined);
});

test("a missing route during a rollback does not discard a stored reply", async () => {
  const f = fixture(), worker = f.make();
  await worker.check(sender(1));
  f.missingRoute(true);
  assert.equal((await worker.respond(sender(1), skip)).accepted, true);
  await worker.check(sender(2));
  assert.deepEqual(f.data[STORAGE].pending, skip);
  f.missingRoute(false);
  f.tick();
  await f.make().check(sender(2));
  assert.equal(f.data[STORAGE].pending, undefined);
});

test("revoking consent during the durable card-owner write prevents a late display", async () => {
  const f = fixture(), worker = f.make();
  let entered, release;
  const waiting = new Promise(resolve => { entered = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  f.holdOwnerWrite(async () => { entered(); await held; });
  const check = worker.check(sender(1));
  await waiting;
  f.consent(false);
  const clear = worker.clear();
  release();
  assert.equal((await check).shown, false);
  await clear;
  assert.equal(f.cards.size, 0);
  assert.equal(f.data[STORAGE], undefined);
});

test("malformed feedback is not displayed", () => {
  assert.equal(Boolean(validQuestion({ ...feedback, options: [], allow_text: false })), false);
  assert.equal(Boolean(validQuestion({ ...feedback, options: [] })), true);
  assert.equal(Boolean(validQuestion({ ...feedback, question: "x".repeat(1001) })), false);
  assert.equal(Boolean(validQuestion({ ...feedback, options: ["x".repeat(501)] })), false);
});

class Element {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.dataset = {};
    this.style = { setProperty: (name, value) => { this.style[name] = value; } };
    this.attributes = {};
    this.textContent = "";
    this.value = "";
    this.checked = false;
    this.classList = {
      add: name => { this.className = name; },
      remove: name => { if (this.className === name) this.className = ""; }
    };
  }
  appendChild(child) { child.parent = this; this.children.push(child); return child; }
  attachShadow({ mode }) { assert.equal(mode, "closed"); this.shadow = new Element("shadow"); this.shadow.parent = this; return this.shadow; }
  setAttribute(name, value) { this.attributes[name] = value; }
  get isConnected() { return this.tag === "body" || Boolean(this.parent?.isConnected); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(el => el !== this); this.parent = null; }
}
function all(el, tag) {
  if (!el) return [];
  return [...(el.tag === tag ? [el] : []), ...el.children.flatMap(child => all(child, tag)), ...all(el.shadow, tag)];
}
function cardFixture(question, { reducedMotion = true, onReply = async () => ({ accepted: true }) } = {}) {
  global.CSSStyleSheet = class { replaceSync(css) { this.css = css; } };
  const document = { body: new Element("body"), createElement: tag => new Element(tag) };
  const frames = [], timers = [], replies = [];
  const card = showCard({ document, feedback: question, reducedMotion,
    requestFrame: fn => frames.push(fn), delay: (fn, ms) => timers.push({ fn, ms }),
    onReply: async reply => { replies.push(reply); return onReply(reply); } });
  const host = document.body.children[0];
  return { card, host, frames, timers, replies, nodes: tag => all(host, tag) };
}
const click = button => button.onclick({ isTrusted: true });

test("Zen card options-only: no default choice or text box, wraps long literal labels, explicit Submit", async () => {
  const question = { ...feedback, allow_text: false, options: ["<b>" + "Long answer ".repeat(35)] };
  const f = cardFixture(question);
  assert.equal(f.nodes("legend")[0].textContent, feedback.question);
  assert.equal(f.nodes("label")[0].children[1].textContent, question.options[0]);
  assert.equal(f.nodes("textarea").length, 0);
  assert.equal(f.nodes("input")[0].checked, false);
  const [skipButton, submitButton] = f.nodes("button");
  assert.equal(submitButton.disabled, true);
  f.nodes("input")[0].checked = true;
  f.nodes("input")[0].onchange();
  assert.equal(submitButton.disabled, false);
  await click(submitButton);
  assert.deepEqual(f.replies, [{ event: "submit", feedback_id: id, option_index: 0, text: null }]);
  assert.equal(f.card.shown(), false);
  assert.equal(f.host.isConnected, false, "reduced motion removes immediately");
  assert.equal(skipButton.textContent, "Skip");
  assert.match(f.host.shadow.adoptedStyleSheets[0].css, /overflow-wrap:anywhere/);
});

test("Zen card text-only and choice plus text both require an explicit nonblank response", async () => {
  for (const options of [[], feedback.options]) {
    const f = cardFixture({ ...feedback, options });
    const input = f.nodes("textarea")[0], button = f.nodes("button")[1];
    assert.equal(button.disabled, true);
    input.value = "   "; input.oninput();
    assert.equal(button.disabled, true);
    input.value = "  My answer  "; input.oninput();
    assert.equal(button.disabled, false);
    await click(button);
    assert.deepEqual(f.replies, [{ event: "submit", feedback_id: id, option_index: null, text: "My answer" }]);
  }
});

test("animation enters on next paint and leaves without an invisible clickable overlay; retry keeps the card", async () => {
  let ok = false;
  const f = cardFixture(feedback, { reducedMotion: false, onReply: async () => ({ accepted: ok }) });
  const section = f.nodes("section")[0], skipButton = f.nodes("button")[0];
  assert.notEqual(section.className, "visible");
  f.frames[0]();
  assert.equal(section.className, "visible");
  await click(skipButton);
  assert.equal(f.card.shown(), true);
  assert.equal(f.nodes("p")[0].hidden, false);
  ok = true;
  await click(skipButton);
  assert.deepEqual(f.replies, [skip, skip]);
  assert.equal(f.card.shown(), false);
  assert.equal(f.host.inert, true);
  assert.equal(f.host.style["pointer-events"], "none");
  assert.equal(f.timers[0].ms, 260);
  f.timers[0].fn();
  assert.equal(f.host.isConnected, false);
});
