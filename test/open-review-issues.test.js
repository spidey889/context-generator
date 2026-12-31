const test = require("node:test");
const assert = require("node:assert/strict");

const {
  parseOpenCodeFindings,
  parseCodeRabbitComment,
  parseCodeRabbitReviewBody,
  collectCodeRabbitFindings,
  findingKey,
  buildIssue,
  createReviewIssues,
  runOpenCode,
  runCodeRabbit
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
  assert.equal(findings[1].title, "Double negatives pass silently");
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

test("both issue titles identify the source PR and reviewer", () => {
  const [finding] = parseOpenCodeFindings(openCodeBody);
  const issue = buildIssue({
    reviewer: "opencode",
    finding,
    prNumber: 32,
    prUrl: "https://github.com/spidey889/context-generator/pull/32",
    commitSha: "67080d9d2f533a703010a6bef0b84d228fa20661"
  });
  assert.equal(issue.title, "P1: [PR #32] Wrong negation check (by OpenCode)");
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
  assert.equal(coderabbit.title, "P2: [PR #31] Long runs of trailing punctuation can freeze the page (by CodeRabbit)");
  assert.match(coderabbit.body, /Opened automatically by CodeRabbit\.$/);
});

test("issues are created once per finding and reruns only skip", async () => {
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
      const bot = { login: "github-actions[bot]" };
      return created.length === 0
        ? [{ number: 39, user: bot, body: `old\n${existingMarker}\n` }]
        : [{ number: 39, user: bot, body: existingMarker }, { number: 40, user: bot, body: created[0].body }];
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

test("OpenCode publishes one structured idea on a clean review and ignores incomplete suggestions", async () => {
  const idea = [
    "## Idea — Resume a failed handoff",
    "Problem: A user loses their prepared transfer after closing a destination.",
    "Change: Offer to reopen the destination from the existing recovery box.",
    "Benefit: Users could finish without summarizing the same chat twice.",
    "Tradeoff: One extra action in the dialog saves a long repeat request."
  ];
  const clean = "OpenCode review abc1234\n\nNo issues found in this PR.\n\n";
  const mixed = parseOpenCodeFindings("OpenCode review abc1234\n- **P1 — Lost draft** (`a.js:1`): Paste overwrites it.\n" + idea.join("\n"));
  assert.deepEqual(mixed.map(row => row.priority), ["P1", "Idea"]);
  assert.doesNotMatch(mixed[0].detail, /Tradeoff/);
  const posts = [];
  const request = async ({ method, path, body }) => {
    if (path.includes("/comments?")) return [
      clean + idea.slice(0, 4).join("\n") + "\n\n[github run](x)",
      clean + idea.join("\n").replace("Resume a failed handoff", "Short actionable title"),
      clean + "## Ideas\n- **P1 — Example** (`sample.js:1`): just an example.",
      clean + "- **P2 — No location**: Something might be wrong.",
      clean + [...idea, ...idea.map(s => s.replace("Resume", "Repeat"))].join("\n")
    ].map(body => ({ user: { login: "github-actions[bot]" }, body }));
    if (path.startsWith("/repos/o/r/issues?")) return posts;
    assert.equal(method, "POST");
    posts.push({ ...body, user: { login: "github-actions[bot]" }, number: 99 });
    return posts.at(-1);
  };
  const options = { request, repo: "o/r", prNumber: 32 };
  await runOpenCode(options);
  await runOpenCode(options);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].title, "Idea: [PR #32] Resume a failed handoff (by OpenCode)");
  assert.match(posts[0].body, /Tradeoff: One extra action/);
  assert.doesNotMatch(posts[0].body, /Priority|Repeat a failed/);
});

test("OpenCode mode finds its own run comment and skips P3 suggestions", async () => {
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
      return [{ number: 39, user: { login: "github-actions[bot]" }, body: reviewMarker.marker }];
    }
    if (method === "POST" && path === "/repos/o/r/issues") {
      posts.push(body);
      return { number: 41, html_url: "https://example.test/issues/41" };
    }
    throw new Error(`unexpected request ${method} ${path}`);
  };
  const result = await runOpenCode({ request, repo: "o/r", prNumber: 32 });
  assert.equal(result.created.length, 1);
  assert.equal(result.skipped.length, 1);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].title, "P2: [PR #32] Double negatives pass silently (by OpenCode)");
  assert.match(posts[0].body, /Found by OpenCode while reviewing \[#32\]\(https:\/\/github\.com\/o\/r\/pull\/32\)/);
  assert.doesNotMatch(posts[0].body, /api\.github\.com\/repos\/o\/r\/pull\/32/);
  assert.match(posts[0].body, /Opened automatically by OpenCode\.$/);
});

