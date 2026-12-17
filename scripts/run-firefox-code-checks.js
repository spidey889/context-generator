// Runs the Firefox-specific unit tests selected by the stable "Firefox: "
// test-name prefix. Require actual passes, not skips, TODOs or file placeholders.
const { spawnSync } = require("node:child_process");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const TEST_FILES = [
  "test/background.test.js",
  "test/extension-packaging.test.js",
  "test/large-transfer.test.js",
  "test/platform-content.test.js",
  "test/request-security.test.js",
  "test/telemetry-delivery.test.js"
];
const PREFIX = "Firefox: ";
const EXPECTED_TESTS = 10;
const NAME_PATTERN = `^${PREFIX.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`;

function allFirefoxChecksPassed(output, expected = EXPECTED_TESTS) {
  const lines = output.split(/\r?\n/);
  // Node reports a passing file placeholder if none of its tests match.
  const named = lines.filter(line => /^ok \d+ - (.*)$/.exec(line)?.[1].startsWith(PREFIX)).length;
  return named === expected && lines.includes(`# tests ${expected}`) && lines.includes(`# pass ${expected}`);
}

if (require.main === module) {
  const result = spawnSync(process.execPath, [
    "--test", "--test-reporter=tap", "--test-timeout=30000",
    `--test-name-pattern=${NAME_PATTERN}`, ...TEST_FILES
  ], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  process.stdout.write(result.stdout || "");
  process.stderr.write(result.stderr || "");
  if (result.error) {
    console.error(result.error.message);
    process.exit(1);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
  if (!allFirefoxChecksPassed(result.stdout || "")) {
    console.error(`Expected exactly ${EXPECTED_TESTS} "${PREFIX}" tests to run and pass. See TAP results above.`);
    process.exit(1);
  }
}

module.exports = { TEST_FILES, PREFIX, EXPECTED_TESTS, NAME_PATTERN, allFirefoxChecksPassed };
