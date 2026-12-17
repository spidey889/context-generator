const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const {
  TEST_FILES,
  PREFIX,
  EXPECTED_TESTS,
  NAME_PATTERN,
  findSelectedCount
} = require("../scripts/run-firefox-code-checks");

test("Firefox workflow path filters include every dependency of the selected checks", () => {
  const workflow = fs.readFileSync(path.join(__dirname, "../.github/workflows/firefox-checks.yml"), "utf8");
  const paths = workflow.match(/paths:\r?\n(?: {6}- "[^"]+"\r?\n)+/)?.[0] || "";
  for (const required of ["test/helpers/**", "api/**", "backend/**", "config/**", "lib/**", "supabase/functions/**"]) {
    assert.ok(paths.includes(`"${required}"`), `firefox-checks.yml paths must include ${required}`);
  }
  for (const file of TEST_FILES) assert.ok(paths.includes(`"${file}"`), `firefox-checks.yml paths must include ${file}`);
  assert.match(workflow, /run: npm run test:firefox-code/);
});

test("Firefox checks select tests by a stable prefix and assert the matched count", () => {
  assert.equal(PREFIX, "Firefox: ");
  assert.equal(NAME_PATTERN, "^Firefox: ");
  assert.equal(findSelectedCount("not ok 1\n# tests 10\n# pass 9\n"), 10);
  let matched = 0;
  for (const file of TEST_FILES) {
    const source = fs.readFileSync(path.join(__dirname, "..", file), "utf8");
    matched += (source.match(/^test\("Firefox: /gm) || []).length;
  }
  assert.equal(matched, EXPECTED_TESTS, "Update EXPECTED_TESTS when the Firefox-prefixed test count changes");
});