test("finding identity ignores PR and line moves while separating same-line findings", () => {
  const base = {
    priority: "P1",
    title: "Wrong negation check",
    location: "evaluation/cases.json:39",
    detail: "- **P1 — Wrong negation check** (`evaluation/cases.json:39`): Warnings are flagged."
  };
  assert.equal(
    findingKey("opencode", base),
    findingKey("opencode", {
      ...base,
      location: "evaluation/cases.json:45",
      detail: base.detail.replace(":39", ":45-47")
    })
  );
  assert.notEqual(findingKey("opencode", base), findingKey("opencode", { ...base, title: "Other bug" }));

  const located = { ...base, title: "evaluation/cases.json:39" };
  const sameLineA = { ...located, detail: "Double negatives pass silently at evaluation/cases.json:39." };
  const sameLineB = { ...located, detail: "A different problem on evaluation/cases.json:39." };
  assert.notEqual(findingKey("opencode", sameLineA), findingKey("opencode", sameLineB));
  assert.equal(
    findingKey("opencode", sameLineA),
    findingKey("opencode", { ...sameLineA, location: "evaluation/cases.json:99", detail: sameLineA.detail.replace(":39", ":99") })
  );

  const cr = { ...base, sourceId: "95449043ee59c277f75c59b6" };
  assert.equal(
    findingKey("coderabbit", cr),
    findingKey("coderabbit", { ...cr, title: "Reworded title", location: "evaluation/cases.json:99" })
  );
});

test("pagination reads past the first 500 items for issues and comments", async () => {
  const [finding] = parseOpenCodeFindings(openCodeBody);
  const existing = buildIssue({
    reviewer: "opencode",
    finding,
    prNumber: 32,
    prUrl: "https://github.com/o/r/pull/32",
    commitSha: "67080d9"
  });
  const requestedPages = [];
  const request = async ({ method = "GET", path }) => {
    requestedPages.push(path);
    if (path.startsWith("/repos/o/r/issues?")) {
      const page = Number(path.match(/[?&]page=(\d+)/)[1]);
      if (page < 6) {
        return Array.from({ length: 100 }, (_, i) => ({ number: i, body: "filler" }));
      }
      if (page === 6) {
        return [{ number: 39, user: { login: "github-actions[bot]" }, body: existing.marker }];
      }
      return [];
    }
    throw new Error(`unexpected request ${method} ${path}`);
  };
  const result = await createReviewIssues({
    reviewer: "opencode",
    findings: [finding],
    prNumber: 32,
    prUrl: "https://github.com/o/r/pull/32",
    commitSha: "67080d9",
    repo: "o/r",
    request
  });
  assert.equal(result.created.length, 0);
  assert.equal(result.skipped.length, 1);
  assert.ok(requestedPages.some(path => path.endsWith("page=6")));
});

test("markers in user-authored issues or pull requests do not suppress publication", async () => {
  const [finding] = parseOpenCodeFindings(openCodeBody);
  const marker = buildIssue({
    reviewer: "opencode",
    finding,
    prNumber: 32,
    prUrl: "https://github.com/o/r/pull/32",
    commitSha: "67080d9"
  }).marker;
  const posts = [];
  const request = async ({ method = "GET", path, body }) => {
    if (path.startsWith("/repos/o/r/issues?")) {
      return [
        { number: 1, user: { login: "spidey889" }, body: marker },
        { number: 2, user: { login: "github-actions[bot]" }, pull_request: {}, body: marker },
        { number: 3, user: { login: "github-actions[bot]" }, body: marker.replace("opencode", "coderabbit") }
      ];
    }
    if (method === "POST" && path === "/repos/o/r/issues") {
      posts.push(body);
      return { number: 42, html_url: "https://example.test/issues/42" };
    }
    throw new Error(`unexpected request ${method} ${path}`);
  };
  const result = await createReviewIssues({
    reviewer: "opencode",
    findings: [finding],
    prNumber: 32,
    prUrl: "https://github.com/o/r/pull/32",
    commitSha: "67080d9",
    repo: "o/r",
    request
  });
  assert.equal(result.created.length, 1);
  assert.equal(result.skipped.length, 0);
  assert.equal(posts.length, 1);
});

