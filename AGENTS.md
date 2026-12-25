# Project instructions

## Start here

- Always work from `C:\Users\vinit\Desktop\context-generator`. Do not use older OneDrive copies or `C:\Users\vinit\Desktop\coding projects\context-generator` unless the user explicitly asks.
- At the beginning of every new chat, read `AGENTS.md`.
- For startup context, read only the newest three dated sections at the top of `CHANGELOG.md`, covering the last few days of recorded changes. Read older entries only when relevant to the task; do not read the full changelog by default. Git retains the full history; do not create a changelog archive.
- Read `LOGIC.md` only when the task touches the architecture, behavior or verification it documents. Read the relevant sections and applicable invariants, rather than the whole file at startup. Create missing `LOGIC.md` or `CHANGELOG.md` only when needed for the task.
- Use [MARAUDERS_MAP.md](MARAUDERS_MAP.md) as an optional navigation guide when finding files, code ownership or connections between components. Reading it is not required for every task.
- Use all open GitHub issues as the task list, including automated review findings. When the owner asks "What's next?", read every page with `gh api --paginate 'repos/{owner}/{repo}/issues?state=open&per_page=100' --jq '.[] | select(.pull_request == null) | [.number,.title] | @tsv'`. Separate unverified bot reports from confirmed work. If the query succeeds with no issues, say so. Reading issues does not authorize starting work on them.
- Keep work lean: inspect the relevant files, use focused checks and avoid unrelated changes. Preserve other work already present in the checkout.
- Save tokens without compromising quality. Read only relevant sections, reuse findings, and show concise test summaries or failure excerpts. Prefer completion notifications over repeated status checks. Expand the investigation when evidence is unclear. Never skip necessary tests, review, or verification to save tokens.
- Do not use subagents without the owner's explicit permission.
- Unless the owner explicitly specifies another base, always create new branches from up-to-date `master`, never from the current feature branch.
- Ask the owner before making a major design decision, such as adding/removing database tables or columns, changing the architecture, or replacing an existing approach. Explain the proposed change simply and wait for approval. Routine work within an already approved decision can proceed.

## Skills

- Use relevant available skills without asking for permission, including GStack skills, when they help investigate, implement or review the work. Choose skills for the task rather than running unrelated workflows.
- For bug fixes, normally use GStack's `investigate` skill to trace the root cause before editing. When the owner explicitly asks for a fast, short or minimal change, keep the workflow lean. Skill instructions never override the owner's limits on scope, checks, Computer Use, commits or pushes.

## Communication

- When the owner explicitly asks for a simple answer, keep it short, use everyday words and make it clear on the first read. Include only the details needed to answer the question. For a bug, plainly explain what went wrong and how it was fixed. Use technical terms only when helpful, with a brief plain-language explanation. Match this level: "We counted the welcome text as a message, so pasting stopped. We fixed it by ignoring the welcome screen." Apply this extra-simple style only when requested; otherwise use the detail the task needs.

## Documentation

- `LOGIC.md` is the source of truth for current production architecture and behavior. Update it after meaningful behavior changes and remove descriptions of dead, replaced or disabled behavior.
- Update `CHANGELOG.md` only when a change has lasting historical value: a meaningful new capability, an important bug fix, a security/privacy or compatibility change, or a significant decision future work needs to understand. A task, commit or file edit does not automatically need an entry.
- Skip routine UI/cosmetic changes, wording tweaks, version-only bumps, refactoring, test cleanup, documentation edits and command transcripts. A UI fix that resolves a significant functional or accessibility bug follows the important-bug rule below.
- For significant or hard-to-diagnose bug fixes, write at least five to six substantive lines, with more when useful. Explain the symptom and impact, root cause, key investigation findings, what fixed it, how it was verified, and any remaining uncertainty or limitation. Preserve a failed/replaced approach only when its reason could prevent repeating the mistake. Use short paragraphs or supporting bullets; visual line wrapping does not count, and do not pad entries with filler.
- Other worthwhile changes can use a short entry proportional to their importance. Combine related follow-up fixes into the existing entry instead of logging every iteration. Keep detailed command output and routine implementation history in Git or a linked investigation document.
- Add comments or notes when they explain non-obvious logic, fragile behavior, important tradeoffs or information useful in a later session. Do not comment everything.

## Tests and checks

- For model swaps within existing providers, edit `config/summary-models.json` and run `npm run models:sync`; do not hand-edit generated model catalogs. Keep historical entries. New IDs generate a SQL migration and require matching backend/Edge/client rollout; see `docs/provider-fallbacks.md`.

