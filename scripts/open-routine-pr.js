const { execFileSync } = require("node:child_process");
const { readFileSync } = require("node:fs");

const repo = "spidey889/context-generator";
function run(command, args, input) {
  return execFileSync(command, args, {
    input, encoding: "utf8", stdio: ["pipe", "pipe", "inherit"]
  }).trim();
}

function openRoutinePR(title, body, exec = run) {
  if (!title?.trim() || !body.trim()) throw new Error("Supply a title and pipe the PR description to stdin.");
  const branch = exec("git", ["branch", "--show-current"]);
  if (!branch || branch === "master") throw new Error("Switch to the pushed topic branch first.");
  // Pin the local commit before opening the PR. A concurrent push must not
  // silently select a different commit for auto-merge.
  const sha = exec("git", ["rev-parse", "HEAD"]);
  const gh = (args, input) => exec("gh", ["pr", ...args, "--repo", repo], input);
  const url = gh(["create", "--base", "master", "--head", branch, "--title", title, "--body-file", "-"], body);
  console.log(url);
  if (!url.startsWith("https://github.com/" + repo + "/pull/") || !/\/pull\/\d+$/.test(url)) {
    throw new Error("Unexpected PR URL. Check the created PR before enabling auto-merge.");
  }
  gh(["merge", url, "--auto", "--squash", "--match-head-commit", sha]);
  const pr = JSON.parse(gh(["view", url, "--json", "headRefOid,state,autoMergeRequest"]));
  if (pr.headRefOid !== sha || !(pr.state === "MERGED" || (pr.state === "OPEN" && pr.autoMergeRequest?.mergeMethod === "SQUASH"))) {
    throw new Error("Could not verify squash auto-merge for " + sha + " on " + url);
  }
  return pr.state === "MERGED" ? "Merged" : "Squash auto-merge enabled";
}

if (require.main === module) {
  console.log(openRoutinePR(process.argv[2], readFileSync(0, "utf8")));
}
module.exports = { openRoutinePR };
