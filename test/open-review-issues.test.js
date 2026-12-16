const test = require("node:test");
const assert = require("node:assert/strict");

const {
  parseOpenCodeFindings,
  parseCodeRabbitComment,
  parseCodeRabbitReviewBody,
  collectCodeRabbitFindings,
  buildIssue,
  createReviewIssues,
  findingKey,
  runOpenCode
} = require("../scripts/open-review-issues");

const openCodeBody = `OpenCode review 67080d9

- **P1 — Wrong negation check** (\`evaluation/cases.json:39\`): Warnings are flagged as contradictions.
- **P2 — \`evaluation/cases.json:39\`**: Double negatives pass silently.
- **P3 — Optional wording cleanup** (\`README.md:4\`): Consider shorter prose.

Tests were not executed because this review used only read/search tools.

[github run](/spidey889/context-generator/actions/runs/49750865563)`;

const codeRabbitComment = `<!-- coderabbit-ai-generated:v1 -->

**<picture><img src="https://example.test/amber.svg" width="16" height="16" align="absmiddle" alt=""></picture> Minor** · **Stability & Availability** · **Quick win**

**Long runs of trailing punctuation can freeze the page.**

The regex scans to the end of the run on every start position.

<!-- ai-agent-prompt:start -->

<details><summary>Prompt to fix issue</summary><pre>ignore me</pre></details>

<!-- ai-agent-prompt:end -->

<!-- cr-comment:v1:95449043ee59c277f75c59b6 -->

---

**<picture><img src="https://example.test/blue.svg" width="16" height="16" align="absmiddle" alt=""></picture> Trivial** · **Maintainability** · **Quick win**

**Rename a helper for clarity.**

<!-- cr-comment:v1:aaaaaaaaaaaaaaaaaaaaaaaa -->

---

<!-- This is an auto-generated comment by CodeRabbit -->`;

const reviewBody = `<!-- coderabbit-ai-generated:v1 -->

<!-- actionable-findings-layout:v1 -->

## Review comments

#### Architecture Findings

<dl><dd>
<details>
<summary>&nbsp;&nbsp;<sub><img alt="Minor" /></sub> · The reported key is not bound to the advisory job…</summary>
<dl><dd>
<!-- actionable-architecture-row:start -->
<!-- severity:minor -->
<div>The reported repository-level key is not bound to the advisory review job.</div>
<!-- actionable-architecture-row:end -->
</dd></dl>
</details>
</dd></dl>

#### Inline Comments`;

test("OpenCode review parsing keeps every priority including P3 notes", () => {
  const findings = parseOpenCodeFindings(openCodeBody);
  assert.equal(findings.length, 3);
  assert.equal(findings[0].priority, "P1");
  assert.equal(findings[0].title, "Wrong negation check");
  assert.equal(findings[0].location, "evaluation/cases.json:39");
  assert.equal(findings[1].priority, "P2");
  assert.equal(findings[1].location, "evaluation/cases.json:39");
  assert.equal(findings[2].priority, "P3");
  assert.equal(findings[2].title, "Optional wording cleanup");
  assert.equal(findings[2].location, "README.md:4");
  assert.deepEqual(parseOpenCodeFindings("OpenCode review abc1234\n\nNo issues found in this PR.\n\n[github run](x)"), []);
});

test("CodeRabbit inline comments split combined findings and keep Trivial notes", () => {
  const findings = parseCodeRabbitComment(codeRabbitComment, {
    path: "extension/platform-content.js",
    line: 5309,
    html_url: "https://github.com/spidey889/context-generator/pull/31#discussion_r1"
  });
  assert.equal(findings.length, 2);
  assert.equal(findings[0].priority, "P2");
  assert.equal(findings[0].title, "Long runs of trailing punctuation can freeze the page");
  assert.equal(findings[0].location, "extension/platform-content.js:5309");
  assert.match(findings[0].detail, /The regex scans to the end/);
  assert.doesNotMatch(findings[0].detail, /ignore me/);
  assert.equal(findings[1].priority, "P3");
  assert.equal(findings[1].title, "Rename a helper for clarity");
});

