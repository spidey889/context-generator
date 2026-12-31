// Turns review findings from OpenCode and CodeRabbit into tracked GitHub issues.
// Parsing stays deterministic: the reviewer output is untrusted Markdown, so only
// structured findings become issues and bodies are built from parsed fields.

const crypto = require("node:crypto");

const REVIEWERS = {
  opencode: { name: "OpenCode", bot: "github-actions[bot]" },
  coderabbit: { name: "CodeRabbit", bot: "coderabbitai[bot]" }
};

const CODERABBIT_PRIORITY = {
  critical: "P0",
  major: "P1",
  minor: "P2",
  trivial: "P3",
  info: "Info"
};

function normalizeText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function isCleanVerdict(text) {
  const normalized = normalizeText(text).toLowerCase();
  return /^(?:no (?:issues?|problems?|findings?|bugs?)\b|lgtm\b|no actionable comments?\b|actionable comments posted:\s*0\b)/.test(normalized);
}

function cleanTitle(value, maxLength = 180) {
  let title = normalizeText(value)
    .replace(/^[`*_]+|[`*_]+$/g, "")
    .replace(/^P[0-3]\s*[—–:.-]?\s*/i, "")
    .replace(/\.+$/, "")
    .trim();
  if (title.length > maxLength) title = title.slice(0, maxLength - 1).trimEnd() + "…";
  return title || "Review finding";
}

function stripLineNumbers(value) {
  return String(value || "").replace(/:\d+(?:-\d+)?\b/g, ":L");
}

function pullRequestUrl(serverUrl, repo, prNumber) {
  return `${String(serverUrl || "https://github.com").replace(/\/+$/, "")}/${repo}/pull/${prNumber}`;
}

function clip(value, maxLength) {
  const text = String(value || "");
  return text.length > maxLength ? text.slice(0, maxLength) : text;
}

// OpenCode findings are bullets such as:
// - **P2 — Title** (`file:line`): detail
// Keep legacy priorities readable for historical issue markers.
function parseOpenCodeFindings(body) {
  const lines = String(body || "").split(/\r?\n/);
  const findings = [];
  let current = null;

  const flush = () => {
    if (!current) return;
    const level = Number(current.level);
    let title = cleanTitle(current.title);
    const rest = normalizeText(current.rest.replace(/^[:\-—–]\s*/, ""));
    const locationMatch =
      current.title.match(/`?([^\s`()]+:\d+(?:-\d+)?)`?/) ||
      rest.match(/`([^`\s]+:\d+(?:-\d+)?)`/) ||
      rest.match(/\b((?:[\w.-]+\/)+[\w.-]+:\d+(?:-\d+)?)\b/);
    const locationOnlyTitle = /^`?[^\s`()]+:\d+(?:-\d+)?`?$/.test(normalizeText(current.title));
    const legacyTitle = title;
    if (locationOnlyTitle && rest) {
      title = cleanTitle(rest.split(/(?<=[.!?])\s/)[0] || rest);
    }
    findings.push({
      priority: `P${level}`,
      title,
      legacyTitle,
      location: locationMatch ? locationMatch[1] : "",
      detail: current.raw.join("\n").trim()
    });
    current = null;
  };

  for (const [index, line] of lines.entries()) {
    // The optional final section is prose, even if it quotes a finding format.
    if (/^\s*(?:#{1,6}\s+|\*\*)Ideas?\b/i.test(line)) {
      flush();
      const title = line.match(/^## Idea\s+[—–-]\s+(.+)$/i)?.[1]?.trim();
      if (!title || /^Short actionable title\.?$/i.test(title)) break;
      const fields = lines.slice(index + 1).filter(row => row.trim()).slice(0, 4);
      const names = ["Problem", "Change", "Benefit", "Tradeoff"];
      if (names.every((name, i) => fields[i]?.startsWith(name + ":") && fields[i].slice(name.length + 1).trim())) {
        findings.push({ priority: "Idea", title, location: "", detail: fields.join("\n\n") });
      }
      break;
    }
    // Some reviews use plain priority paragraphs instead of bold bullets (PR #38).
    const plain = line.match(/^\s*(?:[-*]\s+)?P([0-3])\s*[—–:-]\s*(`[^`]+:\d+(?:-\d+)?`)(.*)$/);
    if (plain) {
      flush();
      current = { level: plain[1], title: plain[2], rest: plain[3], raw: [line] };
      continue;
    }
    const start = line.match(/^\s*[-*]\s+\*\*P([0-3])\b(.*)$/);
    if (start) {
      flush();
      let remainder = start[2];
      let title = "";
      let rest = "";
      const closing = remainder.indexOf("**");
      if (closing !== -1) {
        title = remainder.slice(0, closing).replace(/^\s*[—–:.-]\s*/, "");
        rest = remainder.slice(closing + 2);
      } else {
        title = remainder.replace(/^\s*[—–:.-]\s*/, "");
      }
      current = { level: start[1], title, rest, raw: [line] };
      continue;
    }
    if (!current) continue;
    if (!line.trim()) {
      flush();
      continue;
    }
    if (/^\s*\[github run\]|^\s*\[OpenCode review/i.test(line)) {
      flush();
      continue;
    }
    current.raw.push(line);
  }
  flush();
  return findings;
}

