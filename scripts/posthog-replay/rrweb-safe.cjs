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
function makeSanitizer(mirror) {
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
  function redact(event) {
    try {
      if (!event || !Number.isSafeInteger(event.timestamp)) return null;
      const timestamp = event.timestamp, d = event.data || {}, type = event.type;
      let count = 0;
      function node(n, depth = 0) {
        if (!n || !validId(n.id) || depth > 48 || ++count > 6000) throw new Error("snapshot size");
        const base = { type: n.type, id: n.id };
        if (n.type === 0) return { ...base, childNodes: (n.childNodes || []).map(v => node(v, depth + 1)) };
        if (n.type === 1) return { ...base, name: "html", publicId: "", systemId: "" };
        if (n.type === 2) {
          const tagName = TAGS.has(n.tagName) ? n.tagName : "div";
          const actual = mirror.getNode(n.id);
          const hideChildren = actual?.nodeType === 1 && blocked(actual);
          // Do not copy any of rrweb's raw attributes, classes, CSS or URLs.
          // The real computed safe layout is preserved in a sanitised inline style.
          const css = styleFor(n.id);
          const children = hideChildren || tagName === "head" ? [] : (n.childNodes || []).map(v => node(v, depth + 1));
          const attributes = { style: css };
          if (tagName === "textarea" && isComposer(actual)) attributes.value = scrubText(actual.value);
          return { ...base, tagName, attributes, childNodes: children };
        }
        if (n.type === 3) return { ...base, textContent: safeText(n.id, n.textContent) };
        return { ...base, type: 5, textContent: "" };
      }
      let data;
      if (type === 0 || type === 1) data = {};
      else if (type === 4) data = { href: SAFE_URL, width: bounded(d.width), height: bounded(d.height) };
      else if (type === 2) data = { node: node(d.node), initialOffset: { top: bounded(d.initialOffset?.top), left: bounded(d.initialOffset?.left) } };
      else if (type === 3 && d.source === 0) {
        data = { source: 0,
          texts: (d.texts || []).filter(t => validId(t.id)).map(t => ({ id: t.id, value: safeText(t.id, t.value) })),
          attributes: (d.attributes || []).filter(t => validId(t.id)).map(t => ({ id: t.id, attributes: { style: styleFor(t.id) } })),
          removes: (d.removes || []).filter(t => validId(t.parentId) && validId(t.id)).map(t => ({ parentId: t.parentId, id: t.id })),
          adds: (d.adds || []).filter(t => validId(t.parentId)).map(t => ({ parentId: t.parentId, nextId: validId(t.nextId) ? t.nextId : null, node: node(t.node) }))
        };
      } else if (type === 3 && (d.source === 1 || d.source === 6)) {
        data = { source: d.source, positions: (d.positions || []).slice(0, 300).filter(p => validId(p.id))
          .map(p => ({ x: bounded(p.x), y: bounded(p.y), id: p.id, timeOffset: bounded(p.timeOffset) })) };
      } else if (type === 3 && d.source === 2 && validId(d.id)) {
        data = { source: 2, id: d.id, type: Number.isInteger(d.type) && d.type >= 0 && d.type <= 12 ? d.type : 0, x: bounded(d.x), y: bounded(d.y) };
      } else if (type === 3 && d.source === 3 && validId(d.id)) {
        data = { source: 3, id: d.id, x: bounded(d.x), y: bounded(d.y) };
      } else if (type === 3 && d.source === 4) {
        data = { source: 4, width: bounded(d.width), height: bounded(d.height) };
      } else if (type === 3 && d.source === 5 && validId(d.id)) {
        const field = mirror.getNode(d.id);
        if (field?.tagName !== "TEXTAREA" || !isComposer(field)) return null;
        data = { source: 5, id: d.id, text: scrubText(field.value), isChecked: false };
      } else return null; // Other inputs, canvas, CSS mutation, plugin, network, console, etc.
      const safe = { type, timestamp, data };
      return JSON.stringify(safe).length <= 800000 ? safe : null;
    } catch { return null; }
  }
  return redact;
}
module.exports = { CHAT, PRIVATE, SAFE_URL, scrubText, textAllowed, makeSanitizer };
