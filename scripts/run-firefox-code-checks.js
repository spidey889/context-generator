// Runs the Firefox-specific unit tests selected by the stable "Firefox: "
// test-name prefix. Fails if the number of selected tests drifts, so a renamed
// or newly added Firefox test cannot silently stop running in CI.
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

function findSelectedCount(output) {
  const counts = [...output.matchAll(/^# tests (\d+)$/gm)].map(match => Number(match[1]));
  return counts.length ? counts[counts.length - 1] : 0;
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
  const selected = findSelectedCount(result.stdout || "");
  if (selected !== EXPECTED_TESTS) {
    console.error(`Expected ${EXPECTED_TESTS} "${PREFIX}" tests, but selected ${selected}. ` +
      "Update EXPECTED_TESTS or fix the test names.");
    process.exit(1);
  }
}

module.exports = { TEST_FILES, PREFIX, EXPECTED_TESTS, NAME_PATTERN, findSelectedCount };
