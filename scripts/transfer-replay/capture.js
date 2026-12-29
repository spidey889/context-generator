// Repair can run twice in one isolated world. Keep the active session.
globalThis.CapTransferReplay ??= (() => {
  const ui = "#context-generator-destination-sheet,#context-generator-overlay,#context-generator-error-overlay,#context-generator-destination-status,#context-generator-bubble";
  const editor = 'textarea,[contenteditable="true"],[role="textbox"]';
  const styleFields = "display position top left right bottom width height min-width max-width min-height max-height box-sizing border-radius border-width border-style border-color padding margin color background-color font-size font-weight line-height text-align white-space overflow flex-direction flex-wrap align-items justify-content gap opacity z-index transform visibility".split(" ");
  let active;

  // rrweb includes attributes, stylesheets, URLs and input values even when a
  // backdrop looks opaque. Rebuild each exported record from known fields.
  function project(event, run) {
    const { type, timestamp, data } = event;
    const lookup = id => rrwebRecord.record.mirror.getNode(id);
    const text = (id, value) => {
      const parent = lookup(id)?.parentElement;
      if (parent?.closest(ui) && !parent.closest("script,style,textarea,input")) return value;
      // Rich editors often split the paste into many paragraphs. Reveal only
      // fragments of this exact carry, never arbitrary composer edits.
      const box = parent?.closest(editor);
      if (run.carry && box && value && run.carry.includes(value) &&
          (value === run.carry || box.innerText === run.carry)) return value;
      return "";
    };
    function attrs(id) {
      const el = lookup(id);
      if (!el?.isConnected || el.nodeType !== 1) return {};
      if (!el.matches("body,html") && !el.closest(ui + "," + editor)) return {};
      const css = getComputedStyle(el);
      const style = styleFields.map(name => [name, css.getPropertyValue(name)])
        .filter(([, v]) => v && !/url|var\(|attr\(/i.test(v))
        .map(([k, v]) => k + ":" + v).join(";");
      return { style, ...(run.carry && el.matches("textarea") && el.value === run.carry ? { value: run.carry } : {}) };
    }
    function node(n) {
      const { id, type } = n;
      if (type === 0) return { type, id, childNodes: n.childNodes.map(node) };
      if (type === 1) return { type, id, name: "html", publicId: "", systemId: "" };
      if (type === 2) {
        const tagName = /^(html|head|body|div|span|p|button|section|main|textarea|br|strong|small|form|header|footer)$/.test(n.tagName)
          ? n.tagName : "div";
        return { type, id, tagName, attributes: attrs(id), childNodes: n.childNodes.map(node) };
      }
      return { type: 3, id, textContent: type === 3 ? text(id, n.textContent) : "" };
    }
    let clean;
    if (type === 4) clean = { href: "https://transfer-test.invalid/" + run.role, width: innerWidth, height: innerHeight };
    else if (type === 2) clean = { node: node(data.node), initialOffset: data.initialOffset };
    else if (type === 3 && data.source === 0) {
      clean = {
        source: 0,
        adds: data.adds.map(({ parentId, nextId, node: n }) => ({ parentId, nextId, node: node(n) })),
        removes: data.removes.map(({ parentId, id }) => ({ parentId, id })),
        texts: data.texts.map(({ id, value }) => ({ id, value: text(id, value) })),
        attributes: data.attributes.map(({ id }) => ({ id, attributes: attrs(id) }))
      };
    } else if (type === 3 && data.source === 5) {
      clean = { source: 5, id: data.id, text: run.carry && data.text === run.carry ? data.text : "", isChecked: false };
    } else if (type === 3 && data.source === 2 && lookup(data.id)?.closest?.(ui + "," + editor)) {
      clean = { source: 2, type: data.type, id: data.id, x: data.x, y: data.y };
    } else return;
    return { type, timestamp, data: clean };
  }

  function start(role, transfer, carry) {
    active?.end("replaced");
    const port = chrome.runtime.connect({ name: "cap-transfer-test" });
    const run = { role, transfer, carry };
    let stop, timeout, heartbeat, batch = [], bytes = 0, flushTimer;
    const cleanup = new AbortController();
    function flush() {
      clearTimeout(flushTimer);
      if (!batch.length) return;
      const sending = batch;
      batch = [];
      bytes = 0;
      port.postMessage({ batch: sending });
    }
    function push(event) {
      if (!event || run !== active) return;
      const size = JSON.stringify(event).length;
      if (size > 900000) throw Error("Snapshot too large");
      if (bytes + size > 900000) flush();
      if (!batch.length) flushTimer = setTimeout(() => safe(flush), 800);
      batch.push(event);
      bytes += size;
    }
    run.mark = (tag, payload = {}) => {
      if (stop) push({ type: 5, timestamp: Date.now(), data: { tag, payload } });
      else if (tag === "paste_verified") run.verified = true;
    };
    run.end = reason => {
      if (active !== run) return;
      active = null;
      clearTimeout(timeout);
      clearInterval(heartbeat);
      clearTimeout(flushTimer);
      cleanup.abort();
      try { stop?.(); } catch {}
      try {
        if (reason && stop) {
          batch.push({ type: 5, timestamp: Date.now(), data: { tag: reason, payload: {} } });
          flush();
        }
      } finally { port.disconnect(); }
    };
    active = run;
    run.bind = id => {
      if (role !== "picker" || run.transfer) return;
      run.transfer = id;
      port.postMessage({ select: id });
      run.mark("destination_selected");
    };
    function begin() {
      if (run !== active || stop || document.hidden) return;
      const scope = role === "picker" ? ui : ui + "," + editor;
      stop = rrwebRecord.record({
        recordAfter: "DOMContentLoaded", inlineStylesheet: false,
        blockSelector: "head,script,style,iframe,svg,canvas,video,audio,img,body *:not(:is(" +
          scope + ")):not(:is(" + scope + ") *):not(:has(" + scope + "))",
        sampling: { mousemove: false, scroll: 500 },
        emit: event => safe(() => push(project(event, run)))
      });
      if (run !== active) return stop?.();
      run.mark(role);
      if (run.verified) run.mark("paste_verified");
    }
    port.onDisconnect.addListener(() => run.end());
    port.onMessage.addListener(() => safe(() => {
      if (active !== run) return;
      // A quiet composer while the owner reads can outlive an idle MV3
      // worker. This port message never enters the replay or leaves Brave.
      heartbeat = setInterval(() => safe(() => port.postMessage({ reading: true })), 20000);
      document.addEventListener("visibilitychange", () => safe(() => {
        if (!document.hidden) begin();
        else if (stop) run.end("hidden");
      }), { signal: cleanup.signal });
      window.addEventListener("pagehide", () => safe(() => run.end("left")), { signal: cleanup.signal });
      begin();
    }));
    timeout = setTimeout(() => safe(() => run.end("timeout")), 10 * 60 * 1000);
    port.postMessage({ role, transfer });
  }

  function safe(action) {
    try { action(); } catch {
      try { active?.end(); } catch {}
      console.warn("Transfer replay stopped");
    }
  }
  return {
    open: () => safe(() => start("picker")),
    closePicker: () => safe(() => { if (active?.role === "picker" && !active.transfer) active.end("dismissed"); }),
    select: id => safe(() => active?.bind(id)),
    finishSource: (id, failed) => safe(() => {
      if (active?.role === "picker" && active.transfer === id) active.end(failed ? "failed" : "handoff");
    }),
    arrive: (id, text) => safe(() => start("destination", id, text)),
    pasted: id => safe(() => { if (active && active.transfer === id) active.mark("paste_verified"); }),
    end: (id, reason) => safe(() => { if (active && active.transfer === id) active.end(reason); }),
    turn: (id, count) => safe(() => {
      if (!active || active.transfer !== id) return;
      active.carry = undefined;
      active.mark(count ? "follow_up" : "sent", { count: Math.min(count, 5) });
      if (count >= 5) active.end("five_follow_ups");
    })
  };
})();