test("OpenCode mode reads review comments beyond the first 500 PR comments", async () => {
  const posts = [];
  const request = async ({ method = "GET", path, body }) => {
    if (path.startsWith("/repos/o/r/issues/32/comments?")) {
      const page = Number(path.match(/[?&]page=(\d+)/)[1]);
      if (page < 6) {
        return Array.from({ length: 100 }, (_, i) => ({ user: { login: "someone" }, body: `filler ${i}` }));
      }
      if (page === 6) {
        return [
          {
            user: { login: "github-actions[bot]" },
            body: "OpenCode review abc1234\n\n- **P1 — Bug on old PR** (`a.js:1`): Details.\n\n[github run](x)"
          }
        ];
      }
      return [];
    }
    if (path.startsWith("/repos/o/r/issues?")) return [];
    if (method === "POST" && path === "/repos/o/r/issues") {
      posts.push(body);
      return { number: 60, html_url: "https://example.test/issues/60" };
    }
    throw new Error(`unexpected request ${method} ${path}`);
  };
  const result = await runOpenCode({ request, repo: "o/r", prNumber: 32 });
  assert.equal(result.created.length, 1);
  assert.equal(posts.length, 1);
  assert.match(posts[0].title, /^P1: \[PR #32\] Bug on old PR \(by OpenCode\)$/);
});

test("CodeRabbit mode sweeps every prior review and links to the PR page", async () => {
  const posts = [];
  const request = async ({ method = "GET", path, body }) => {
    if (path.startsWith("/repos/o/r/pulls/31/reviews?") && path.includes("reviews?per_page")) {
      return [
        { id: 1, user: { login: "coderabbitai[bot]" }, body: reviewBody, commit_id: "2a8905c", html_url: "https://github.com/o/r/pull/31#pullrequestreview-1" },
        { id: 2, user: { login: "coderabbitai[bot]" }, body: "", commit_id: "2a8905c", html_url: "https://github.com/o/r/pull/31#pullrequestreview-2" },
        { id: 3, user: { login: "someone" }, body: "", commit_id: "2a8905c" }
      ];
    }
    if (path.startsWith("/repos/o/r/pulls/31/reviews/1/comments")) return [];
    if (path.startsWith("/repos/o/r/pulls/31/reviews/2/comments")) {
      return [
        {
          user: { login: "coderabbitai[bot]" },
          path: "a.js",
          line: 2,
          body: codeRabbitComment,
          html_url: "https://github.com/o/r/pull/31#discussion_r1"
        }
      ];
    }
    if (path.startsWith("/repos/o/r/issues?")) return [];
    if (method === "POST" && path === "/repos/o/r/issues") {
      posts.push(body);
      return { number: 50 + posts.length, html_url: `https://example.test/issues/${50 + posts.length}` };
    }
    throw new Error(`unexpected request ${method} ${path}`);
  };
  const result = await runCodeRabbit({ request, repo: "o/r", prNumber: 31 });
  assert.equal(result.created.length, 3);
  assert.equal(posts.length, 3);
  assert.match(posts[0].body, /Found by CodeRabbit while reviewing \[#31\]\(https:\/\/github\.com\/o\/r\/pull\/31\)/);
  assert.doesNotMatch(posts[0].body, /api\.github\.com/);
});

test("plain priority paragraphs from PR 38 are findings too", () => {
  const rows = parseOpenCodeFindings("OpenCode review 9807f29\n\nP2 — `api/summarize.js:670` loses output.\n\nP3 — `docs/file.md:17` needs a correction.\n\nNo P0/P1 issues found.");
  assert.deepEqual(rows.map(row => [row.priority, row.location]), [["P2", "api/summarize.js:670"], ["P3", "docs/file.md:17"]]);
});

test("both pre-54 marker formats prevent duplicate publication", async () => {
  const hash = value => require("node:crypto").createHash("sha256").update(value).digest("hex").slice(0, 24);
  const keys = [hash("opencode|39|evaluation/cases.json|wrong negation check"),
    hash("opencode|39|evaluation/cases.json:39|evaluation/cases.json:39")];
  const result = await createReviewIssues({
    reviewer: "opencode", findings: parseOpenCodeFindings(openCodeBody).slice(0, 2), prNumber: 39, repo: "o/r",
    request: async ({ method }) => {
      assert.notEqual(method, "POST");
      return keys.map((key, i) => ({ user: { login: "github-actions[bot]" },
        body: "Found by OpenCode while reviewing [#39](url)\n\n" + parseOpenCodeFindings(openCodeBody)[i].detail + "\n\n<!-- review-issue:v1 opencode " + key + " -->" }));
    }
  });
  assert.equal(result.skipped.length, 2);
});

test("legacy OpenCode location markers cannot suppress a different finding on the same line", async () => {
  const old = parseOpenCodeFindings(openCodeBody)[1];
  const key = require("node:crypto").createHash("sha256").update("opencode|39|evaluation/cases.json:39|evaluation/cases.json:39").digest("hex").slice(0, 24);
  const body = "Found by OpenCode while reviewing [#39](url)\n\n" + old.detail + "\n\n<!-- review-issue:v1 opencode " + key + " -->";
  const other = parseOpenCodeFindings(old.detail.replace("Double negatives", "Empty items"))[0];
  const result = await createReviewIssues({ reviewer: "opencode", findings: [old, other], prNumber: 39, repo: "o/r",
    request: async ({ method }) => method === "POST" ? {} : [{ user: { login: "github-actions[bot]" }, body }]
  });
  assert.equal(result.created.length, 1);
  assert.match(result.created[0].title, /Empty items/);
});

test("CodeRabbit issue 47 still matches the same source on a later PR", async () => {
  const body = "Found by CodeRabbit while reviewing [#39](url)\n\n<!-- review-issue:v1 coderabbit cd71283d037a91ca60000a6d -->";
  const result = await createReviewIssues({ reviewer: "coderabbit", prNumber: 66, repo: "o/r",
    findings: [{ sourceId: "3df70311bf4330bff275dd6d", title: "Moved review", location: "workflow.yml:55" }],
    request: async ({ method }) => method === "POST" ? {} : [{ user: { login: "github-actions[bot]" }, body }]
  });
  assert.equal(result.skipped.length, 1);
});

test("a run title alone cannot redirect OpenCode publication", async () => {
  const request = async () => [{ user: { login: "github-actions[bot]" }, body: openCodeBody }];
  await assert.rejects(runOpenCode({ request, repo: "o/r", prNumber: 88, verifyRunId: "123" }), /run link/);
});

test("interrupted review without its own bot comment does not sweep older findings", async () => {
  const bot = { login: "github-actions[bot]" };
  const linked = openCodeBody.replace("/spidey889/context-generator/actions/runs/49750865563", "/o/r/actions/runs/123");
  for (const comments of [
    [],
    [{ user: bot, body: openCodeBody }],
    [{ user: { login: "someone" }, body: linked }, { user: bot, body: linked + "\nnot a footer" }]
  ]) {
    const result = await runOpenCode({
      repo: "o/r", prNumber: 88, verifyRunId: "123", allowUnpublished: true,
      request: async ({ path }) => {
        assert.match(path, /^\/repos\/o\/r\/issues\/88\/comments\?/);
        return comments;
      }
    });
    assert.deepEqual(result, { created: [], skipped: [] });
  }
  await assert.rejects(runOpenCode({ allowUnpublished: true }), /Missing review run ID/);
});

test("interrupted review with its own bot comment publishes exactly once across replays", async () => {
  const bot = { login: "github-actions[bot]" };
  const body = "OpenCode review abc1234\n\n- **P2 — Missing setting** (`sample.js:2`): Example.\n\n[github run](https://github.com/o/r/actions/runs/123)";
  const issues = [];
  const request = async ({ method = "GET", path, body: issue }) => {
    if (path.startsWith("/repos/o/r/issues/88/comments?")) return [{ user: bot, body }];
    if (path.startsWith("/repos/o/r/issues?")) return issues;
    assert.equal(method, "POST");
    assert.equal(path, "/repos/o/r/issues");
    issues.push({ ...issue, number: 99, user: bot });
    return issues.at(-1);
  };
  const options = { request, repo: "o/r", prNumber: 88, verifyRunId: "123", allowUnpublished: true };
  assert.equal((await runOpenCode(options)).created.length, 1);
  const replay = await runOpenCode(options);
  assert.equal(replay.created.length, 0);
  assert.equal(replay.skipped.length, 1);
  assert.equal(issues.length, 1);
});

test("the automatic workflow admits interrupted reviews and passes their run identity", () => {
  const { readFileSync } = require("node:fs");
  const { resolve } = require("node:path");
  const workflow = readFileSync(resolve(__dirname, "../.github/workflows/opencode-issues.yml"), "utf8");
  const conclusions = workflow.match(/contains\(fromJSON\('([^']+)'\), github\.event\.workflow_run\.conclusion\)/);
  assert.ok(conclusions, "automatic run must gate on explicit conclusions");
  assert.deepEqual(JSON.parse(conclusions[1]).sort(), ["cancelled", "failure", "success", "timed_out"]);
  for (const [variable, field] of [["REVIEW_RUN_CONCLUSION", "conclusion"], ["REVIEW_RUN_ID", "id"]]) {
    assert.ok(workflow.includes(variable + ": ${{ github.event.workflow_run." + field + " }}"));
  }
});