- When fixing a confirmed bug or adding meaningful new behavior, add a regression test.
- Think before adding tests. Use your judgment to add strategic tests that protect what matters for the change. Keep them fast and useful; the goal is quality coverage, not a particular test count.
- After investigating or fixing a confirmed real-user failure, remind the owner that we can add the complete failing scenario to regular CI to catch a repeat before release. Briefly describe what to cover, such as many attachments, large histories, slow downloads or retries, and say whether existing CI already covers it. Honor the owner's limits on writing or running tests.
- After a change, run focused tests or checks for the affected behavior. Do not run the full suite automatically after every change.
- Run the full suite only when the change is large, affects several components, or focused checks are not enough to verify it. Run slow, database and browser checks when the affected behavior needs them.
- For documentation-only changes, a diff/format check is usually enough. Required CI and branch-protection checks still apply.

## Browser testing

- Use Computer Use proactively when seeing or interacting with the real app would help investigate, implement or verify a task. Use it early; do not wait for the owner to ask again. Follow any explicit instruction limiting browser or Computer Use.
- For UI issues, inspect the real page, reproduce the problem and confirm its cause before changing code. Verify the fix through the actual user flow and use what you observe to improve the regression fixtures. The Gemini welcome-screen bug is a reminder: a fixture can pass while missing the real page element that causes the failure.
- Use Brave unless another browser is specifically required. Open a new window for testing; do not take over the owner's main window. Automated fixtures should use their isolated profiles.
- Load the Brave unpacked extension from `C:\Users\vinit\Desktop\context-generator\extension`.
- If Brave is blocked, use Zen or Chrome. Zen has the owner's signed-in sessions.
- Use `LOGIC.md` for the relevant test commands and verification boundaries. Run the smallest appropriate checks; browser checks are useful when behavior depends on the real browser.

## Vercel cleanup

- For Vercel deletion requests, always use the Vercel CLI. Delete explicit deployment IDs or URLs in bulk, using parallel independent batches when possible to finish quickly.
- Check the team, project and exact keep/delete lists first. Preserve the requested production/preview counts and the current live deployment unless its deletion is explicitly requested. Verify the remaining counts and live alias after cleanup.

## ZIP files

- Ask the owner before creating any ZIP archive.

## Pull requests and automatic merge

- Every change, including docs and urgent patches, goes through a pull request. Start a short-lived topic branch from up-to-date master. Stage only intended files, run focused checks, commit and push the topic branch without asking. Never push directly to master or use a temporary verification branch to bypass a PR.
- This repository pushes to `https://github.com/spidey889/context-generator.git`.
- Keep the normal PR description, verification and issue links. End every PR description, including ones created with the CLI, with an `## In plain English` section for the owner. Explain the change in one or two short everyday sentences. Under **Example**, give one realistic situation in two or three short sentences. Set the scene, show what happened before, and explain what happens now. Use numbers when they help. Keep this section last.
- Review the diff before opening a ready PR into master. For routine changes, pipe the full PR description to `node scripts/open-routine-pr.js "PR title"` after pushing. This opens the PR, enables squash auto-merge immediately and verifies the result. "Open the PR and stop" or "don't wait for CI" still includes enabling auto-merge unless the owner explicitly requests otherwise. Never wait for OpenCode or CodeRabbit on routine PRs.
- For authentication, payments, privacy or data loss risks, use `gh pr create` separately. Wait for CodeRabbit to finish reviewing the final commit, read the findings and address confirmed issues before enabling auto-merge. Disable pending auto-merge before pushing further changes to these PRs.
- For an existing eligible task PR, including recovery after a failed helper run, use `gh pr merge <number> --auto --squash --match-head-commit <full-head-sha>`. Verify the intended head is merged or has squash auto-merge enabled before reporting success. No separate permission or bot approval is required. Never use admin bypass. Review available findings and verify late findings against master. Use a follow-up PR for confirmed fixes. Keep the branch current and verify required Offline checks.
- Verify the merge and check the push workflow for the actual merge SHA on master through completion. Investigate any failure and use a follow-up PR for fixes. Sync local master by fast-forward and clean up the merged task branch when safe. Report the PR, merge and post-merge result separately.
- A Git push, a ready backend deployment and a Chrome Web Store release are separate states. Verify the relevant deployed artifact before claiming a production release.