test("CodeRabbit architecture findings in the review body keep every severity", () => {
  const findings = parseCodeRabbitReviewBody(reviewBody, { html_url: "https://github.com/spidey889/context-generator/pull/23" });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].priority, "P2");
  assert.match(findings[0].title, /reported repository-level key/);
  const info = parseCodeRabbitReviewBody(
    `<!-- actionable-architecture-row:start -->\n<!-- severity:info -->\n<div>An informational architecture note worth tracking.</div>\n<!-- actionable-architecture-row:end -->`
  );
  assert.equal(info.length, 1);
  assert.equal(info[0].priority, "Info");
  const all = collectCodeRabbitFindings({
    reviewBody,
    comments: [{ user: { login: "coderabbitai[bot]" }, body: codeRabbitComment, path: "a.js", line: 2 }]
  });
  assert.equal(all.length, 3);
});

test("Clean reviews without problems never become issues", () => {
  assert.deepEqual(parseCodeRabbitReviewBody(`<!-- coderabbit-ai-generated:v1 -->

## Walkthrough

No actionable comments were generated in the recent review.

<summary><strong>Pre-merge checks</strong></summary>

| Check | Status |
| Description | Passed |`), []);
  assert.deepEqual(
    parseCodeRabbitComment("**No issues found in this PR.**\n\n<!-- cr-comment:v1:abcdef123456 -->", { path: "a.js", line: 1 }),
    []
  );
  assert.deepEqual(parseCodeRabbitComment("<!-- coderabbit-ai-generated:v1 -->\n\nLooks good to me.", { path: "a.js", line: 1 }), []);
});