function severityPriority(word) {
  const key = normalizeText(word).toLowerCase();
  return CODERABBIT_PRIORITY[key] || "";
}

// One GitHub inline review comment can hold several CodeRabbit findings separated
// by a horizontal rule and ending with <!-- cr-comment:v1:<hash> -->.
function parseCodeRabbitComment(body, meta = {}) {
  let text = String(body || "");
  if (!text.trim()) return [];
  text = text.replace(/<!-- ai-agent-prompt:start -->[\s\S]*?<!-- ai-agent-prompt:end -->/g, "");
  text = text.replace(/<!--\s*coderabbit-ai-generated:v1\s*-->/g, "");
  text = text.replace(/<!--\s*coderabbit-global-learning[^>]*-->/g, "");

  const blocks = text
    .split(/\n\s*---\s*\n/)
    .map(block => block.replace(/<!--\s*This is an auto-generated comment by CodeRabbit\s*-->/g, "").trim())
    .filter(block => block && /\*\*|<img|<!-- cr-comment:/.test(block));

  const findings = [];
  for (const rawBlock of blocks) {
    let block = rawBlock;
    const severityMatch =
      block.match(/\*\*<picture>[\s\S]*?<\/picture>\s*(Critical|Major|Minor|Trivial|Info)\*\*/i) ||
      block.match(/alt="(Critical|Major|Minor|Trivial|Info)"/i) ||
      block.match(/\*\*\s*(Critical|Major|Minor|Trivial|Info)\b[^*]*\*\*/i);
    const badgeWord = severityMatch ? severityMatch[1] : "";
    const leadingPriority = block.match(/^\*\*\s*P([0-4])\b/m);
    const priority = severityPriority(badgeWord) || (leadingPriority ? `P${leadingPriority[1]}` : "");

    const lines = block.split(/\r?\n/);
    let title = "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || /^<!--/.test(trimmed) || /<picture>/i.test(trimmed) || /^<details|^<\/details/.test(trimmed)) continue;
      const bold = trimmed.match(/^\*\*([^*]+)\*\*[.:]?$/);
      if (bold) {
        title = bold[1];
        break;
      }
      const plain = trimmed.replace(/^[-*]\s+/, "");
      if (plain && !plain.startsWith("<!--")) {
        title = plain;
        break;
      }
    }
    if (!title || isCleanVerdict(title)) continue;
    const titlePriority = normalizeText(title).match(/^P([0-4])\b/);
    const finalPriority = priority || (titlePriority ? `P${titlePriority[1]}` : "Info");

    const cleaned = block
      .replace(/<!--\s*(?:fingerprinting|cr-indicator-types|cr-comment|coderabbit)[^>]*-->/g, "")
      .replace(/<!-- coderabbit-global-learning[^>]*-->/g, "")
      .trim();

    findings.push({
      priority: finalPriority,
      title: cleanTitle(title),
      location: meta.path ? `${meta.path}${meta.line ? `:${meta.line}` : ""}` : "",
      detail: cleaned,
      url: meta.html_url || "",
      sourceId: (block.match(/<!--\s*cr-comment:v1:([a-f0-9]+)\s*-->/) || [])[1] || ""
    });
  }
  return findings;
}

// CodeRabbit also places architecture/out-of-diff findings directly in the review body.
function parseCodeRabbitReviewBody(body, meta = {}) {
  const findings = [];
  const rows = String(body || "").matchAll(
    /<!--\s*actionable-architecture-row:start\s*-->([\s\S]*?)<!--\s*actionable-architecture-row:end\s*-->/g
  );
  for (const row of rows) {
    const block = row[1];
    const severity = (block.match(/<!--\s*severity:([a-z]+)\s*-->/i) || [])[1] || "";
    const priority = severityPriority(severity);
    if (!priority) continue;
    const text = normalizeText(
      (block.match(/<div>([\s\S]*?)<\/div>/i) || [, block])[1].replace(/<[^>]+>/g, " ")
    );
    if (!text || isCleanVerdict(text)) continue;
    const firstSentence = text.split(/(?<=[.!?])\s/)[0] || text;
    findings.push({
      priority,
      title: cleanTitle(firstSentence),
      location: "",
      detail: `**${severity ? severity[0].toUpperCase() + severity.slice(1) : "Finding"}**\n\n${text}`,
      url: meta.html_url || ""
    });
  }
  return findings;
}

