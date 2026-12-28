const SAFE_URL = "https://capcontext-local-replay.invalid/test";
const CHAT = [
  "[data-message-author-role='user']", "[data-message-author-role='assistant']", "[data-user-message-bubble]",
  ".ds-message", "[data-testid='user-message']", "[data-testid='assistant-message']", "[data-is-streaming]",
  "user-query", "model-response", "[data-role='user']", "[data-role='assistant']", "[data-role='model']",
  "[data-testid^='conversation-turn']"
].join(",");
const PRIVATE = [
  "aside", "nav", "header", "[role='navigation']", "[role='menu']", "[role='listbox']",
  "[data-testid*='sidebar' i]", "[data-testid*='profile' i]", "[data-testid*='account' i]",
  "input", "select", "iframe", "img", "svg", "video", "audio", "canvas",
  "script", "style", "link", "meta", "object", "embed"
].join(",");
// These are known chat composer markers, not arbitrary editing or auth fields.
const COMPOSER = "#prompt-textarea,#chat-input,[data-testid='chat-input'],[data-testid='grokInput'],[data-testid='grok-input'],rich-textarea [contenteditable='true'],.ProseMirror[contenteditable='true']";
function isComposer(element) {
  const field = element?.closest?.("textarea,[contenteditable='true'],[contenteditable='plaintext-only']");
  return !!field && field.matches(COMPOSER) && !field.closest(PRIVATE);
}
function blocked(element) {
  if (!element || element.closest?.(PRIVATE)) return true;
  if (element.closest?.("textarea,[contenteditable]")) return !isComposer(element);
  return false;
}
const CAP_UI = "#context-generator-bubble,#context-generator-destination-sheet,#context-generator-overlay,#context-generator-destination-status,#context-generator-capture-notice,#context-generator-dom-capture";
const UI_LABELS = new Set(["ChatGPT", "Claude", "Gemini", "DeepSeek", "Grok", "CapContext", "cap context", "Transfer context", "Copy", "Cancel", "Close", "Copied", "Continue", "Try again", "Copy instead", "Preparing", "Generating summary", "Polishing your summary"]);
function scrubText(value) {
  if (typeof value !== "string") return "";
  return value.slice(0, 6000)
    // The user has explicitly confirmed the visible test conversation is dummy.
    // Still refuse obvious identifiers/credentials and URLs in the chosen text.
    .replace(/https?:\/\/[^\s<>'"]+|(?:chrome|moz)-extension:\/\/[^\s<>'"]+/gi, "[redacted URL]")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[redacted address]")
    .replace(/\b(?:phc_|phx_|phs_|sk-|ghp_|gho_|github_pat_|Bearer\s+)[A-Za-z0-9_.-]{8,}/gi, "[redacted credential]");
}
function textAllowed(element, value) {
  if (!element || typeof element.closest !== "function" || blocked(element)) return "";
  if (element.closest(CAP_UI)) return UI_LABELS.has(value.trim()) ? value : "";
  if (!element.closest(CHAT) && !isComposer(element)) return "";
  // The user arms their own dummy document; do not preserve hidden prior
  // conversation nodes or stale virtualized rows.
  const box = element.getBoundingClientRect();
  if (box.width <= 0 || box.height <= 0 || box.bottom <= 0 || box.right <= 0 ||
      box.top >= innerHeight || box.left >= innerWidth) return "";
  const style = getComputedStyle(element);
  if (style.visibility === "hidden" || style.display === "none" || style.opacity === "0") return "";
  return scrubText(value);
}
const TAGS = new Set("html head body div span p article section main aside nav header footer h1 h2 h3 h4 ul ol li pre code b strong i em br hr button label textarea form table tbody tr td th blockquote details summary".split(" "));
const STYLE = ["display","position","top","left","right","bottom","width","height","min-width","min-height","max-width","max-height",
  "margin-top","margin-left","margin-right","margin-bottom","padding-top","padding-left","padding-right","padding-bottom",
  "box-sizing","gap","flex-direction","flex-grow","flex-shrink","flex-wrap","align-items","justify-content","align-self",
  "border-top-width","border-bottom-width","border-left-width","border-right-width","border-top-style","border-bottom-style",
  "border-left-style","border-right-style","border-top-color","border-bottom-color","border-left-color","border-right-color",
  "border-radius","background-color","color","font-size","font-weight","line-height","text-align","white-space","overflow-x","overflow-y","opacity","visibility","z-index"];
// Only numeric dimensions, numeric colors and fixed layout keywords. No fonts,
// URLs, selectors, raw styles, custom properties, or user-defined strings.
const SAFE_VALUE = /^(?:(?:-?\d+(?:\.\d+)?(?:px|%)?)(?:\s+-?\d+(?:\.\d+)?(?:px|%)?){0,3}|rgba?\([\d.,%\s]+\)|transparent|none|auto|normal|block|inline|inline-block|flex|inline-flex|grid|inline-grid|contents|static|relative|absolute|fixed|sticky|border-box|content-box|row|row-reverse|column|column-reverse|wrap|nowrap|wrap-reverse|start|end|flex-start|flex-end|center|stretch|baseline|space-between|space-around|space-evenly|solid|dashed|dotted|double|hidden|visible|scroll|clip|left|right|justify|pre|pre-wrap|pre-line|break-spaces|bold|bolder|lighter)$/i;
const validId = id => Number.isSafeInteger(id) && id > 0 && id < 10000000;
const bounded = n => typeof n === "number" && Number.isFinite(n) ? Math.max(-100000, Math.min(100000, n)) : 0;
// Generated class names and CSS contain only the already-allowlisted numeric
// computed styles, never original classes, selectors, URLs or attributes.
// Preserve the native RRWeb node tree while avoiding repeating hundreds of
// identical style bytes on every element in a full snapshot.
const SHEET_NODE = 10000001, SHEET_TEXT = 10000002;
const MAX_EVENT_BYTES = 800000, MAX_CSS_BYTES = 250000;
function makeSanitizer(mirror, diagnostic = () => {}) {
  let included = new Set();
  const size = event => new TextEncoder().encode(JSON.stringify(event)).length;
  function outsideViewport(element) {
    const box = element.getBoundingClientRect();
    const display = getComputedStyle(element).display;
    return display === "none" || (display !== "contents" && (box.bottom <= 0 || box.right <= 0 ||
      box.top >= innerHeight || box.left >= innerWidth));
  }
  function styleFor(id) {
    const node = mirror.getNode(id);
    if (!node || node.nodeType !== 1) return "";
    const computed = getComputedStyle(node);
    const pairs = [];
    for (const property of STYLE) {
      const value = computed.getPropertyValue(property).trim();
      if (SAFE_VALUE.test(value) && value.length <= 100) pairs.push(property + ":" + value);
    }
    return pairs.join(";");
  }
  function safeText(id, value) {
    const node = mirror.getNode(id);
    return textAllowed(node?.parentElement, typeof value === "string" ? value : "");
  }
  function fullSnapshot(d, timestamp, boundedView) {
    let count = 0, head = null, cssBytes = 0;
    const ids = new Set(), styles = new Map(), rules = [];
    function node(n, depth = 0) {
      if (!n || !validId(n.id)) throw new Error("snapshot_invalid");
      if (depth > 48 || ++count > 6000) throw new Error("snapshot_complexity");
      ids.add(n.id);
      const base = { type: n.type, id: n.id };
      if (n.type === 0) return { ...base, childNodes: (n.childNodes || []).map(v => node(v, depth + 1)) };
      if (n.type === 1) return { ...base, name: "html", publicId: "", systemId: "" };
      if (n.type === 2) {
        const tagName = TAGS.has(n.tagName) ? n.tagName : "div", actual = mirror.getNode(n.id);
        // In the bounded recovery pass, preserve offscreen branch boxes but
        // not their descendants. The next native full snapshot can describe
        // newly visible branches. This only removes data; it never unmasks it.
        const omit = actual?.nodeType === 1 && (blocked(actual) ||
          (boundedView && !["html","head","body"].includes(tagName) && outsideViewport(actual)));
        const css = styleFor(n.id), attributes = {};
        if (css) {
          let name = styles.get(css);
          if (!name) {
            const next = "cc-replay-style-" + styles.size;
            const rule = "." + next + "{" + css + "}";
            if (cssBytes + rule.length <= MAX_CSS_BYTES) {
              name = next; styles.set(css, name); rules.push(rule); cssBytes += rule.length;
            }
          }
          if (name) attributes.class = name;
          else attributes.style = css;
        }
        if (tagName === "textarea" && isComposer(actual)) attributes.value = scrubText(actual.value);
        const result = { ...base, tagName, attributes,
          childNodes: omit || tagName === "head" ? [] : (n.childNodes || []).map(v => node(v, depth + 1)) };
        if (tagName === "head") head = result;
        return result;
      }
      if (n.type === 3) return { ...base, textContent: safeText(n.id, n.textContent) };
      return { ...base, type: 5, textContent: "" };
    }
    const root = node(d.node);
    if (!head) throw new Error("snapshot_invalid");
    // A normal RRWeb style node. The class table is bounded and generated
    // exclusively from styleFor's existing property/value whitelist.
    head.childNodes.push({ type: 2, id: SHEET_NODE, tagName: "style", attributes: {},
      childNodes: [{ type: 3, id: SHEET_TEXT, textContent: rules.join("\n"), isStyle: true }] });
    const event = { type: 2, timestamp, data: { node: root,
      initialOffset: { top: bounded(d.initialOffset?.top), left: bounded(d.initialOffset?.left) } } };
    if (size(event) > MAX_EVENT_BYTES) throw new Error("snapshot_oversize");
    included = ids;
    return event;
  }
  function redact(event) {
    if (!event || !Number.isSafeInteger(event.timestamp)) return null;
    const timestamp = event.timestamp, d = event.data || {}, type = event.type;
    if (type === 2) {
      try {
        const safe = fullSnapshot(d, timestamp, false);
        diagnostic("snapshot_ready"); return safe;
      } catch (error) {
        if (!["snapshot_oversize", "snapshot_complexity"].includes(error?.message)) {
          diagnostic("snapshot_invalid"); return null;
        }
        try {
          const safe = fullSnapshot(d, timestamp, true);
          diagnostic("snapshot_compacted"); return safe;
        } catch (retry) {
          diagnostic(["snapshot_oversize", "snapshot_complexity"].includes(retry?.message) ? retry.message : "snapshot_invalid");
          return null;
        }
      }
    }
    try {
      let count = 0;
      const nextIncluded = type === 3 && d.source === 0 ? new Set(included) : included;
      // Incremental additions keep the original inline allowlisted styles.
      // Mutated existing elements drop their synthetic class when their
      // computed inline style is updated, avoiding stale class declarations.
      function node(n, depth = 0) {
        if (!n || !validId(n.id) || depth > 48 || ++count > 6000) throw new Error("snapshot size");
        nextIncluded.add(n.id);
        const base = { type: n.type, id: n.id };
        if (n.type === 0) return { ...base, childNodes: (n.childNodes || []).map(v => node(v, depth + 1)) };
        if (n.type === 1) return { ...base, name: "html", publicId: "", systemId: "" };
        if (n.type === 2) {
          const tagName = TAGS.has(n.tagName) ? n.tagName : "div", actual = mirror.getNode(n.id);
          const hideChildren = actual?.nodeType === 1 && blocked(actual);
          const attributes = { style: styleFor(n.id) };
          if (tagName === "textarea" && isComposer(actual)) attributes.value = scrubText(actual.value);
          return { ...base, tagName, attributes, childNodes: hideChildren || tagName === "head" ? [] :
            (n.childNodes || []).map(v => node(v, depth + 1)) };
        }
        if (n.type === 3) return { ...base, textContent: safeText(n.id, n.textContent) };
        return { ...base, type: 5, textContent: "" };
      }
      let data;
      if (type === 0 || type === 1) data = {};
      else if (type === 4) data = { href: SAFE_URL, width: bounded(d.width), height: bounded(d.height) };
      else if (!included.size) return null;
      else if (type === 3 && d.source === 0) {
        const adds = [];
        for (const t of d.adds || []) {
          const parent = mirror.getNode(t.parentId);
          if (!nextIncluded.has(t.parentId) || (parent?.nodeType === 1 && blocked(parent))) continue;
          adds.push({ parentId: t.parentId, nextId: nextIncluded.has(t.nextId) ? t.nextId : null, node: node(t.node) });
        }
        data = { source: 0,
          texts: (d.texts || []).filter(t => nextIncluded.has(t.id)).map(t => ({ id: t.id, value: safeText(t.id, t.value) })),
          attributes: (d.attributes || []).filter(t => nextIncluded.has(t.id)).map(t => ({ id: t.id, attributes: { class: null, style: styleFor(t.id) } })),
          removes: (d.removes || []).filter(t => included.has(t.parentId) && included.has(t.id)).map(t => ({ parentId: t.parentId, id: t.id })),
          adds
        };
        for (const t of data.removes) nextIncluded.delete(t.id);
      } else if (type === 3 && (d.source === 1 || d.source === 6)) {
        data = { source: d.source, positions: (d.positions || []).slice(0, 300).filter(p => included.has(p.id))
          .map(p => ({ x: bounded(p.x), y: bounded(p.y), id: p.id, timeOffset: bounded(p.timeOffset) })) };
      } else if (type === 3 && d.source === 2 && included.has(d.id)) {
        data = { source: 2, id: d.id, type: Number.isInteger(d.type) && d.type >= 0 && d.type <= 12 ? d.type : 0, x: bounded(d.x), y: bounded(d.y) };
      } else if (type === 3 && d.source === 3 && included.has(d.id)) {
        data = { source: 3, id: d.id, x: bounded(d.x), y: bounded(d.y) };
      } else if (type === 3 && d.source === 4) {
        data = { source: 4, width: bounded(d.width), height: bounded(d.height) };
      } else if (type === 3 && d.source === 5 && included.has(d.id)) {
        const field = mirror.getNode(d.id);
        if (field?.tagName !== "TEXTAREA" || !isComposer(field)) return null;
        data = { source: 5, id: d.id, text: scrubText(field.value), isChecked: false };
      } else return null;
      const safe = { type, timestamp, data };
      if (size(safe) > MAX_EVENT_BYTES) return null;
      included = nextIncluded;
      return safe;
    } catch { return null; }
  }
  return redact;
}
module.exports = { CHAT, PRIVATE, SAFE_URL, scrubText, textAllowed, makeSanitizer };