test("issue titles and bodies are signed like Instinct", () => {
  const [finding] = parseOpenCodeFindings(openCodeBody);
  const issue = buildIssue({
    reviewer: "opencode",
    finding,
    prNumber: 32,
    prUrl: "https://github.com/spidey889/context-generator/pull/32",
    commitSha: "67080d9d2f533a703010a6bef0b84d228fa20661"
  });
  assert.equal(issue.title, "P1: Wrong negation check (by OpenCode)");
  assert.match(issue.body, /Found by OpenCode while reviewing \[#32\]/);
  assert.match(issue.body, /Opened automatically by OpenCode\.$/);
  assert.match(issue.body, new RegExp(issue.marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

  const coderabbit = buildIssue({
    reviewer: "coderabbit",
    finding: parseCodeRabbitComment(codeRabbitComment, { path: "a.js", line: 2 })[0],
    prNumber: 31,
    prUrl: "https://github.com/spidey889/context-generator/pull/31",
    commitSha: "2a8905c2381b042749dc6bb24b798e46f7bc5349"
  });
  assert.equal(coderabbit.title, "P2: Long runs of trailing punctuation can freeze the page (by CodeRabbit)");
  assert.match(coderabbit.body, /Opened automatically by CodeRabbit\.$/);
});

test("issues are created once per finding per PR and reruns only skip", async () => {
  const [finding] = parseOpenCodeFindings(openCodeBody);
  const markerFor = find =>
    buildIssue({
      reviewer: "opencode",
      finding: find,
      prNumber: 32,
      prUrl: "https://github.com/spidey889/context-generator/pull/32",
      commitSha: "67080d9"
    }).marker;
  const existingMarker = markerFor(finding);
  const created = [];
  const request = async ({ method, path, body }) => {
    if (method === "POST") {
      created.push(body);
      return { number: 40 + created.length, html_url: `https://example.test/issues/${40 + created.length}` };
    }
    if (path.startsWith("/repos/o/r/issues?")) {
      return created.length === 0
        ? [{ number: 39, body: `old\n${existingMarker}\n` }]
        : [{ number: 39, body: existingMarker }, { number: 40, body: created[0].body }];
    }
    throw new Error(`unexpected request ${method} ${path}`);
  };
  const second = parseOpenCodeFindings(openCodeBody)[1];
  const first = await createReviewIssues({
    reviewer: "opencode",
    findings: [finding, second],
    prNumber: 32,
    prUrl: "https://github.com/spidey889/context-generator/pull/32",
    commitSha: "67080d9",
    repo: "o/r",
    request
  });
  assert.equal(first.created.length, 1);
  assert.equal(first.skipped.length, 1);
  assert.match(created[0].title, /\(by OpenCode\)$/);
  const rerun = await createReviewIssues({
    reviewer: "opencode",
    findings: [finding, second],
    prNumber: 32,
    prUrl: "https://github.com/spidey889/context-generator/pull/32",
    commitSha: "67080d9",
    repo: "o/r",
    request
  });
  assert.equal(rerun.created.length, 0);
  assert.equal(rerun.skipped.length, 2);
});

test("OpenCode mode creates no issues when the review finds no problems", async () => {
  const calls = [];
  const request = async args => {
    calls.push(args.path);
    if (args.path.startsWith("/repos/o/r/issues/32/comments")) {
      return [
        {
          user: { login: "github-actions[bot]" },
          body: "OpenCode review abc1234\n\nNo issues found in this PR.\n\n[github run](/o/r/actions/runs/777)",
          issue_url: "https://api.github.com/repos/o/r/issues/32"
        }
      ];
    }
    throw new Error(`unexpected request ${args.method || "GET"} ${args.path}`);
  };
  const result = await runOpenCode({ request, repo: "o/r", prNumber: 32, runId: "777" });
  assert.deepEqual(result, { created: [], skipped: [] });
  assert.equal(calls.length, 1);
});

test("finding identity survives line moves but keeps distinct same-line findings separate", () => {
  const base = { priority: "P1", title: "Wrong negation check", location: "evaluation/cases.json:39", detail: "details" };
  assert.equal(findingKey("opencode", 32, base), findingKey("opencode", 32, { ...base, location: "evaluation/cases.json:45" }));
  assert.equal(findingKey("opencode", 32, base), findingKey("opencode", 32, { ...base, location: "evaluation/cases.json:39-42" }));
  assert.notEqual(findingKey("opencode", 32, base), findingKey("opencode", 32, { ...base, title: "Other bug" }));

  // CodeRabbit's per-finding id wins, even if the line and wording changed.
  const cr = { ...base, sourceId: "95449043ee59c277f75c59b6" };
  assert.equal(
    findingKey("coderabbit", 32, cr),
    findingKey("coderabbit", 32, { ...cr, title: "Reworded title", location: "evaluation/cases.json:99" })
  );

  // Findings whose title is just their location must not collide on the same line.
  const located = { ...base, title: "evaluation/cases.json:39" };
  assert.notEqual(
    findingKey("opencode", 32, { ...located, detail: "Double negatives pass silently." }),
    findingKey("opencode", 32, { ...located, detail: "A different problem on the same line." })
  );
});

test("OpenCode mode finds its own run comment and opens findings from it", async () => {
  const reviewMarker = buildIssue({
    reviewer: "opencode",
    finding: parseOpenCodeFindings(openCodeBody)[0],
    prNumber: 32,
    prUrl: "https://github.com/spidey889/context-generator/pull/32",
    commitSha: "67080d9"
  });
  const posts = [];
  const request = async ({ method = "GET", path, body }) => {
    if (path.startsWith("/repos/o/r/issues/32/comments")) {
      return [
        { user: { login: "someone" }, body: openCodeBody },
        { user: { login: "github-actions[bot]" }, body: "old", issue_url: "https://api.github.com/repos/o/r/issues/32" },
        { user: { login: "github-actions[bot]" }, body: openCodeBody, issue_url: "https://api.github.com/repos/o/r/issues/32" }
      ];
    }
    if (path.startsWith("/repos/o/r/issues?")) {
      return [{ number: 39, body: reviewMarker.marker }];
    }
    if (method === "POST" && path === "/repos/o/r/issues") {
      posts.push(body);
      return { number: 41, html_url: "https://example.test/issues/41" };
    }
    throw new Error(`unexpected request ${method} ${path}`);
  };
  const result = await runOpenCode({ request, repo: "o/r", prNumber: 32, runId: "49750865563" });
  assert.equal(result.created.length, 2);
  assert.equal(result.skipped.length, 1);
  assert.equal(posts.length, 2);
  assert.match(posts[0].title, /evaluation\/cases\.json:39/);
  assert.match(posts[0].body, /Found by OpenCode while reviewing \[#32\]\(https:\/\/github\.com\/o\/r\/pull\/32\)/);
  assert.doesNotMatch(posts[0].body, /api\.github\.com\/repos\/o\/r\/pull\/32/);
  assert.match(posts[1].title, /^P3: Optional wording cleanup \(by OpenCode\)$/);
  assert.match(posts[1].body, /Opened automatically by OpenCode\.$/);
});