function collectCodeRabbitFindings({ reviewBody, comments = [], prNumber, commitSha, reviewUrl = "" }) {
  const findings = [];
  for (const comment of comments) {
    const login = comment?.user?.login || "";
    if (login !== REVIEWERS.coderabbit.bot) continue;
    const meta = {
      path: comment.path || "",
      line: comment.line || comment.original_line || "",
      html_url: comment.html_url || ""
    };
    findings.push(...parseCodeRabbitComment(comment.body, meta));
  }
  if (reviewBody) {
    findings.push(...parseCodeRabbitReviewBody(reviewBody, { html_url: reviewUrl }));
  }
  return findings;
}

function hashKey(identity) {
  return crypto.createHash("sha256").update(identity).digest("hex").slice(0, 24);
}

function findingKey(reviewer, finding) {
  const sourceId = normalizeText(finding.sourceId).toLowerCase();
  let identity;
  if (sourceId) {
    // CodeRabbit's per-finding id stays stable across commits and PRs.
    identity = [reviewer, `source:${sourceId}`].join("|");
  } else {
    // Keep identity repo-wide and independent of line numbers, so re-reporting
    // the same problem on a later commit or PR does not open a duplicate issue.
    const path = stripLineNumbers(normalizeText(finding.location)).toLowerCase();
    const title = stripLineNumbers(normalizeText(finding.title)).toLowerCase();
    const titleIsLocation = !title.includes(" ") && /:l$/.test(title);
    // Findings whose title is just their location need the detail to tell
    // apart separate problems reported on the same line.
    const basis = stripLineNumbers(normalizeText(titleIsLocation ? finding.detail : finding.title)).toLowerCase();
    identity = [reviewer, path, basis].join("|");
  }
  return hashKey(identity);
}

// Issues opened before the identity change carry keys from either of the two
// per-PR formulas. Keep recognizing them so old findings are not re-opened.
function legacyFindingKeys(reviewer, prNumber, finding) {
  const keys = [];
  const legacyTitle = normalizeText(finding.legacyTitle ?? finding.title).toLowerCase();
  keys.push(
    hashKey(
      [reviewer, prNumber, normalizeText(finding.location).toLowerCase(), legacyTitle].join("|")
    )
  );
  const sourceId = normalizeText(finding.sourceId).toLowerCase();
  if (sourceId) {
    keys.push(hashKey([reviewer, prNumber, `source:${sourceId}`].join("|")));
  } else {
    const path = normalizeText(finding.location).toLowerCase().replace(/:\d+(?:-\d+)?$/, "");
    const title = legacyTitle;
    const titleIsLocation = !title.includes(" ") && /:\d+(?:-\d+)?$/.test(title);
    const basis = titleIsLocation ? normalizeText(finding.detail).toLowerCase() : title;
    keys.push(hashKey([reviewer, prNumber, path, basis].join("|")));
  }
  return keys;
}

function issueMarker(reviewer, key) {
  return `<!-- review-issue:v1 ${reviewer} ${key} -->`;
}

function reviewerName(reviewer) {
  return (REVIEWERS[reviewer] || {}).name || reviewer;
}

function buildIssue({ reviewer, finding, prNumber, prUrl, commitSha }) {
  const name = reviewerName(reviewer);
  const key = findingKey(reviewer, finding);
  const title = `${finding.priority ? `${finding.priority}: ` : ""}[PR #${prNumber}] ${cleanTitle(finding.title)} (by ${name})`;
  const metadata = [];
  if (finding.priority === "Idea") metadata.push("**Type:** Product idea");
  else if (finding.priority) metadata.push(`**Priority:** ${finding.priority}`);
  if (finding.location) metadata.push(`**Location:** \`${finding.location}\``);
  const lines = [
    `Found by ${name} while reviewing [#${prNumber}](${prUrl})${commitSha ? ` at commit \`${String(commitSha).slice(0, 7)}\`` : ""}.`,
    "",
    ...(metadata.length ? [...metadata, ""] : []),
    clip(finding.detail, 12000),
    ""
  ];
  if (finding.url) lines.push(`[Source review comment](${finding.url})`, "");
  lines.push(issueMarker(reviewer, key), "", `Opened automatically by ${name}.`);
  return { title, body: lines.join("\n"), marker: issueMarker(reviewer, key), key };
}

async function githubRequest({ apiUrl, token, method = "GET", path, body }) {
  const response = await fetch(`${apiUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
      "User-Agent": "reviewer-issues"
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`${method} ${path} failed: ${response.status} ${detail.slice(0, 300)}`);
  }
  if (response.status === 204) return null;
  return response.json();
}

