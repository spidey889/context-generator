(function (root) {
  const uuid = value => typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
  const string = (value, max) => typeof value === "string" && value.length <= max
    && !value.includes("\0") && !/[\uD800-\uDFFF]/u.test(value);
  const label = (value, max) => string(value, max) && !!value.trim();
  const keys = (value, names) => value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === names.length && names.every(key => Object.hasOwn(value, key));

  function validateRequest(input) {
    if (!uuid(input?.install_id)) return null;
    const install_id = input.install_id;
    if (keys(input, ["install_id"])) return { install_id };
    if (!uuid(input.feedback_id)) return null;
    const feedback_id = input.feedback_id;
    if (input.event === "skip" && keys(input, ["install_id", "event", "feedback_id"])) return { install_id, event: "skip", feedback_id };
    if (input.event !== "submit" || !keys(input, ["install_id", "event", "feedback_id", "option_index", "text"])) return null;
    const option_index = input.option_index;
    if (option_index !== null && (!Number.isInteger(option_index) || option_index < 0 || option_index > 5)) return null;
    if (input.text !== null && !string(input.text, 1000)) return null;
    const text = input.text?.trim() || null;
    if (option_index === null && text === null) return null;
    return { install_id, event: "submit", feedback_id, option_index, text };
  }
  function validQuestion(value) {
    return keys(value, ["id", "question", "options", "allow_text"]) && uuid(value.id)
      && label(value.question, 1000) && typeof value.allow_text === "boolean"
      && Array.isArray(value.options) && value.options.length <= 6 && value.options.every(option => label(option, 500))
      && (value.allow_text || value.options.length > 0);
  }
  root.CapUserFeedbackProtocol = { validateRequest, validQuestion, keys };
  if (typeof module !== "undefined") module.exports = root.CapUserFeedbackProtocol;
})(globalThis);
