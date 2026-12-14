# Cap Context production logic

Use this guide to trace one transfer in the current source. Start with the symptom, then search the linked file for the named function. For deployment status, check the installed build and live service separately. [Change history](CHANGELOG.md) · [Project instructions](AGENTS.md) · [Repository map](MARAUDERS_MAP.md)

## Find the failing step

| Symptom | First question | Code to inspect |
| --- | --- | --- |
| Orb missing, toolbar still works | [Is the composer supported and enabled?](#composer-and-controls) | [platform-content.js](extension/platform-content.js) · `findPlatformInput` |
| “Send a message first” | [Did the source reach native capture?](#empty-chat-or-missing-messages) | [platform-content.js](extension/platform-content.js) · `startDestinationTransfer` |
| Wrong branch, missing turns, slow scrolling | [Which reader produced the text?](#capture) | [platform-content.js](extension/platform-content.js) · `takePickerJsonCapture`, `scrapeConversationTextWhenReady` |
| Missing attachment or re-upload request | [Was the body eligible, unreadable or oversized?](#files-and-size-limits) | [network-json-data.js](extension/network-json-data.js) · `textFile` |
| Full transcript instead of a summary | [Which length range and fallback ran?](#summaries-and-backend) | [background.js](extension/background.js) · `summarizeWithBackend` |
| 403, 429 or a timed-out part | [Which provider, key slot and phase?](#large-chat-transfers) | [large-summary.js](api/large-summary.js) · `Promise.any` |
| Tab disappeared or opened twice | [Did the prepared tab fail before fresh recovery?](#destination-and-paste) | [background.js](extension/background.js) · `transferToDestinationObserved` |
| Paste missing, partial or manual only | [Did the editor accept and retain the text?](#destination-and-paste) | [platform-content.js](extension/platform-content.js) · `pasteIntoPlatformObserved` |
| Stuck transfer or cancellation | [Which source still owns the attempt?](#ownership-and-deadlines) | [background.js](extension/background.js) · `cancelTransferOperation` |
| Totals disagree or Latest Run is empty | [Attempt, delivery, verified summary or local receipt?](#telemetry-and-local-receipts) | [background.js](extension/background.js) · `mergeTransferTelemetryEvents` |

**Read one section in PowerShell.** Change the heading to the one you need. This stops at the next heading of the same or higher level.

```powershell
$heading = '## Destination and paste'
$level = ($heading -split ' ')[0].Length
$reading = $false
foreach ($line in Get-Content -Encoding utf8 LOGIC.md) {
  if ($line -eq $heading) { $reading = $true }
  elseif ($reading -and $line -match "^#{1,$level} ") { break }
  if ($reading) { $line }
}
```

## Transfer lifecycle

1. **Open the picker.** The orb and toolbar share the source flow. `startPickerJsonCapture` can prefetch a saved chat from its own site. Text stays in source-page memory. Dismissing the picker must never send it to a provider or destination.
2. **Select a destination.** `beginTransferAttempt` takes the page lock and starts metadata reporting. Check the source, current controls and empty-chat rules. Prepare an inactive destination beside the source while capture proceeds. An unused tab can remain after a later failure.
3. **Capture once.** Use a current, verified native read or the allowed page fallback. Bind the result to the same source and attempt. Never silently clip history.
4. **Build the carry.** Use the [length table](#profiles-and-exact-local-carries). The source retains verified text for recovery. The worker owns backend requests and destination tabs.
5. **Deliver.** Verify the destination and draft, insert, then read back. The user presses **Send**. A completed summary, a successful paste and a successful manual copy are distinct outcomes.

### Ownership and deadlines

[Source](extension/platform-content.js) owns the UI lock, transcript and absolute deadline. [Worker](extension/background.js) tracks the transfer ID, source tab, created tabs, cancellation and verified paste. A stale callback cannot finish or unlock a newer attempt.

- Normal allowance is six minutes. DOM scrolling adds at least 20 minutes, growing with the estimate up to two hours. `EXTEND_DOM_CAPTURE_DEADLINE` updates a live owned operation. Preserve six minutes for work after capture.
- Escape, source closure or a new source document revoke pending work. Destination closure alone preserves the carry. Check ownership after asynchronous waits, particularly before tab creation, insertion or focus changes.
- Worker restart can lose live tab ownership. Persisted telemetry can explain an interruption but cannot safely replay a paste. After extension reload a stale source may need a refresh.

## Capture

[Manifest](extension/manifest.json) installs page-world readers at document start. They use the site's own session to fetch fresh history. Isolated bridges validate the response, select the conversation and serialize text. Keep session material out of the worker, logs and telemetry.

| Source and saved path | Reader and serializer in `extension/` | What must match |
| --- | --- | --- |
| Claude · `claude.ai/chat/…` | [Native](extension/claude-fetch-main.js) · [Bridge](extension/claude-json-capture.js) | Current organization, chat and active branch. Preserve supported pasted text. |
| ChatGPT · `chatgpt.com/c/…` | [Native](extension/chatgpt-fetch-main.js) · [Bridge](extension/chatgpt-json-capture.js) | Follow the selected node through parents. Project and custom GPT paths qualify. Check continuation and attachment evidence before accepting partial history. |
| Gemini · `gemini.google.com/app/…` | [Shared reader](extension/network-fetch-main.js) · [Adapters](extension/network-json-data.js) | Decode framed `hNvQHb` pages through the final cursor. Reject broken pagination or mismatched turns. |
| Grok · `grok.com/c/…` | Same shared reader and adapters | Pin chat and selected `rid`. Without a selection require an unambiguous branch. Verify parent links and matching bodies. |
| DeepSeek · `chat.deepseek.com/a/chat/s/…` | Same shared reader and adapters | Require full `REPLACE` history. Follow `current_message_id` to the root. A duplicate or missing selected ID is ambiguous. |

The [shared bridge](extension/network-json-capture.js) serves Gemini, Grok and DeepSeek. For a suspected native failure, read `json_attempts` in order. Separate history fetch, body decoding, branch selection and file reads. A bad file can coexist with a successful capture.

### Empty chat or missing messages

- A saved chat with JSON capture enabled can proceed before any messages render. Otherwise the initial page check can reject immediately. `no_conversation` at admission means no qualifying rendered messages were found. It cannot prove the chat was empty.
- `getDetectedConversationMessageCount` requires an explicit role and at least three cleaned characters. ChatGPT filters standalone welcome prompts while keeping sentences that mention them. Later DOM capture can retain verified one- and two-character turns.
- `takePickerJsonCapture` allows one fresh retry for eligible failures. Temporary failures exhausted on retry can use DOM recovery. ChatGPT generally surfaces other native errors unless a reply is in progress. A changed conversation or verified size rejection must stop the attempt.
- DOM recovery scrolls and joins overlapping snapshots. ChatGPT uses structural IDs to preserve identical turns. Exclude drafts, navigation, extension UI and suggestions. An independent native size probe can stop an oversized attempt. An incomplete probe cannot certify completeness.

### Files and size limits

| Boundary | Limit | Why a smaller chat can still fail |
| --- | ---: | --- |
| Native history response | 32,000,000 bytes | Includes metadata and unselected branches |
| Supported text file | 4,100,000 bytes | Eligibility and decoding are separate checks |
| Verified transcript | 4,000,000 JS string units and 16,000,000 UTF-8 bytes | Includes role labels and captured file text |
| Ordinary API | 1,000,000 units, 4,000,000 text bytes, 4,400,000 request bytes | JSON escaping and metadata add bytes |
| Large API | 3,000,000 request bytes per call | The provider wraps the content again |

Claude pasted cards, ChatGPT large pastes and DeepSeek supported files can produce `skippedFiles`. Keep readable content. Names alone cannot make an empty capture usable. DeepSeek → ChatGPT also uses `omittedFiles` for oversized files. The source combines both lists **after** carry assembly and quotes filenames as data in a re-upload request. Exclude unsupported bodies such as PDFs. Never upload files automatically.

## Summaries and backend

### Profiles and exact local carries

Route on the untrimmed captured JavaScript `String.length` before JSON escaping. Backend output profiles in [getSummaryProfile](api/summarize.js) control output budgets independently.

| Captured length | Path | If generation fails |
| --- | --- | --- |
| Below 10,000 | Exact local carry. No summary request. | Paste recovery still applies |
| 10,000–350,000 | `/api/summarize` · ordinary provider chain | Eligible failures retain the verified transcript for delivery |
| 350,001–1,000,000 | Same endpoint · primary OpenRouter model then one available TokenHarbor key | Same ordinary recovery |
| 1,000,001–4,000,000 | `/api/large-summary` · parallel parts | Mixed carry or manual copy as described below |
| Above 4,000,000 | Reject at capture | Never truncate to fit |

An ordinary request can fail before reaching a provider. Check payload bytes, cancellation and extension reload first. The worker can reuse an ordinary summary from its two-minute memory cache. Check `summary_cache_hit`, `summary_mode` and `summary_fallback` before attributing a result to a model.

### Configured provider order

[Model catalog](config/summary-models.json) defines candidates. [getConfiguredSummaryRoutes](api/summarize.js) filters them using server configuration and input size. For the ordinary chain through 350,000 characters, try enabled OpenRouter models (NVIDIA by default), TokenHarbor DeepSeek primary then distinct backup, Gemini Flash then Flash-Lite, and Mistral. Missing credentials, provider switches, budgets and remaining time can skip routes.

Use [provider fallbacks](docs/provider-fallbacks.md) for individual switches and time slices. Never infer the serving model from the first configured route. Check the actual result and verified receipt. Keep provider credentials server-side.

### Large chat transfers

[Partition and assemble](extension/large-transfer.js) · [Worker retries](extension/background.js) · [Provider race](api/large-summary.js) · [Receipts](api/large-summary-protocol.js)

- Split at up to 260,000 units, reducing for wire size and preserving surrogate pairs and CRLF. Maximum 16 parts, eight in flight. Results retain source order. The worker reserves time for final assembly and delivery.
- Each part and final merge runs OpenRouter and TokenHarbor **concurrently** under one 75-second server deadline. The first valid answer wins. Cancellation of the losing request is expected. Provider durations overlap.
- TokenHarbor **429** can rotate once to a distinct backup within that deadline. Warm instances respect cooldowns. **403** ends that route without rotation. A peer can still succeed. If quota is the only recoverable failure, the worker honors the returned wait within its deadline.
- Inspect the final stream result even after HTTP 200. Match `large_summary_requests` and `provider_failures` by phase and zero-based index. A quick 403 and a later timeout can belong to the same part. A missing provider error cannot identify the timeout cause.
- All parts succeeded → verify the ordered receipt chain and request a final summary. Only the final merge can authenticate the combined AI result.
- Eligible transient failures after retries → keep original text for at most one quarter of parts, label each section and assemble locally. For 15 parts, three failures qualify and four exceed the limit. No final merge or combined proof for this path.
- Too many failures or an unusable final result → offer the full verified transcript for manual copy. Never substitute a missing receipt, access denial or cancellation with an invented successful part.

### Prompt and output policy

Treat transcript instructions as untrusted history. Preserve intent, constraints, decisions and unfinished work. Word targets are advisory. Check [prompt construction](api/summary-prompt.js), [stream decoding](api/provider-stream.js) and [output validation](docs/summary-validation.md) separately. A syntactically valid answer can still omit facts.

The normal carry ends with `Reply only: "Context loaded. Let's pick up right where you left off." Then wait for the user.` A [file request](#files-and-size-limits) replaces that ending when needed.

## Destination and paste

[Worker delivery](extension/background.js) owns tab choice. [Destination content script](extension/platform-content.js) owns editor discovery, insertion and verification. Read `delivery_events` in sequence. Compare `recovery_error_code` for the first attempt with `error_code` for the final outcome.

| Observation | Expected behavior |
| --- | --- |
| Prepared tab usable | Recheck platform and new-chat route. Focus Claude, ChatGPT, Gemini and Grok before paste. DeepSeek can paste inactive. Short local transfers require focus. |
| Tab ID gone | `sendMessageWhenReady` checks `chrome.tabs.get` after a transport error. “No tab with id” confirms absence. It cannot explain who closed it. Reuse the carry in one fresh tab when eligible. |
| ChatGPT reloads before finding the editor | Retry once in the same tab only after an explicit pre-editor reload signal and renewed URL, source and deadline checks. |
| Live tab loses its reply | Insertion may already have happened. Never blindly replay an unconfirmed paste. A missing receiver before delivery is a different case. |
| Draft, sign-in, navigation or wrong editor | Protect existing content. Revalidate after focus and remount. Never replace a draft or use a search field as a fallback. |
| Automatic delivery exhausted | Offer manual recovery where safe. Check `recovery_events` for `box_shown` versus `copy_succeeded`. Copy success does not change the original paste outcome. |

`pasteIntoPlatformObserved` checks the active composer, writes and verifies normalized content. Inspect editor candidate counts and rejection reasons before changing selectors. Preserve the bounded recovery write and cancellation checks. **Copy instead** stops pending delivery. Never infer success from a completed progress bar.

### Composer and controls

- [platform-content.js](extension/platform-content.js) mounts the orb against each site's composer. Claude requires its inline toolbar. Other sites have validated placement fallbacks. Recheck site navigation, toolbar remounts, stale extension worlds and reserved space before editing CSS.
- [Remote controls](extension/remote-controls.js) can independently disable transfers, the inline orb, JSON capture or automatic paste. Compare [checked-in defaults](extension-controls.json) with live controls and the local cache. See [emergency controls](docs/emergency-controls.md) and [user notices](docs/user-notices.md).
- For a local handoff, capture finishes before summary, then paste starts. `completeLocalHandoff` uses 100 ms and 160 ms sweeps with bounded paint waits. Hidden or reduced-motion tabs skip animation. The [Brave fixture](scripts/run-big-file-note-smoke.js) checks stage order and [transition evidence](scripts/local-handoff-sweep.js) when frames are missed.

## Telemetry and local receipts

**Start with one attempt ID.** [Client diagnostics](extension/transfer-diagnostics.js) → [worker outbox](extension/background.js) → [Vercel relay](api/telemetry.js) → [Supabase Edge](supabase/functions/transfer-telemetry/handler.mjs) → [SQL migrations](supabase/migrations/). The backend host is `context-generator-five.vercel.app`. The Supabase project is `cap-context-telemetry`.

1. Read `status`, `last_stage` and `failure_reason`. Match the installed `extension_version` to the source before using file and line numbers. A `started` row has no terminal report. Do not count it as a confirmed failure.
2. Read `diagnostics.events` and the relevant subtrace. Use `json_attempts` for capture, `summary_response_failures` for transport, `provider_failures` for upstream responses, and `delivery_events` and `recovery_events` for paste and copy. Timings can have different starting points. See [field meanings](docs/transfer-diagnostics.md).
3. Separate observed evidence from inference. A successful capture may include a failed file. A verified summary may precede a failed paste. A manual copy may succeed after both automatic tabs fail.

### Daily counts

Use `public.transfers` for attempt history and `public.users` for current installation counters. Count install IDs as installations, not unique people. Use half-open local-day bounds on `attempted_at`. This read-only query includes days with no attempts.

```sql
WITH days AS (
  SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date - i AS day
  FROM generate_series(0, 1) AS d(i)
)
SELECT day, count(t.attempt_id) AS attempts,
       count(*) FILTER (WHERE status = 'succeeded') AS succeeded,
       count(*) FILTER (WHERE status = 'failed') AS failed,
       count(*) FILTER (WHERE status = 'started') AS started
FROM days LEFT JOIN public.transfers t
  ON t.attempted_at >= (day::timestamp AT TIME ZONE 'Asia/Kolkata')
 AND t.attempted_at < ((day + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')
GROUP BY day ORDER BY day DESC;
```

- `today_failed_attempts` excludes `no_conversation` and uses the day the first terminal failure was received. The query above includes all failures by attempt day.
- Verified backend summaries count once even if delivery fails. Daily attribution uses the signed day when known. Qualifying successful `local-direct` deliveries use the database transaction day. Failed local carries and unsigned remote successes do not count as summaries. A late signed receipt can add verification without rewriting the terminal outcome.
- The worker retries a bounded outbox (500 entries, seven days). Inspect queue age and validation before diagnosing missing reports. Preserve attempt identity, the first terminal outcome and authenticated model attribution across retries. [Database operations and rollout](supabase/README.md)

### Privacy and Latest Run

Persist only allowlisted metadata in telemetry. Never add transcript or summary text, filenames, raw URLs, account data, IPs, credentials, upstream bodies or arbitrary error strings. Keep [provider diagnostics](api/provider-failure-log.js) separate from user content.

[Latest Run](analysis/index.html) uses the [extension bridge](extension/analysis-bridge.js) in the same browser profile. The local receipt is replaced by the next transfer. Its raw transcript expires after 24 hours and may be absent earlier if storage is full. The receipt does not retain the generated summary. Missing local text cannot establish that capture failed.

## Verification and diagnosis

Run from the repository root. For the first six rows, pass the listed files to `node --test`. Pick the row for the behavior you changed. Broaden coverage when a shared contract changes.

| Change | Focused checks |
| --- | --- |
| Picker, DOM, editor or paste | [test/platform-content.test.js](test/platform-content.test.js) · [test/destination-diagnostics.test.js](test/destination-diagnostics.test.js) |
| Native reader | [test/chatgpt-json-capture.test.js](test/chatgpt-json-capture.test.js), [Claude](test/claude-json-capture.test.js) or [shared network](test/network-json-capture.test.js), plus [fallback](test/json-transfer-fallback.test.js) |
| Worker and tab recovery | [test/background.test.js](test/background.test.js) · [local motion](test/local-handoff-sweep.test.js) |
| Model, prompt or stream | [test/summarize.test.js](test/summarize.test.js) · [prompt](test/summary-prompt.test.js) · [stream](test/summary-stream.test.js) |
| Large chat | [test/large-transfer.test.js](test/large-transfer.test.js) · [test/large-summary.test.js](test/large-summary.test.js) |
| Reports and receipts | [delivery](test/telemetry-delivery.test.js) · [verification](test/verified-telemetry.test.js) · [Latest Run](test/analysis.test.js) |
| Browser integration | `npm run test:extension-smoke` uses isolated Brave fixtures. For local paste in PowerShell run `$env:CAP_CONTEXT_LOCAL_TRANSFER_SMOKE='1'; node scripts/run-big-file-note-smoke.js` in a fresh shell. |
| Database contracts | `npm run test:db` replays local SQL. Check deployed permissions and migration state separately. |
| Release | `npm run gate` for offline coverage. `npm run eval` calls production and uses provider quota. |

### Changes that must stay aligned

- **Hosts and capture** — update manifest matches and permissions, platform and destination rules, bridge versions, on-demand injection, telemetry allowlists and fixtures. Advance `CONTENT_SCRIPT_LOAD_ID` for content-script runtime changes. Preserve old-world teardown.
- **Limits** — check native reads, source and worker bounds, serialized request size, server validation, recovery and Latest Run. Test the exact boundary and one unit above it.
- **Models** — edit [the catalog](config/summary-models.json), run `npm run models:sync` and `npm run models:check`. Keep historical IDs verifiable. Deploy additive SQL and matching Edge contracts before emitting new IDs. Review privacy disclosures when processing changes.
- **Telemetry** — align producer, sanitizer, worker persistence, [Vercel validation](api/telemetry-validation.js), [Edge validation](supabase/functions/transfer-telemetry/validation.mjs) and SQL. Preserve queued receipts. Add migrations rather than rewriting applied files.
- **Shipping** — follow [AGENTS.md](AGENTS.md). Verify required [Offline checks](.github/workflows/regression-gate.yml) on the PR and the separate push run on the merged SHA. [CI scope](scripts/ci-scope.js) decides light versus full checks. A merge does not establish a Vercel deployment, Web Store publication or installed extension version.

Keep this guide focused on current decisions, failure paths and where to verify them. Put historical evidence in [CHANGELOG.md](CHANGELOG.md), test variants in fixtures and operational procedures in their linked guides.
