const test = require("node:test");
const assert = require("node:assert/strict");
const { openRoutinePR } = require("../scripts/open-routine-pr");

const sha = "a".repeat(40);
const url = "https://github.com/spidey889/context-generator/pull/123";

function simulate(state, autoMergeRequest, headRefOid = sha) {
  const calls = [];
  const result = openRoutinePR("Title", "Body", (command, args, input) => {
    if (command === "git") return args[0] === "branch" ? "codex/topic" : sha;
    calls.push(args[1]);
    if (args[1] === "create") {
      assert.equal(input, "Body");
      return url;
    }
    if (args[1] === "merge") {
      assert.deepEqual(args.slice(2, 7), [url, "--auto", "--squash", "--match-head-commit", sha]);
      return "";
    }
    return JSON.stringify({ state, autoMergeRequest, headRefOid });
  });
  assert.deepEqual(calls, ["create", "merge", "view"]);
  return result;
}

test("routine PRs request squash auto-merge immediately and verify the result", () => {
  assert.equal(simulate("OPEN", { mergeMethod: "SQUASH" }), "Squash auto-merge enabled");
  assert.equal(simulate("MERGED", null), "Merged");
});

test("an open PR alone or a changed head cannot count as success", () => {
  assert.throws(() => simulate("OPEN", null), /Could not verify/);
  assert.throws(() => simulate("OPEN", { mergeMethod: "SQUASH" }, "b".repeat(40)), /Could not verify/);
});
