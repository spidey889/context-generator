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

function clip(value, maxLength) {
  const text = String(value || "");
  return text.length > maxLength ? text.slice(0, maxLength) : text;
}

// OpenCode findings are bullets such as:
// - **P2 — Title** (`file:line`): detail
// Every priority including P3 optional suggestions becomes a tracked issue.
function parseOpenCodeFindings(body) {
  const lines = String(body || "").split(/\r?\n/);
  const findings = [];
  let current = null;

  const flush = () => {
    if (!current) return;
    const level = Number(current.level);
    const title = cleanTitle(current.title);
    const rest = normalizeText(current.rest.replace(/^[:\-—–]\s*/, ""));
    const locationMatch =
      current.title.match(/`?([^\s`()]+:\d+(?:-\d+)?)`?/) ||
      rest.match(/`([^`\s]+:\d+(?:-\d+)?)`/) ||
      rest.match(/\b((?:[\w.-]+\/)+[\w.-]+:\d+(?:-\d+)?)\b/);
    findings.push({
      priority: `P${level}`,
      title,
      location: locationMatch ? locationMatch[1] : "",
      detail: current.raw.join("\n").trim()
    });
    current = null;
  };

  for (const line of lines) {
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

function findingKey(reviewer, prNumber, finding) {
  const sourceId = normalizeText(finding.sourceId).toLowerCase();
  let identity;
  if (sourceId) {
    // CodeRabbit's per-finding id stays stable when lines move or wording changes.
    identity = [reviewer, prNumber, `source:${sourceId}`].join("|");
  } else {
    // Drop the line number so nearby edits shifting a finding do not duplicate it.
    const path = normalizeText(finding.location).toLowerCase().replace(/:\d+(?:-\d+)?$/, "");
    const title = normalizeText(finding.title).toLowerCase();
    // Some findings use the location itself as the title (e.g. "**P2 — `a.js:39`**");
    // for those, the detail is the only thing separating distinct findings on the same line.
    const titleIsLocation = !title.includes(" ") && /:\d+(?:-\d+)?$/.test(title);
    const basis = titleIsLocation ? normalizeText(finding.detail).toLowerCase() : title;
    identity = [reviewer, prNumber, path, basis].join("|");
  }
  return crypto.createHash("sha256").update(identity).digest("hex").slice(0, 24);
}

function issueMarker(reviewer, key) {
  return `<!-- review-issue:v1 ${reviewer} ${key} -->`;
}

function reviewerName(reviewer) {
  return (REVIEWERS[reviewer] || {}).name || reviewer;
}

function buildIssue({ reviewer, finding, prNumber, prUrl, commitSha }) {
  const name = reviewerName(reviewer);
  const key = findingKey(reviewer, prNumber, finding);
  const title = `${finding.priority ? `${finding.priority}: ` : ""}${cleanTitle(finding.title)} (by ${name})`;
  const metadata = [];
  if (finding.priority) metadata.push(`**Priority:** ${finding.priority}`);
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
  for (let page = 1; page <= 5; page++) {
    const separator = path.includes("?") ? "&" : "?";
    const batch = await request({ path: `${path}${separator}per_page=100&page=${page}` });
    if (!Array.isArray(batch) || batch.length === 0) break;
    items.push(...batch);
    if (batch.length < 100) break;
  }
  return items;
}

// Reuse of the marker avoids duplicate issues for the same finding on repeated
// reviews or workflow reruns of the same PR.
async function createReviewIssues({ reviewer, findings, prNumber, prUrl, commitSha, repo, request }) {
  const results = { created: [], skipped: [] };
  if (!findings.length) return results;
  const existing = new Set();
  const issues = await listAll(request, `/repos/${repo}/issues?state=all&sort=created&direction=desc`);
  for (const issue of issues) {
    const match = String(issue.body || "").match(/<!-- review-issue:v1 \S+ ([a-f0-9]+) -->/);
    if (match) existing.add(match[1]);
  }
  const seen = new Set();
  for (const finding of findings) {
    const { title, body, marker, key } = buildIssue({ reviewer, finding, prNumber, prUrl, commitSha });
    if (existing.has(key) || seen.has(key)) {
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

async function runOpenCode({ request, repo, prNumber, runId }) {
  const comments = await listAll(request, `/repos/${repo}/issues/${prNumber}/comments`);
  const review = [...comments]
    .reverse()
    .find(
      comment =>
        comment?.user?.login === REVIEWERS.opencode.bot &&
        String(comment.body || "").includes(`/actions/runs/${runId}`)
    );
  if (!review) {
    console.log(`No OpenCode review comment found for run ${runId}; no issues opened.`);
    return { created: [], skipped: [] };
  }
  const findings = parseOpenCodeFindings(review.body);
  return createReviewIssues({
    reviewer: "opencode",
    findings,
    prNumber,
    prUrl: `https://github.com/${repo}/pull/${prNumber}`,
    commitSha: (review.body.match(/OpenCode review ([a-f0-9]{7,40})/) || [])[1] || "",
    repo,
    request
  });
}

async function runCodeRabbit({ request, repo, prNumber, reviewId, commitSha }) {
  const review = await request({ path: `/repos/${repo}/pulls/${prNumber}/reviews/${reviewId}` });
  if (review?.user?.login !== REVIEWERS.coderabbit.bot) {
    console.log(`Review ${reviewId} is not from CodeRabbit; no issues opened.`);
    return { created: [], skipped: [] };
  }
  const comments = await listAll(request, `/repos/${repo}/pulls/${prNumber}/reviews/${reviewId}/comments`);
  const findings = collectCodeRabbitFindings({
    reviewBody: review.body,
    comments,
    prNumber,
    commitSha,
    reviewUrl: review.html_url
  });
  return createReviewIssues({
    reviewer: "coderabbit",
    findings,
    prNumber,
    prUrl: `https://github.com/${repo}/pull/${prNumber}`,
    commitSha: review.commit_id || commitSha,
    repo,
    request
  });
}

async function main(argv = process.argv.slice(2)) {
  const mode = argv[0];
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  const prNumber = Number(process.env.PR_NUMBER);
  const apiUrl = process.env.GITHUB_API_URL || "https://api.github.com";
  if (!token || !repo || !prNumber) throw new Error("GITHUB_TOKEN, GITHUB_REPOSITORY and PR_NUMBER are required");
  const request = args => githubRequest({ apiUrl, token, ...args });
  let result;
  if (mode === "opencode") {
    const runId = process.env.RUN_ID;
    if (!runId) throw new Error("RUN_ID is required for opencode mode");
    result = await runOpenCode({ request, repo, prNumber, runId });
  } else if (mode === "coderabbit") {
    const reviewId = process.env.REVIEW_ID;
    if (!reviewId) throw new Error("REVIEW_ID is required for coderabbit mode");
    result = await runCodeRabbit({ request, repo, prNumber, reviewId, commitSha: process.env.COMMIT_SHA || "" });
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
  runCodeRabbit
};
