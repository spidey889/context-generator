const assert = require("node:assert/strict");
const test = require("node:test");
const { checkContentScriptUpgrade } = require("../scripts/check-release-content-script");

const source = (id, behavior = "original") => [
  "(() => {",
  `  const CONTENT_SCRIPT_LOAD_ID = "${id}";`,
  `  window.result = "${behavior}";`,
  "})();",
  ""
].join("\n");

test("release check rejects changed content code that would reuse the old tab's load ID", () => {
  assert.throws(() => checkContentScriptUpgrade(source("v250"), source("v250", "updated")),
    /still uses v250; advance CONTENT_SCRIPT_LOAD_ID/);
});

test("release check accepts updated content with a new load ID", () => {
  assert.match(checkContentScriptUpgrade(source("v250"), source("v251", "updated")), /v250 -> v251/);
});

test("release check accepts an unchanged script including Windows checkout line endings", () => {
  const original = source("v250");
  assert.match(checkContentScriptUpgrade(original, original.replace(/\n/g, "\r\n")), /unchanged/);
});

test("release check fails when the previous or candidate marker cannot be verified", () => {
  assert.throws(() => checkContentScriptUpgrade("unknown baseline", source("v250")), /previous release/);
  assert.throws(() => checkContentScriptUpgrade(source("v250"), "unknown candidate"), /candidate/);
});