async function listAll(request, path) {
  const items = [];
  for (let page = 1; ; page++) {
    const separator = path.includes("?") ? "&" : "?";
    const batch = await request({ path: `${path}${separator}per_page=100&page=${page}` });
    if (!Array.isArray(batch) || batch.length === 0) break;
    items.push(...batch);
    if (batch.length < 100) break;
  }
  return items;
}

// Reuse of the marker avoids duplicate issues for the same finding across
// reviews, PRs and workflow reruns. Only issues written by this automation
// count as completion records.
async function createReviewIssues({ reviewer, findings, prNumber, prUrl, commitSha, repo, request }) {
  const results = { created: [], skipped: [] };
  if (!findings.length) return results;
  const existing = new Set();
  const rabbitPRs = new Set();
  const issues = await listAll(request, `/repos/${repo}/issues?state=all&sort=created&direction=desc`);
  for (const issue of issues) {
    if (!issue || issue.pull_request) continue;
    if (issue.user?.login !== "github-actions[bot]") continue;
    const match = String(issue.body || "").match(/<!-- review-issue:v1 (\S+) ([a-f0-9]+) -->\s*(?:Opened automatically by (?:OpenCode|CodeRabbit)\.)?\s*$/);
    if (!match || match[1] !== reviewer) continue;
    existing.add(match[2]);
    // Old CodeRabbit source IDs survive only inside a PR-scoped hash.
    // Check the incoming ID against the original PR, even on later reviews.
    if (reviewer === "coderabbit") {
      const original = issue.body.match(/^Found by CodeRabbit while reviewing \[#(\d+)\]/);
      if (original) rabbitPRs.add(original[1]);
    }
    // Old OpenCode issues include the original bullet. Rebuild its current
    // identity so a line move or a different PR still matches the old issue.
    if (reviewer === "opencode") {
      const original = issue.body.match(/^Found by OpenCode while reviewing \[#(\d+)\]/);
      const [row] = parseOpenCodeFindings(issue.body);
      if (original && row && legacyFindingKeys(reviewer, original[1], row).includes(match[2])) {
        existing.add(findingKey(reviewer, row));
      }
    }
  }
  const seen = new Set();
  for (const finding of findings) {
    const { title, body, key } = buildIssue({ reviewer, finding, prNumber, prUrl, commitSha });
    // Never compare a location-only OpenCode hash directly: it could have
    // belonged to any other finding on the same line. Use the rebuilt key.
    const trackedByRabbit = () => {
      for (const number of rabbitPRs) {
        if (legacyFindingKeys(reviewer, number, finding).some(old => existing.has(old))) return true;
      }
      return false;
    };
    if (existing.has(key) || seen.has(key) || trackedByRabbit()) {
      seen.add(key);
      results.skipped.push({ title, key });
      continue;
    }
    seen.add(key);
    const created = await request({
      method: "POST",
      path: `/repos/${repo}/issues`,
      body: { title, body }
    });
    results.created.push({ number: created?.number, url: created?.html_url, title, key });
    existing.add(key);
  }
  return results;
}

async function runOpenCode({ request, repo, prNumber, verifyRunId, allowUnpublished = false, serverUrl = "https://github.com" }) {
  if (allowUnpublished && !verifyRunId) throw new Error("Missing review run ID");
  const comments = await listAll(request, `/repos/${repo}/issues/${prNumber}/comments`);
  const reviews = comments.filter(
    comment =>
      comment?.user?.login === REVIEWERS.opencode.bot &&
      /^OpenCode review [a-f0-9]{7,40}\b/.test(String(comment.body || "").trim())
  );
  if (!reviews.length) {
    console.log("No OpenCode review comment found; no issues opened.");
    return { created: [], skipped: [] };
  }
  // A branch can change its run name. Require the bot's own run footer
  // before using a title-derived PR number to sweep earlier reviews.
  if (verifyRunId) {
    const path = "/" + repo + "/actions/runs/" + verifyRunId;
    const linked = reviews.some(({ body }) => [path, serverUrl + path].some(url =>
      body.trimEnd().endsWith("[github run](" + url + ")")));
    if (!linked) {
      // An interrupted run may not have posted. Do not sweep unrelated reviews on its behalf.
      if (allowUnpublished) {
        console.log("No linked comment from the interrupted OpenCode run; no issues opened.");
        return { created: [], skipped: [] };
      }
      throw new Error("No matching OpenCode run link on the selected PR");
    }
  }
  const prUrl = pullRequestUrl(serverUrl, repo, prNumber);
  // Sweep every OpenCode review comment on the PR, not only the triggering one,
  // so a cancelled or partially published earlier run is reconciled on the next one.
  const results = { created: [], skipped: [] };
  for (const review of reviews) {
    const findings = parseOpenCodeFindings(review.body)
      .filter(finding => finding.priority === "Idea" || (/^P[012]$/.test(finding.priority) && finding.location));
    const result = await createReviewIssues({
      reviewer: "opencode",
      findings,
      prNumber,
      prUrl,
      commitSha: (review.body.match(/OpenCode review ([a-f0-9]{7,40})/) || [])[1] || "",
      repo,
      request
    });
    results.created.push(...result.created);
    results.skipped.push(...result.skipped);
  }
  return results;
}

async function runCodeRabbit({ request, repo, prNumber, serverUrl = "https://github.com" }) {
  const reviews = await listAll(request, `/repos/${repo}/pulls/${prNumber}/reviews`);
  const matching = reviews.filter(review => review?.user?.login === REVIEWERS.coderabbit.bot);
  if (!matching.length) {
    console.log("No CodeRabbit review found; no issues opened.");
    return { created: [], skipped: [] };
  }
  const prUrl = pullRequestUrl(serverUrl, repo, prNumber);
  // Sweep every CodeRabbit review on the PR so a run replaced by a newer
  // submission still publishes findings from the earlier review.
  const results = { created: [], skipped: [] };
  for (const review of matching) {
    const comments = await listAll(request, `/repos/${repo}/pulls/${prNumber}/reviews/${review.id}/comments`);
    const findings = collectCodeRabbitFindings({
      reviewBody: review.body,
      comments,
      prNumber,
      commitSha: review.commit_id || "",
      reviewUrl: review.html_url || ""
    });
    const result = await createReviewIssues({
      reviewer: "coderabbit",
      findings,
      prNumber,
      prUrl,
      commitSha: review.commit_id || "",
      repo,
      request
    });
    results.created.push(...result.created);
    results.skipped.push(...result.skipped);
  }
  return results;
}

async function main(argv = process.argv.slice(2)) {
  const mode = argv[0];
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  const prNumber = Number(process.env.PR_NUMBER || process.env.REVIEW_RUN_NAME?.match(/^OpenCode PR review #([0-9]+)$/)?.[1]);
  const apiUrl = process.env.GITHUB_API_URL || "https://api.github.com";
  const serverUrl = process.env.GITHUB_SERVER_URL || "https://github.com";
  if (!token || !repo || !Number.isSafeInteger(prNumber) || prNumber < 1) throw new Error("GITHUB_TOKEN, GITHUB_REPOSITORY and PR_NUMBER are required");
  const request = args => githubRequest({ apiUrl, token, ...args });
  let result;
  if (mode === "opencode") {
    const runConclusion = process.env.REVIEW_RUN_CONCLUSION;
    const allowUnpublished = Boolean(runConclusion && runConclusion !== "success");
    const verifyRunId = allowUnpublished || !process.env.PR_NUMBER ? process.env.REVIEW_RUN_ID : undefined;
    if (!process.env.PR_NUMBER && !verifyRunId) throw new Error("Missing review run ID");
    result = await runOpenCode({ request, repo, prNumber, serverUrl, verifyRunId, allowUnpublished });
  } else if (mode === "coderabbit") {
    result = await runCodeRabbit({ request, repo, prNumber, serverUrl });
  } else {
    throw new Error("Usage: node scripts/open-review-issues.js <opencode|coderabbit>");
  }
  console.log(JSON.stringify(result));
}

if (require.main === module) {
  main().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = {
  parseOpenCodeFindings,
  parseCodeRabbitComment,
  parseCodeRabbitReviewBody,
  collectCodeRabbitFindings,
  findingKey,
  buildIssue,
  createReviewIssues,
  runOpenCode,
  runCodeRabbit,
  listAll
};
