(function (root) {
  const INSTALL = "context-generator-install-id-v1";
  const STORAGE = "context-generator-user-feedback-v1";
  const INTERVAL = 60000;
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const validUuid = value => typeof value === "string" && UUID.test(value);
  const textWithin = (value, limit) => typeof value === "string" && value.trim().length > 0 && value.length <= limit
    && !value.includes("\0") && !/[\uD800-\uDFFF]/u.test(value);
  function validQuestion(value) {
    return value && validUuid(value.id) && textWithin(value.question, 1000)
      && typeof value.allow_text === "boolean" && Array.isArray(value.options)
      && value.options.length <= 6 && (value.options.length > 0 || value.allow_text)
      && value.options.every(option => textWithin(option, 500));
  }
  function validAnswer(feedback, reply) {
    if (!validQuestion(feedback) || !reply || reply.feedback_id !== feedback.id) return false;
    if (reply.event === "skip") return true;
    const choice = Number.isInteger(reply.option_index) && reply.option_index >= 0 && reply.option_index < feedback.options.length;
    const typed = feedback.allow_text && textWithin(reply.text, 1000);
    return reply.event === "submit" && (reply.option_index === null || choice)
      && (reply.text === null || typed) && (choice || typed);
  }
  const ownerFor = (sender, id) => ({ tabId: sender.tab.id, documentId: sender.documentId || null, id });
  const sameOwner = (owner, sender, id) => owner?.tabId === sender.tab.id
    && owner.documentId === (sender.documentId || null) && owner.id === id;

  function createDelivery({ chrome, endpoint, headers = () => ({}), hasConsent, fetchImpl = (...args) => fetch(...args),
    now = Date.now, log = console.warn, timeoutMs = 8000, displayTimeoutMs = 2000 }) {
    let chain = Promise.resolve();
    let displayGeneration = 0;
    const controllers = new Set();
    const report = reason => log("cap_context_user_feedback", { stage: "extension", reason });
    function serial(work) {
      const result = chain.then(work).catch(() => { report("local_operation_failed"); return { shown: false, accepted: false }; });
      chain = result;
      return result;
    }
    const save = state => chrome.storage.local.set({ [STORAGE]: state });
    async function read() {
      if (!await hasConsent()) {
        await chrome.storage.local.remove(STORAGE);
        return null;
      }
      const stored = await chrome.storage.local.get([INSTALL, STORAGE]);
      if (!validUuid(stored[INSTALL])) return null;
      return stored[STORAGE]?.installId === stored[INSTALL] ? stored[STORAGE] : { installId: stored[INSTALL] };
    }
    async function bounded(work, ms, abort = () => {}) {
      let timer;
      try {
        return await Promise.race([work, new Promise((_, reject) => {
          timer = setTimeout(() => { abort(); reject(new Error("deadline")); }, ms);
        })]);
      } finally { clearTimeout(timer); }
    }
    async function request(state, body) {
      const controller = new AbortController();
      controllers.add(controller);
      try {
        if (!await hasConsent()) return { retry: true };
        return await bounded((async () => {
          const url = endpoint();
          const response = await fetchImpl(url, {
            method: "POST", redirect: "error", credentials: "omit", cache: "no-store",
            signal: controller.signal, headers: { "Content-Type": "application/json",
              "X-Cap-Context-Client": "cap-context-extension/1", ...headers(url) },
            body: JSON.stringify({ install_id: state.installId, ...body })
          });
          if (response.status === 204 && body.event) return { done: true };
          if (body.event && [400, 404, 409].includes(response.status)) {
            // A route that has not been deployed (or was rolled back) can
            // return a generic 404/400. Only known semantic errors settle
            // the local response; all other failures must remain retryable.
            const raw = await response.text();
            const code = raw.length <= 4096 ? JSON.parse(raw)?.code : null;
            if ({ 400: "invalid_feedback_answer", 404: "not_assigned", 409: "already_completed" }[response.status] === code) {
              report("reply_closed");
              return { done: true };
            }
          }
          if (response.status === 200 && !body.event) {
            const raw = await response.text();
            if (raw.length > 32768) { report("invalid_response"); return { retry: true }; }
            const value = JSON.parse(raw);
            if (value.feedback === null || validQuestion(value.feedback)) {
              // Copy only the expected fields, never extra server content.
              const feedback = value.feedback;
              return { feedback: feedback && { id: feedback.id, question: feedback.question,
                options: feedback.options, allow_text: feedback.allow_text } };
            }
            report("invalid_response");
            return { retry: true };
          }
          report(response.status === 429 ? "rate_limited" : response.status >= 500 ? "upstream_unavailable" : "request_rejected");
          return { retry: true };
        })(), timeoutMs, () => controller.abort());
      } catch {
        // A failed fetch cannot establish whether Vercel or Supabase caused it.
        report("request_failed");
        return { retry: true };
      } finally { controllers.delete(controller); }
    }
    async function flush(state) {
      if (!state.pending) return;
      if (state.retryAt && state.retryAt > now()) return;
      const result = await request(state, state.pending);
      if (result.done) {
        delete state.pending; delete state.retryAt;
        delete state.checkedAt;
      } else state.retryAt = now() + INTERVAL;
      await save(state);
    }
    async function message(owner, body) {
      return bounded(chrome.tabs.sendMessage(owner.tabId, body,
        owner.documentId ? { documentId: owner.documentId } : { frameId: 0 }), displayTimeoutMs);
    }
    async function occupied(owner) {
      try {
        const reply = await message(owner, { type: "CHECK_USER_FEEDBACK_CARD", feedbackId: owner.id });
        return reply?.shown === true;
      } catch (error) {
        // A definite missing document releases a card. Timeouts may still be
        // a live document; do not display a second copy in another tab.
        return !/Receiving end does not exist|Could not establish connection|No tab with id|No document with id|No frame with id|Invalid tab ID/i.test(String(error?.message || ""));
      }
    }
    function check(sender) {
      const generation = displayGeneration;
      return serial(async () => {
        if (generation !== displayGeneration) return { shown: false };
        const state = await read();
        if (!state) return { shown: false };
        await flush(state);
        if (state.pending) return { shown: false };
        if (state.owner) {
          if (await occupied(state.owner)) return { shown: false };
          delete state.owner;
          await save(state);
        }
        if (!state.checkedAt || now() < state.checkedAt || now() - state.checkedAt >= INTERVAL) {
          const result = await request(state, {});
          state.checkedAt = now();
          state.feedback = result.retry ? null : result.feedback;
          await save(state);
        }
        if (!validQuestion(state.feedback) || !await hasConsent()) return { shown: false };
        const owner = state.owner = ownerFor(sender, state.feedback.id);
        // Reserve only local display ownership, not a database response.
        // A normal tab close leaves the server question pending.
        await save(state);
        // Consent can be revoked while the local owner write is in flight.
        if (generation !== displayGeneration) return { shown: false };
        try {
          const reply = await message(owner, { type: "SHOW_USER_FEEDBACK", feedback: state.feedback });
          if (reply?.shown === false) { delete state.owner; await save(state); }
          return { shown: reply?.shown === true };
        } catch {
          // Verify presence on the next check; an ambiguous message reply
          // does not grant another document a simultaneous card.
          report("display_unavailable");
          return { shown: false };
        }
      });
    }
    function respond(sender, reply) {
      return serial(async () => {
        const state = await read();
        if (!state || !sameOwner(state.owner, sender, reply.feedback_id) || !validAnswer(state.feedback, reply))
          return { accepted: false };
        const pending = { event: reply.event, feedback_id: reply.feedback_id,
          ...(reply.event === "submit" ? { option_index: reply.option_index, text: reply.text } : {}) };
        // Acknowledge only after the user's explicit response is durable.
        state.pending = pending;
        delete state.owner; delete state.feedback; delete state.retryAt;
        await save(state);
        return { accepted: true };
      }).then(result => {
        // If the worker sleeps or the network fails, the next eligible check
        // retries the same response. The server keeps the first committed reply.
        if (result.accepted) void serial(async () => {
          const state = await read();
          if (state) await flush(state);
          return {};
        });
        return result;
      });
    }
    return { check, respond, clear: () => {
      displayGeneration++;
      for (const controller of controllers) controller.abort();
      return serial(async () => { await chrome.storage.local.remove(STORAGE); return {}; });
    } };
  }

  const CSS = `
    :host{all:initial!important;position:fixed!important;z-index:9999999!important;
      right:20px!important;top:min(80px,10vh)!important;width:min(328px,calc(100vw - 32px))!important;color-scheme:dark!important}
    *{box-sizing:border-box}
    section{border:1px solid rgba(245,227,198,.20);border-radius:14px;padding:16px;
      background:radial-gradient(ellipse at 0% 0%,rgba(229,198,156,.23),transparent 75%),
        radial-gradient(ellipse at 100% 100%,rgba(180,164,185,.12),transparent 80%),
        linear-gradient(130deg,rgba(58,53,47,.72),rgba(28,27,25,.68));
      backdrop-filter:blur(30px) saturate(120%);box-shadow:0 16px 44px rgba(0,0,0,.22),0 2px 6px rgba(0,0,0,.10),inset 0 1px 0 rgba(255,240,216,.16);
      font:400 13px/1.5 "Segoe UI Variable","Segoe UI",Arial,sans-serif;color:rgba(245,237,225,.84);
      max-height:calc(90vh - 24px);overflow:auto;overscroll-behavior:contain;
      opacity:0;transform:translateX(18px);transition:opacity 260ms ease,transform 260ms ease;overflow-wrap:anywhere}
    section.visible{opacity:1;transform:none}
    header{display:flex;align-items:center;gap:10px;color:#fff8ee;font-size:14px;font-weight:600}
    .mark{display:grid;place-items:center;width:26px;height:26px;flex:none;border-radius:8px;
      background:rgba(233,195,132,.14);border:1px solid rgba(245,216,164,.22);color:#f1d6a2}
    fieldset{min-width:0;margin:8px 0 0 36px;padding:0;border:0}
    legend{white-space:pre-wrap;max-width:100%;padding:0;margin:0 0 5px}
    label{display:flex;align-items:flex-start;gap:8px;padding:6px 8px;margin:1px -8px;border-radius:7px;cursor:pointer;white-space:pre-wrap}
    label span{min-width:0;overflow-wrap:anywhere}
    label:hover,label:has(input:checked){background:rgba(233,195,132,.10)}
    input[type=radio]{appearance:none;display:grid;place-items:center;flex:none;margin:3px 0 0;width:14px;height:14px;
      border:1px solid rgba(245,227,198,.50);border-radius:50%;cursor:pointer;background:transparent}
    input[type=radio]:checked{background:#f1d6a2;border-color:#f1d6a2}
    input[type=radio]:checked:after{content:"";width:6px;height:6px;border-radius:50%;background:#493a2b}
    textarea{margin-top:8px;width:100%;min-height:38px;max-height:140px;padding:8px 10px;border:1px solid rgba(245,227,198,.16);
      color:#fff8ee;background:rgba(26,24,22,.26);border-radius:8px;font:inherit;resize:vertical;display:block}
    textarea::placeholder{color:rgba(245,237,225,.61)}
    footer{margin-top:13px;display:flex;justify-content:flex-end;gap:8px}
    button{font:600 12px/1.2 "Segoe UI Variable","Segoe UI",Arial,sans-serif;min-height:30px;padding:6px 12px;
      border-radius:8px;cursor:pointer;max-width:100%;overflow-wrap:anywhere}
    .skip{color:rgba(243,231,213,.76);border:1px solid rgba(255,237,210,.10);background:rgba(255,237,210,.045)}
    .submit{min-width:101px;border:1px solid rgba(255,235,202,.42);
      background:linear-gradient(135deg,rgba(244,219,178,.94),rgba(221,192,150,.88));color:#382b1d}
    button:disabled{opacity:.45;cursor:default}
    :focus-visible{outline:2px solid #f1d6a2;outline-offset:2px}
    .status{margin:7px 0 0 36px;color:#f1d6a2;font-size:12px}
    @media(prefers-reduced-motion:reduce){section{transition:none}}
    @media(forced-colors:active){input[type=radio]{appearance:auto}input[type=radio]:checked:after{display:none}}
  `;

  function showCard({ document, feedback, onReply, onClose = () => {}, reducedMotion = false,
    requestFrame = callback => requestAnimationFrame(callback), delay = setTimeout }) {
    if (!validQuestion(feedback)) return null;
    const host = document.createElement("div");
    host.id = "context-generator-user-feedback";
    host.dataset.contextGeneratorOwned = "true";
    const shadow = host.attachShadow({ mode: "closed" });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(CSS);
    shadow.adoptedStyleSheets = [sheet];
    const add = (parent, tag, content, cls) => {
      const el = document.createElement(tag);
      if (content) el.textContent = content;
      if (cls) el.className = cls;
      return parent.appendChild(el);
    };
    const card = add(shadow, "section");
    card.setAttribute("role", "region");
    card.setAttribute("aria-label", "Cap Context feedback");
    const header = add(card, "header");
    add(header, "span", "i", "mark").setAttribute("aria-hidden", "true");
    add(header, "span", "Cap Context");
    const fields = add(card, "fieldset");
    add(fields, "legend", feedback.question);
    const choices = feedback.options.map((option, index) => {
      const label = add(fields, "label"), radio = add(label, "input");
      radio.type = "radio";
      radio.name = "cap-context-feedback-choice";
      radio.value = String(index);
      add(label, "span", option);
      return radio;
    });
    let input;
    if (feedback.allow_text) {
      input = add(fields, "textarea");
      input.rows = 2;
      input.maxLength = 1000;
      input.placeholder = feedback.options.length ? "Your own answer (optional)" : "Your answer";
      input.setAttribute("aria-label", input.placeholder);
    }
    const status = add(card, "p", "", "status");
    status.setAttribute("role", "status");
    status.hidden = true;
    const footer = add(card, "footer");
    const skip = add(footer, "button", "Skip", "skip");
    const submit = add(footer, "button", "Submit", "submit");
    skip.type = submit.type = "button";
    let closed = false, saving = false;
    function response(event) {
      const index = choices.findIndex(choice => choice.checked);
      return { event, feedback_id: feedback.id,
        ...(event === "submit" ? { option_index: index < 0 ? null : index, text: input?.value.trim() || null } : {}) };
    }
    function update() {
      submit.disabled = saving || !validAnswer(feedback, response("submit"));
    }
    choices.forEach(choice => { choice.onchange = update; });
    if (input) input.oninput = update;
    update();
    function close(immediate = false) {
      if (closed) return;
      closed = true;
      host.inert = true;
      host.style.setProperty("pointer-events", "none", "important");
      card.classList.remove("visible");
      onClose();
      if (immediate || reducedMotion) host.remove();
      else delay(() => host.remove(), 260);
    }
    async function send(event, action) {
      if (!event.isTrusted || closed || saving || !host.isConnected) return;
      const reply = response(action);
      if (!validAnswer(feedback, reply)) return;
      saving = true;
      status.hidden = true;
      skip.disabled = true;
      update();
      try {
        if ((await onReply(reply))?.accepted) { close(); return; }
      } catch {}
      if (closed) return;
      saving = false;
      skip.disabled = false;
      status.textContent = "Couldn’t save. Please try again.";
      status.hidden = false;
      update();
    }
    skip.onclick = event => send(event, "skip");
    submit.onclick = event => send(event, "submit");
    document.body.appendChild(host);
    const reveal = () => { if (!closed && host.isConnected) card.classList.add("visible"); };
    if (reducedMotion) reveal();
    else { void card.offsetWidth; requestFrame(reveal); }
    return { id: feedback.id, close, shown: () => !closed && host.isConnected };
  }

  root.CapUserFeedback = { createDelivery, showCard, validQuestion, validAnswer, STORAGE };
  if (typeof module !== "undefined") module.exports = root.CapUserFeedback;
})(globalThis);
