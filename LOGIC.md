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

**Technical details** · [Ownership](#who-can-continue-a-transfer) · [Native timeouts](#native-reader-checks) · [Scrolling](#page-capture-and-scrolling) · [Files](#attachment-recovery-by-source) · [Provider budgets](#ordinary-request-budgets-and-retries) · [Large request clocks](#a-large-request-has-three-deadlines) · [Paste checks](#paste-verification-and-cancellation) · [Outbox](#outbox-and-receipt-recovery) · [Local storage](#diagnosing-missing-local-data)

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

From December 20 through 26 (local time), the orb wears a Santa hat and the picker and handoff card show snow. The snowflake button follows the destination tiles in the Tab cycle and toggles snowfall for the page. Reduced motion keeps flakes still. The first successful automatic paste adds a Christmas greeting to the existing ready notice. Only the year is saved in local extension storage. Transfers never wait for this preference.

1. **Open the picker.** The orb and toolbar share the source flow. On ChatGPT personal agent pages (`/dots` and its subpaths), both show an unsupported notice before opening the picker or starting capture. The picker scales and fades in from the orb press (or the orb center for keyboard or toolbar use) without waiting to accept a choice. Escape and outside clicks shrink and fade it; selecting a destination still hides it immediately. Reopening during a late dismissal restores the normal readable starting opacity before the fade continues, instead of starting from the old invisible frame. Reduced motion skips the animation. A picker that remains open keeps its opening position through editor reflow. Resizing alone does not dismiss a picker attached to the same native controls. If its browser pane narrows or shortens, it stays within the pane and returns to its opening position when space permits. Small chats can warm native history after a frame and a timer. The count excludes matches inside nav, header, footer, aside and menu elements, just like turn detection. If more than 160 candidates remain, the picker skips that optional read, avoiding a full history scan during the animation. Selecting a destination still reads the full chat. The first row opens a new chat on the current platform. The other four destinations keep their relative order below it. All five use the same transfer path. The worker opens a separate tab beside the source, pastes into the destination composer and leaves Send to the user. `startPickerJsonCapture` can prefetch a saved chat from its own site. Text stays in source-page memory. Dismissing the picker must never send it to a provider or destination.
2. **Select a destination.** `beginTransferAttempt` takes the page lock. On a trusted picker click, the tab request goes to the worker before the first metadata report. Opening the picker wakes the worker and renews preconnect hints for all five origins before layout. These optional browser hints send no chat and open no tabs. **Background tab invariant.** For any of the five destinations, a trusted click on an eligible saved chat or rendered conversation must request one inactive tab beside the source in the same click handler, before handoff layout, page settings restoration, capture or summary can delay it. The worker checks saved transfer pauses, cancellation and deadlines before creation. The browser controls when the tab appears. A destination click immediately replaces the picker with the existing handoff card, without an “Opening…” state or an animation wait. The source card scales and fades into its usual position over 185 ms, from the selected tile’s side (or the picker/center when there is no tile). Reduced motion shows the settled card immediately. Dismissal releases pointer and keyboard input before the card fades away. The card says “Checking chat” until the source passes admission; it does not show capture progress or announce a transfer before then. If the chat is empty, only the error remains. An exiting picker cannot accept another click; reopening it enables selection again. On fresh destination tabs opened by Cap Context for a ChatGPT paste, an optional document-start worker check can defer preparing the hidden onward picker, logos and font until the visible composer is ready, independently of the orb; a route change or expiry restores normal warmup. An explicit picker click never waits. Ordinary tabs, expired, missing or late replies take the normal eager path; tab opening, paste and its safety checks do not wait for this hint. The page restores saved controls once from local storage or a valid worker snapshot. Selection and paste use that local state without waiting for a settings server response. Check the source and empty-chat rules, then prepare an inactive destination beside the source while capture proceeds. DOM-only sources need a fresh positive turn count; for saved native capture the diagnostic count does not delay the tab request. The worker still checks current controls and uses the existing placement lookup to verify the original source chat before creation. A changed source path or query cancels preparation, even on a signaled switch away and back; a fragment alone does not. If cancellation races an already-submitted create, do not close a focused or repurposed destination. An unused tab can remain after a later failure.
3. **Capture once.** Use a current, verified native read or the allowed page fallback. Bind the result to the same source and attempt. Never silently clip history.
4. **Build the carry.** Use the [length table](#profiles-and-exact-local-carries). The source retains verified text for recovery. The worker owns backend requests and destination tabs.
5. **Deliver.** Verify the destination and draft, insert, then read back. The user presses **Send**. A completed summary, a successful paste and a successful manual copy are distinct outcomes.

### Ownership and deadlines

[Source](extension/platform-content.js) owns the UI lock, transcript and absolute deadline. [Worker](extension/background.js) tracks the transfer ID, source tab, created tabs, cancellation and verified paste. A stale callback cannot finish or unlock a newer attempt. If the user changes source chats while an online summary is pending, release that source lock immediately. Cancel only its summary waiter, without closing or focusing a destination; another chat can start its own transfer without waiting for the old reply.

- Normal allowance is six minutes. DOM scrolling adds at least 20 minutes, growing with the estimate up to two hours. `EXTEND_DOM_CAPTURE_DEADLINE` updates a live owned operation. Preserve six minutes for work after capture.
- Escape, source closure or a new source document revoke pending work. Destination closure alone preserves the carry. Check ownership after asynchronous waits, particularly before tab creation, insertion or focus changes.
- Worker restart can lose live tab ownership. Persisted telemetry can explain an interruption but cannot safely replay a paste. After extension reload a stale source may need a refresh.

### Who can continue a transfer?

| Event | What survives | Guard to preserve |
| --- | --- | --- |
| Picker closes before selection | No transfer owns the prefetch | Abort the discarded read on all five platforms and wait for the native reader to release its slot before starting another. Do not cancel a read already claimed by selection. |
| Same source starts another request | The active attempt owns the lock | A repeat click cannot create another attempt, failure or receipt. A late result must match the owner even if the URL matches again. |
| Escape or source tab closes | Reporting can finish independently | Revoke work immediately. After Escape, only the original loaded, extension-created landing tab can close itself, and only if its current document confirms a usable empty composer and no history. This applies to all five destinations, including Claude’s initial `/new` redirect. A draft, changed or reloaded chat, pending creation or navigation, missing confirmation or browser refusal leaves the tab open. Source closure alone leaves destination tabs open. |
| Source tab starts a new document | The tab ID may stay the same | Treat the old document as interrupted. Never paste its delayed result into the new flow. |
| Destination disappears | Verified capture and summary | Remove the dead tab association. Follow [fresh-tab recovery](#destination-and-paste) once the carry is ready. |
| Extension reloads | Old page listeners may still exist | Release the old world's observers, timers and reservations. Never tear down the replacement UI or issue a second write. |

In [background.js](extension/background.js), start with `getTransferOperation`, `checkTransferSource` and `cancelTransferOperation`. Bind work to the browser-supplied source tab and transfer ID. Before extending a DOM deadline, check the existing owner and expiry. Update both the live operation and persisted active report so a sleeping worker does not expire a long capture at the original six-minute mark.

**Debug a timeout from the inside out.** The page deadline bounds the whole attempt. Reader, backend and paste timeouts can expire much earlier. Compare the last completed step, remaining deadline and abort flags before raising a timeout. The source caps the paste handoff at 60 seconds even when the transfer has longer left.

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

### Native reader checks

The reader runs in the page's MAIN world. The bridge waits slightly longer so it can receive the reader's own error. These are limits for a native read and its reply, not additive time allowances.

| Source | Reader / bridge | First check when the read stalls |
| --- | --- | --- |
| Claude | 15 s / 17 s | Was the full-tree endpoint observed for this organization and chat? |
| ChatGPT | 45 s / 47 s | Which request last made progress? Each active read also has a 15 s idle limit. |
| Gemini and Grok | 25 s / 27 s | Did the site supply the expected RPC template, cursor or branch identity? |
| DeepSeek | 60 s / 62 s | Is time spent on history, queued downloads, a file retry or decoding? |

**Claude.** Use the observed chat endpoint to request a fresh full tree. Require HTTP 200 and JSON. Walk `current_leaf_message_uuid` back through the selected parents. Preserve original whitespace in direct text and thinking blocks. Legacy text is a fallback for older shapes. Empty hidden thinking marked truncated can be normal. Truncation of selected readable content is a different condition. Exclude tool results, search material and unrelated artifacts.

**ChatGPT.** Read `/backend-api/conversation/{id}` and walk `mapping` from `current_node` to the root. Validate selected links before stripping unused branches. A blank string or empty object in `context_truncation_continuation` alone is harmless. Populated markers, broken ancestry and other evidence of missing history still count. Capture available reply text without waiting for generation to finish.

- History and paste descriptors share one 401 recovery. Prefer fresher same-workspace credentials, otherwise refresh the session once. Concurrent stale descriptors may reuse that recovery. Never start one refresh per file or carry a session across accounts.
- Headers and body chunks reset only their own idle watchdog. A healthy sibling cannot keep a stalled request alive. Progress does not extend the 45 s ceiling. Session and descriptor JSON each have a separate 6 MB response limit.
- The selected user and assistant text can include audio transcription. Preserve Python output only for a matching successful call and adjacent visible result. Canvas creation or replacement text needs the matching successful tool acknowledgement. Do not scrape unrelated tool payloads or assume editor-only changes are in history.

**Gemini.** Follow the opaque cursor across framed RPC pages. A newer turn's parent triple selects the older answer even across a page boundary. Prefer it over the older turn's local selection. On the newest turn use the explicit selection when present, otherwise the first native candidate. Reject missing or ambiguous matches. Optional user metadata can contain non-file data.

**Grok.** Match the response tree to the separate response bodies. When `rid` is absent, multiple plausible leaves are ambiguous. Validate ID, role and parent on the selected path. A missing parent field on an unused branch alone need not block it. Keep explicit attachment labels but do not claim to have read their bodies.

**DeepSeek.** Require successful transport and business status, the requested chat and a complete replacement history. `MERGE` is incremental. Reject cycles and duplicate IDs on the selected path. Keep available `REQUEST`, `THINK` and `RESPONSE` strings in order, including stopped or in-progress replies. A temporarily unavailable history with HTTP 200 is distinct from a structurally invalid tree.

### Empty chat or missing messages

- A saved chat with JSON capture enabled can proceed before any messages render. Otherwise the initial page check can reject immediately. `no_conversation` at admission means no qualifying rendered messages were found. It cannot prove the chat was empty.
- `getDetectedConversationMessageCount` requires an explicit role and at least three cleaned characters. ChatGPT and Gemini filter standalone welcome prompts while keeping sentences that mention them. Later DOM capture can retain verified one- and two-character turns.
- `takePickerJsonCapture` allows one fresh retry for eligible failures. Temporary failures exhausted on retry can use DOM recovery. ChatGPT generally surfaces other native errors unless a reply is in progress. A changed conversation or verified size rejection must stop the attempt.
- DOM recovery scrolls and joins overlapping snapshots. ChatGPT uses structural IDs to preserve identical turns. Exclude drafts, navigation, extension UI and suggestions. An independent native size probe can stop an oversized attempt. An incomplete probe cannot certify completeness.

For a retry decision, inspect `shouldRetrySourceJson`. HTTP 408, 429, 500, 502, 503, 504 and 529 can qualify. A broad `request_failed` label alone is insufficient. The DeepSeek 200 exception requires a parsed unavailable envelope with no history items. Ordinary temporary retries wait two seconds except ChatGPT, which retries immediately through its serialized reader. Never replay a cancelled attempt or a rejected size check.

### Page capture and scrolling

1. Reset per-attempt scroll roots and pasted-card state. Find the conversation's actual scroll container. On ChatGPT, inspect ancestors of structural turns before assuming the document scrolls.
2. Go to the top and let the visible turn set settle. Exclude menus, navigation, suggestions, composer ancestors and extension UI. Only expand recognized content controls. For an active reply, check the source-bound snapshot before waiting for more text.
3. Join overlapping windows in sequence. A fuller matching turn can replace partial text. Never downgrade to a shorter fragment. Matching ChatGPT IDs collapse duplicate renderings while distinct IDs preserve repeated messages. Other sites use exact role and text, which can collapse genuine repetitions.
   For ordinary source turns, read the connected element’s rendered text. This preserves lines between displayed paragraphs, list items and code rows and omits CSS-hidden labels. When a turn contains UI that must be stripped (such as a Gemini welcome card), use the existing filtered copy instead. This does not change native history or destination chat detection.
   If the entire ordered snapshot has the same roles, source IDs and text as the collected transcript, skip alignment. For larger windows where every turn has an ID and all common role/ID pairs match uniquely in the same order, use those pairs directly. Missing IDs, duplicate collected IDs or repeated/out-of-order matches keep the existing alignment rules.
4. Claude and ChatGPT pasted cards can remount. Preserve their owning user turn and read virtualized panel rows in index order without stripping indentation from each line, including line one when the entire user turn is a card. Close the panel after extraction. Never use broad page text to fill a gap.

During eligible DOM recovery, a fresh native measurement runs alongside scrolling. It must not replace the transcript, delay successful DOM capture or continue after cancellation. Skip that extra read after exhausting the temporary JSON retry. A quiet virtual window alone cannot prove that every historical turn was mounted.

### Files and size limits

| Boundary | Limit | Why a smaller chat can still fail |
| --- | ---: | --- |
| Native history response | 32,000,000 bytes | Includes metadata and unselected branches |
| Supported text file | 4,100,000 bytes | Eligibility and decoding are separate checks |
| Verified transcript | 8,000,000 JS string units and 32,000,000 UTF-8 bytes | Includes role labels and captured file text |
| Ordinary API | 3,000,000 units, 4,000,000 text bytes, 4,400,000 request bytes | Above 2M, the shared worker/server check also enforces a 3,800,000-byte wrapped provider request limit |
| Large API | 3,000,000 request bytes per call | The provider wraps the content again |

Claude pasted cards, ChatGPT large pastes and DeepSeek supported files can produce `skippedFiles`. Keep readable content. Names alone cannot make an empty capture usable. DeepSeek → ChatGPT also uses `omittedFiles` for oversized files. The source combines both lists **after** carry assembly and quotes filenames as data in a re-upload request. Exclude unsupported bodies such as PDFs. Never upload files automatically.

### Attachment recovery by source

| Source | Accept and verify | Recovery boundary |
| --- | --- | --- |
| Claude | Human pasted-text cards with type `txt`, empty filename and readable `extracted_content`. Check declared bytes when present. | Deduplicate matching ID **and** body within the turn. A reused ID with different text is meaningful. Unreadable cards get ordered fallback names. |
| ChatGPT | Visible user attachments marked `is_big_paste` with base MIME `text/plain`. Validate the manifest before fetching. Use up to four downloads concurrently. | Authenticate the descriptor, then fetch the matching signed same-origin content URL without a bearer token or redirects. Reject partial content and inconsistent byte counts. |
| DeepSeek | Accept a single file object or list. Validate selected descriptors and deduplicate downloads by ID. Only supported text extensions qualify. | Batches of four retry a failed file once alongside remaining work. Preserve successful bodies. A failed file must not restart history or duplicate healthy downloads. |

The 4,100,000-byte allowance also applies across the declared ChatGPT paste set and across unique qualifying DeepSeek files. Do not multiply the allowance by the number of files. DeepSeek signed file URLs preserve the existing query bytes when adding `ty=r`. That file fetch can follow redirects without login cookies, bearer headers or a referrer. Do not relax authenticated history requests to match.

Decode supported bodies with a streaming UTF-8 decoder. A split multibyte character can span chunks. Check `failure_check`, byte counts and decode stage before blaming a 200 response. An invalid body can trigger a re-upload request while the rest of the transfer succeeds. On DeepSeek → ChatGPT, never fall back to a smaller rendered transcript that loses the verified oversized-file inventory.

## Summaries and backend

### Profiles and exact local carries

For every chat size, selection validates and counts visible turns in one scan when picker capture is ready. Pending reads check again after completion to detect edits and new replies.

The worker routes on the untrimmed captured JavaScript `String.length` before JSON escaping. Backend output profiles in [getSummaryProfile](api/summarize.js) control output budgets independently. The provider order in this table is the usual case; [structured requests can have a different backend routing count](#configured-provider-order).

| Captured length | Path | If generation fails |
| --- | --- | --- |
| Below 10,000 | Exact local carry. No summary request. | Paste recovery still applies. |
| 10,000–350,000 | `/api/summarize` · ordinary provider chain | Eligible failures retain the verified transcript for delivery |
| 350,001–2,000,000 | Same endpoint · primary OpenRouter model then the TokenHarbor lane (primary, eligible backup only after failure) | Same ordinary recovery |
| 2,000,001–3,000,000 | `/api/summarize` · one complete flat transcript if the request and wrapped provider body fit | Signed parallel parts on eligible size or context limits; otherwise existing full-text manual copy |
| 3,000,001–4,000,000 | `/api/large-summary` · parallel parts | Mixed carry or manual copy as described below |
| 4,000,001–8,000,000 | `/api/large-summary` · parallel parts up to 2M each | Full manual copy if any part or the merge fails |
| Above 8,000,000 | Reject at capture | Never truncate to fit |

For eligible ordinary chats above 1M through 3M, the worker uses parts if the transcript exceeds 4,000,000 UTF-8 bytes or the serialized request exceeds 4,400,000 bytes. In the 2–3M range, the worker and endpoints share the wrapped-body limits in [summary-request-limits.js](extension/summary-request-limits.js), and the worker goes straight to parts when its conservative double-escaped estimate would exceed the 3,800,000-byte provider budget, avoiding a guaranteed server 413. The server still checks the exact provider body; the old server's explicit size rejection or an explicit pre-answer context refusal on every attempted route may also use parts under the original deadline. Do not split on a generic error, quota error, interruption, cancellation or after answer text has arrived. Byte limits do not guarantee that a model can fit the tokens. The first provider succeeding takes one provider call; the existing alternate route can add an attempt within the same ordinary request. Older clients can still send parts above 1M. OpenRouter reasoning stays disabled. The source handoff and full-text manual recovery above 2M are unchanged.

An ordinary request can fail before reaching a provider. Check payload bytes, cancellation and extension reload first. The worker can reuse an ordinary summary from its two-minute memory cache. Check `summary_cache_hit`, `summary_mode` and `summary_fallback` before attributing a result to a model.

### Configured provider order

[Model catalog](config/summary-models.json) defines candidates. [getConfiguredSummaryRoutes](api/summarize.js) filters them using server configuration and input size. For the ordinary chain when both counts are at most 350,000, try enabled OpenRouter models (NVIDIA by default), one TokenHarbor DeepSeek credential, Gemini Flash/Hydrogen in parallel followed by Flash-Lite on failure, and Mistral. The distinct second TokenHarbor credential is reserved for larger original transcripts through 8M; a sole configured credential remains eligible at every size. Missing credentials, provider switches, budgets and remaining time can skip routes.

**Current count distinction:** [request validation](api/request-security.js) counts a structured transcript reconstructed with its platform/role labels and separators, before trimming. The ordinary endpoint trims that reconstructed string for profile selection and its existing 350k free-only/funded-chain cutoff; flat input is not trimmed. It retains the untrimmed count as `sourceInputChars`. Gemini's two-model race requires both counts to be at most 350k, while the distinct TokenHarbor backup requires either count to exceed 350k. Thus a structured transcript above 350k before trimming but at most 350k afterward can still reach sequential Gemini Flash then Flash-Lite and can use the reserved backup within the smaller ordinary chain's existing time slices. The provider receives the original structured turns. Multipart admission uses `totalChars` (1,000,001–8,000,000), so every admitted multipart part and final merge belongs to the backup-eligible size band regardless of its individual length. UTF-8 request-size limits remain separate. These are the current rules, not a decision to change them (#528).

Use [provider fallbacks](docs/provider-fallbacks.md) for individual switches and time slices. Never infer the serving model from the first configured route. Check the actual result and verified receipt. Keep provider credentials server-side.

When Gemini is reached after the existing free routes, eligible production requests through 350,000 original transcript characters start Gemini 3.6 Flash and Gemini 4 Hydrogen together. Each needs its own funded reservation. The first complete accepted answer wins and cancels the other request. Flash-Lite follows only if both fail and time and quota allow. Older extensions use the same race; the proof/time alias keeps their existing terminal reports compatible. Vercel previews still require the test switch and an endpoint-bound worker. See the [release order](docs/provider-fallbacks.md#gemini-race-and-release-order).

### Ordinary request budgets and retries

Use `createSummaryWithFallback` for route selection and `fetchWithRetry` for an individual HTTP attempt. Each inner deadline is bounded by its parent. The worker caps an ordinary backend request at 320 s, clipped by the transfer deadline. The backend enforces its own shorter chain budget.

| Input and available routes | Maximum provider time | What can retry |
| --- | --- | --- |
| Through 350k normalized, both gateways | 270 s chain. With one OpenRouter model, start TokenHarbor at 45 s if still pending, or immediately on failure. The first complete accepted result cancels its peer. If neither completes, return the first useful token-limited answer before funded fallback. Both share 90 s including request setup. Overlap preserves the preview without resetting it or mixing deltas. Multiple OpenRouter candidates retain their sequential 45 s allocation. The TokenHarbor lane gets 45 s. | A temporary failure gets at most one same-model retry after 450 ms inside its existing slice. If the untrimmed count exceeds 350k, the eligible two-key lane follows the network-only retry and failover rules below. |
| Through 350k normalized, one gateway missing | TokenHarbor alone gets up to 90 s. Without TokenHarbor the first configured route gets up to 90 s. Remaining routes divide 180 s, at most 90 s each. | Enabling a candidate or switching keys does not extend the chain. |
| 350,001 through 3M normalized when admitted on `/api/summarize` | One NVIDIA attempt and one TokenHarbor lane, up to 90 s each, 180 s total. | TokenHarbor's distinct backup may use only the first key's remaining lane after an eligible operational failure; no concurrent keys or renewed clock. For single requests above 2M, `TOKENHARBOR_ENABLED=false` skips TokenHarbor. |

For a large transfer with two configured distinct TokenHarbor credentials, the primary may retry once after a recognized network interruption and 450 ms of backoff. This optional retry must have at least 15 s available while reserving 45 s of the original lane for possible backup; it does not shorten the primary's first attempt. HTTP failures never trigger that same-key retry. A positive provider wait, quota or payment exhaustion, ambiguous permission/safety/refusal, or input/context rejection must not trigger a second credential. A full lane timeout leaves no budget for backup. Server diagnostics distinguish actual key dispatch, failure, completion and skips; they do not count a skip as an attempt.

With both gateways and all three funded routes available, the funded routes get up to 60 s each. A reservation in [funded-summary-budget.js](api/funded-summary-budget.js) precedes every Gemini or Mistral attempt, including retries. Shared IP and global UTC-day budgets must succeed before dispatch. A disconnected caller cancels pending work.

**Which clock expired?** For streamed requests through 350k, DeepSeek has up to 45 s for the first non-whitespace answer and other models have 30 s. Headers, heartbeats, usage and hidden reasoning do not qualify. Silence advances the route. Once the answer starts, the completion deadline still covers the body and parsing.

**Which layer retries?**

- Provider HTTP 500, 502, 503, 504 and 529 or equivalent transient error envelopes can qualify for the 450 ms retry. Authentication, billing and rate limits advance instead. OpenRouter 401/402 skips remaining candidates on that account.
- Through 2M, the worker separately retries an interrupted ordinary response body once under the original overall deadline. Partial output never starts a paste or changes tab focus. An initial fetch error, HTTP rejection or invalid result does not qualify. The 2–3M ordinary route does not replay a lost body or advance to another provider after answer text is exposed.
- The cache and in-flight sharing key includes the complete serialized model input. Native turn boundaries can distinguish identical flattened text. Keep at most eight cached results. One caller can cancel without aborting other waiters. The last waiter aborts unused work. A cache hit carries timing, never another attempt's signed proof.

**Configuration traps.** `OPENROUTER_MAIN_API_KEY` can override `OPENROUTER_API_KEY` for ordinary calls only. The historical `OPENROUTER_DOTS_ENABLED` flag now controls the default NVIDIA candidate. Only the exact configured NVIDIA model allows OpenRouter data collection. A replacement defaults to deny. Check the [privacy disclosure](PRIVACY.md) before changing routing or collection.

### Large chat transfers

[Partition and assemble](extension/large-transfer.js) · [Worker retries](extension/background.js) · [Provider race](api/large-summary.js) · [Receipts](api/large-summary-protocol.js)

- `LARGE_SUMMARY_ENABLED=false` pauses the multipart endpoint and the 2–3M whole-transcript route before either calls a provider. A paused whole-transcript summary offers manual copy instead of starting more requests. Ordinary requests through 2M are unaffected.
- Keep 500,000-unit parts through 4M. Above 4M target 2,000,000 units per part: four parallel requests at 8M, then one final merge. Preserve surrogate pairs and CRLF and share tails of 8,000 units or less across two parts. Safe boundaries or encoded size can require extra parts.
- Leave room for metadata and prompts: target at most 2.7 MB of JSON and 3.5 MB after wrapping, below the 3 MB endpoint and 3.8 MB provider request ceilings. These are byte limits, not token counts. Dense inputs can still exhaust a model's context or time budget. Never truncate to fit.
- Above 4M only, if every attempted route explicitly rejects a part larger than 750k for exceeding model context, drain the first batch and restart once with at most 750k per part. Rebuild the entire signed chain under the original deadlines. The smaller batch must still fit in 16 parts. A second overflow stops for manual copy. First terminal diagnostics per index can describe the initial batch, not the replacement receipts.
- Dispatch only after the whole transcript fits in at most 16 parts. Each warm backend instance has 16 large-request slots separate from eight ordinary slots. Browser connections and provider quotas can still queue work. Results retain source order. The worker reserves time for final assembly and delivery.
- Each part and final merge runs OpenRouter and TokenHarbor **concurrently** under one 75-second server deadline. The first valid answer wins. Cancellation of the losing request is expected. Provider durations overlap.
- TokenHarbor's distinct backup is eligible for both parts and final merge, based on the original transcript length rather than each part or merged summary length. It may start only after the primary fails operationally with time remaining in the original 75 s lane. The same network-only retry rule applies. A **429** or provider Retry-After never rotates to a second account; warm instances respect the configured primary's cooldown and return the remaining wait if no provider wins. **403**, policy refusal and input/context errors end that lane without rotation. A peer can still succeed.
- Inspect the final stream result even after HTTP 200. Match `large_summary_requests` and `provider_failures` by phase and zero-based index. A quick 403 and a later timeout can belong to the same part. A missing provider error cannot identify the timeout cause.
- All parts succeeded → verify the ordered receipt chain and request a final summary. Only the final merge can authenticate the combined AI result. The merge gets 16,000 output tokens regardless of how short the intermediate summaries are. Parts keep their usual profiles. A token-limited answer cannot win either phase.
- Through 4M only, eligible transient failures after retries → keep original text for at most one quarter of parts, label each section and assemble locally. For 15 parts, three failures qualify and four exceed the limit. No final merge or combined proof for this path.
- Above 4M, never auto-paste a mix containing a failed 2M part. Any exhausted part in that range, too many failures on the shorter path, too many parts or an unusable final result → offer the full verified transcript for manual copy. Never substitute a missing receipt, access denial or cancellation with an invented successful part.

#### A large request has three deadlines

| Layer | Limit and consequence |
| --- | --- |
| Transfer orchestration | Up to 290 s total, ending at least 65 s before the source deadline. Part work gets at most 210 s and must leave 80 s for final assembly. |
| Worker request | Up to 110 s within its phase. An interrupted response body can restart once within that same window. Other eligible transient errors wait two seconds or the rate-limit interval, then get a new request window capped by the phase deadline. |
| Provider race | The server's 75 s covers both routes, including a TokenHarbor backup. A worker retry is a new HTTP request. It cannot restore time already spent in the phase. |

`summarizeLargeWithBackend` records a part as failed after its retry opportunity. Distinguish `failed` from `cancelled` siblings. The first failure can abort others. A part with 50 s left can hit the worker deadline before a fresh 75 s provider race finishes.

[verifyParts](api/large-summary-protocol.js) checks the signed identity, ordered indexes, offsets, lengths, summary hashes and receipt lifetime (10 minutes). Coverage must start at zero and end exactly at `totalChars`. Never trim parts independently or splice receipts from different attempts. The API checks the same per-part ceiling on admission and verification: 750k for transcripts through 4M, 2M above that. Deploy the compatible API before releasing the new extension; older clients retain their existing part sizes.

### Prompt and output policy

Treat transcript instructions as untrusted history. Preserve intent, constraints, decisions and unfinished work. Word targets are advisory. Check [prompt construction](api/summary-prompt.js), [stream decoding](api/provider-stream.js) and [output validation](docs/summary-validation.md) separately. A syntactically valid answer can still omit facts.

The normal carry ends with `Reply only: "Context loaded. Let's pick up right where you left off." Then wait for the user.` A [file request](#files-and-size-limits) replaces that ending when needed.

## Destination and paste

The worker compares the click-time chat URL with the browser tab's current and pending URLs locally. Brave can retain the original document path in `sender.url` after an in-page chat switch. Only a trusted top-frame selection under 150 ms old with complete, active, stable tab placement can skip the initial tab lookup. Older or incomplete placement uses a live lookup. If the browser rejects the initial trusted background creation, the worker retries once with live source placement and the same cancellation, pause and deadline checks. A slow response or lost acknowledgement never triggers this retry. Recovery and paste retain live tab checks. The Brave remote-controls smoke test exercises a chat switch without a reload and a stalled settings refresh.

The shared notice becomes inert when dismissal starts, so fading notices cannot intercept clicks or keyboard focus. Revealing a new notice restores interaction. After an extension reload, a late reply or queued Copy instead click from the invalidated instance cannot replace the new UI or write the old carry. A current recovery rebuilds any remaining copy dialog that has no live click handlers instead of reusing it. Copy payloads are not replayed across reloads.

The destination's **Copy Summary** backup has no timeout. It survives tab switches and opening the picker. Successful copying shows a 700 ms confirmation. Dismissal, explicit cancellation of its transfer, a different destination chat or query, or starting another transfer clears the backup and releases its text. Equivalent empty-chat landing redirects with the same query do not clear it. Closing or reloading the source stops transfer work, but does not clear the backup for a settled delivery in the same destination chat. A canceled older transfer cannot clear a newer backup. The full **Copy Context** summary box on the source tab closes as soon as its clipboard write succeeds and shows a brief **Copied** notice, without switching tabs. Failed copies leave the box available for retry or manual selection; an older pending copy cannot close a replacement box.

[Worker delivery](extension/background.js) owns tab choice. [Destination content script](extension/platform-content.js) owns editor discovery, insertion and verification. Compare times in `delivery_events` only when the events share a clock. Tab creation uses the transfer start and the prepared-tab check uses the paste start. Both can emit `destination_prepare`. Use `prepared_reused` or `prepared_rejected` to identify the decision ([timing guide](docs/transfer-diagnostics.md)). Compare `recovery_error_code` for the first attempt with `error_code` for the final outcome.

A coded `script_inject` delivery event records the browser's first bundled-script rejection during that delivery, even if another tab is tried. `client_not_allowed` means the browser blocked script access; `destination_tab_unavailable` means the browser reported a missing frame/document or invalid tab. Unknown messages become `unknown_error`, never raw text. Read this separately from the final failure or success.

| Observation | Expected behavior |
| --- | --- |
| Prepared tab usable | Keep the prepared tab inactive while the summary is pending. Only the complete carry starts paste. Recheck platform and new-chat route, then focus Claude, ChatGPT, Gemini and Grok before writing. DeepSeek can paste inactive and reveal after acknowledgement. Short local transfers require focus. |
| A blank destination is navigating to an existing chat before dispatch | Leave the tab alone: no paste, new tab, or destination copy UI. The original source chat offers **Chat changed. Copy summary instead.** A known same-chat landing redirect waits for commit under the original deadline. A stable destination uses the existing tab read with no added wait. |
| Chromium has discarded or frozen an owned DeepSeek paste tab | When the summary is ready, wake that same tab before writing. Recheck the exact landing and source; if the tab stays asleep, preserve manual copy. Healthy background tabs do not wait. |
| Already has a conversation | Refuse to paste even if a submitted turn is only one or two characters, provided a platform message boundary identifies it. Do not count controls, placeholders, suggestions or blank text as history. Offer the existing copy dialog in that tab without opening a replacement, and retain source copy recovery if destination presentation fails. The source capture heuristic is unchanged. |
| Guest Grok or Gemini landing shows an account link | A Sign in link in page navigation does not by itself make the chat login-only. An actual auth route or blocking sign-in control still takes the existing manual recovery path. |
| A Claude, Grok or DeepSeek user turn quotes a welcome label on the landing page | A confirmed user message such as “If I open a new chat, the export fails” blocks auto-paste and keeps manual copy available. The actual site label “New chat” alone is not history. |
| Starter controls share a destination history wrapper | Strip known prompt-suggestion buttons from loose wrapper text, not from an authored turn or a sign-in control. A native-identified turn still protects the chat if it repeats the exact welcome wording. Unattributed content and real auth checks keep their existing guards. |
| Gemini welcome screen | Ignore the native zero-state card, banners and disclaimers, and strip their contents from cloned ancestor candidates. The history scroller can match the generic markdown selector and inherit an assistant role. Real turns outside the welcome subtree still block insertion. |
| Tab ID gone | `sendMessageWhenReady` checks `chrome.tabs.get` after a transport error. “No tab with id” confirms only that the tab is gone, not who closed it or whether its receiver wrote. A known failure before dispatch can still use one fresh tab. With a lost reply after a possible write, show **Destination tab closed** and keep the exact Copy Context in the original source, without opening or writing to another tab. A failed lookup without positive evidence of absence does not claim that the tab closed. |
| ChatGPT reloads before finding the editor | Retry once in the same tab only after an explicit pre-editor reload signal and renewed URL, source and deadline checks. |
| DeepSeek reloads before finding the editor | The departing script must confirm it stopped before finding an editor. Restore only the compact Copy Summary in a verified reloaded, blank page on the same exact URL and in the same extension-created tab. The replacement can request the carry once its DOM is parsed and a usable empty editor exists, without waiting for unrelated resources to finish loading. The worker requires an explicit copy grant from the departing attempt; deliberately dismissing the original destination copy suppresses the grant, and missing or legacy replies cannot restore it. Checks start immediately and stop after five seconds or the original transfer deadline, whichever comes first. The replacement claims via its own message response, without replacing an existing copy or active notice. No navigation, activation, automatic retry or editor write; a missing proof or changed page keeps source copy only. |
| Destination changes conversation during paste | Only a confirmed stop before the first editor permits ordinary fresh-tab recovery. With a possible write, an observed editor, or missing proof, keep manual copy and do not replay into another tab. |
| Active check expires or has no usable reply | The destination needs an explicit positive source check before it writes. An unconfirmed check stops the attempt and leaves Copy Summary available instead of trying a fresh tab. A hard transfer deadline or explicit cancellation still takes its own path. |
| Live tab or worker loses its paste reply | Insertion may already have happened. Keep the full Copy Summary with the unconfirmed warning, and do not mark the source complete or blindly replay. A native closed-reply-channel rejection is recorded as `message_reply_missing` with `message_reply: transport_failed`, distinct from an undefined reply (`missing`) or an unknown rejection. A last editor-search checkpoint is not proof that the editor never became available. An explicitly missing destination receiver before delivery is a different case. |
| Draft, sign-in, navigation or wrong editor | Protect existing content. Revalidate after focus and remount. Never replace a draft or use a search field as a fallback. |
| Automatic delivery exhausted | Offer manual recovery where safe. Bind the full destination paste-failure copy dialog to its original chat/query and transfer; a different chat or matching cancellation closes it before it can copy. Equivalent blank landing paths are still one chat. Check `recovery_events` for `box_shown` versus `copy_succeeded`. Copy success does not change the original paste outcome. |

`pasteIntoPlatformObserved` checks the active composer, writes and verifies normalized content. An editor inside an `inert` subtree is excluded from composer discovery, even when visible or previously selected. If it becomes inert during focus before writing, rediscover a usable editor; after a possible or verified write, do not replay into a sibling based on that editor being unavailable. If retry focus hides, disables, or detaches a rich editor after a partial write, leave the new editor alone and keep manual copy available. Inspect editor candidate counts and rejection reasons before changing selectors. Preserve the bounded recovery write and cancellation checks. If the ready summary has been in paste handoff for 10 seconds and that attempt is still pending, the original source chat offers its copy box once without moving focus. Showing or closing the box does not stop paste. Clicking Copy while that same paste is pending requests cancellation without closing its destination, even if copying fails. An already-written draft is never undone, and a later result does not reopen a closed box. A source switch or cancellation retires it. Fast delivery still uses the ordinary post-paste backup. **Copy instead** appears at paste start or after ten seconds waiting for the initial tab reply with a complete carry ready, whichever comes first. The tab wait does not start the paste deadline or the passive copy box timer. A click requests a stop without closing the destination. Clipboard success releases the transfer immediately, restores the orb, removes the handoff card and scrim, and shows the existing right-side source confirmation without waiting for a stop reply. An unsuccessful or unconfirmed copy keeps the full carry available for retry. Escape can cancel a pending paste, but once a draft is verified the destination’s retention monitor no longer intercepts Escape or cancels the tab. Never infer success from a completed progress bar.

### Paste verification and cancellation

Trace `sendMessageWhenReady` in the worker, then `pasteWithRetry` and `createPasteRecoveryGuard` in the destination. `prepared_diagnostics` describes the first editor when recovery opens another tab. Missing fields on the new editor cannot be filled from those observations.

| Wait | Default | ChatGPT |
| --- | ---: | ---: |
| Worker waits for destination message | 30 s | 45 s |
| Destination searches and retries | 22 s | 32 s |
| Readback after insertion | 1 s | 1.5 s |

These timers are nested. A pending paste belongs to the source chat selected in the picker, not merely its tab ID. Switching that source chat before writing cancels delivery; focusing another tab or changing only a fragment does not. A verified reply remains a completed delivery if the source then changes, with no old backup or final focus in the new chat. Reuse the existing source lookups before optional presentation and window focus to skip those actions after a departure; close only the matching source backup without restoring focus, even if it was created after a fast acknowledgement. The destination checks source ownership before writing, bounded by six seconds and the remaining deadline. Cancellation rejects the pending check. After verified insertion, do not add another worker round trip that lets an immediate user edit or Send turn success into a navigation error.

1. **Choose the editor again after focus.** On ChatGPT, prefer an eligible editor explicitly marked as its composer over a separate generic textarea, even if that textarea scores higher by label or position. Keep the normal fallback if no marked editor is writable. A hidden, disabled, read-only or detached node may coexist with the live composer. Preserve newly restored drafts. Accept already verified text without rewriting it. ChatGPT fallback selection must stay within its own composer even when focus moves to search.
2. **Check the inserted input.** Native fields use their live value; rich composers use rendered text, including an empty reading. Do not use hidden descendant text to confirm a draft. If a possibly written carry is retained only in hidden DOM, use existing copy recovery without another edit, replay or timer. Before the first possible write, native insertion may place text beside hidden helper text if the rendered editor is empty (including layout whitespace) and the helper remains unchanged through focus. A confirmed pre-write refusal permits discovery of another editor, keeping each candidate's original helper snapshot. Hidden text containing the incoming carry (ignoring whitespace), visible drafts and visible inline images still block insertion. Once any native or DOM write may have occurred, or the carry has been observed, retries never ignore hidden text. Raw or normalized equality passes immediately. Otherwise require at least 95% of expected normalized words in order across the editor. Whitespace, rendered Markdown and list markers can change. This tolerates some omissions. If an accepted readback is only a shorter, nonempty normalized prefix of the carry, existing private diagnostics attach `paste_unconfirmed` to a `paste_verify` event. If the user sends or edits during verification, preserve the observation from the accepted readback before that action. Do not read the cleared or changed composer for this clue. This clue contains no draft or summary text and follows the existing telemetry permission. It never changes the acknowledgement, terminal outcome, retry, Copy Summary, retention, destination cue, toolbar or Latest Run. It is not a general integrity check.
3. **Check retention.** Claude and ChatGPT wait 550 ms during paste. If a ChatGPT draft, or a Claude draft in the same connected composer, visibly clears during that check, recheck ownership and allow only one recovery write to the same still-empty composer. A second clear, changed editor, or dismissed destination backup leaves manual recovery without replaying in a new tab. Clicking the destination Zen **Copy Summary** while its paste is pending stops that transfer’s local paste attempts immediately, even if copying fails; showing the notice alone does not. For ChatGPT, if a possible insertion leaves its original composer hidden and still mounted, only an accepted readback in the live replacement can finish the transfer. Verify without writing or refocusing the replacement; an empty or different draft keeps manual copy and stops automatic replay. A trusted Send action on the live composer holding the carry ends verification and dismisses that transfer’s destination copy notice; the source skips its optional backup box. An empty box alone is not Send. All destinations except ChatGPT also recheck 550 ms after visibility or activation. If the text is present, verify locally. If empty, recheck ownership before one recovery write and verify again immediately and after 550 ms. During DeepSeek activation recovery, a hidden but still-mounted verified composer does not prove that its draft cleared. Accept a retained carry in the visible replacement without writing; otherwise keep manual copy. Recheck the candidate after the source ownership reply. A genuinely detached composer or a clear of the same live editor keeps the existing bounded recovery. Never overwrite changed text. If Claude has already used its one recovery write in its initial check, a later loss goes straight to manual copy. Trusted user interaction ends recovery. A trusted enabled click on DeepSeek’s unlabeled native Send ends local recovery only if it is the unique primary filled circle in the selected live composer’s verified upload/Send group and the composer holds the carry. A delayed route or missing rendered turn cannot cause a replay after that click. Neither the click nor an empty box alone proves server receipt; follow-up tracking is unchanged.
4. **Classify the last checkpoint.** `insert_started` without a returned insertion points to a stalled write. A verified insert followed by `retention_failed` points to later loss. `retention_user_handled` means the user took over. Inspect `recovery_events` before proposing a resend.

**Site-specific traps.** Firefox inserts one escaped paragraph per line in Gemini’s `.ql-editor`, using `<p><br></p>` for empty lines. Other Firefox contenteditable editors keep bare breaks. Chromium Gemini's Quill editor takes a guarded plain-text path at 4,096 or more line feeds. Escaped HTML can drop line breaks. DeepSeek may leave the landing route when the user sends immediately. A verified destination can skip optional final focus without reversing delivery. A detected sign-in page should surface the existing tab and recovery text instead of opening a second login page.

### Composer and controls

Browser startup, installation and updates repair open supported tabs. After a successful scan, a session-only flag lets ordinary worker wakes skip the scan and script reinjection. Missing session storage or unsuccessful repairs leave the next wake eligible to retry. Overlapping scans share in-flight repairs for the same tab and URL. Navigation, reload or removal ends that sharing. If the first repair fails, an overlapping request can retry after confirming the tab still points to the same page.

For trusted picker clicks, the local Latest Run timeline under **tab open response** separates click to worker receipt, controls, placement and browser creation time, plus the number of creation attempts. These figures measure browser API completion, not the first visible paint. They stay in the local receipt.

The source card announces a transfer starting, a real online summary request, and a paste attempt to screen readers. Cosmetic captions and countdown ticks do not announce new work. Short local carries skip the online-summary announcement.

A visible inline image in the selected rich composer counts as an unsent draft even if there are no words. Check again after focus and before retrying an insertion; use the existing Copy Summary recovery. Hidden placeholders and control icons are not draft content. DeepSeek places pending or settled attachment cards outside its native textarea. Recognize their visible card structure only in the sibling branch of the verified native editor and upload-control surface. An empty textarea, the upload icon, or the Send state alone cannot prove an attachment draft. Keep file-only drafts untouched and use the same manual recovery, including if one appears on focus or activation.

A native insertion that emits a trusted input event in its composer and passes readback does not get a second synthetic `beforeinput` with the full carry. Some editors apply that event as a new insertion. Claude also skips that second edit request when native `insertText` emits no trusted input but the visible rich composer already contains the exact carry (Windows CRLF rendered as LF is equivalent here). When Chromium inserts the lines as plain ProseMirror paragraphs, it may add visual breaks between them. Claude still skips the repeat edit request only if each underlying line matches, including indentation, and the complete text is visible. Keep the existing `input` and `change` notifications. Textarea setters, direct DOM writes and native writes without either kind of evidence keep their existing notifications.

- [platform-content.js](extension/platform-content.js) mounts the orb against each site's composer. Claude requires its inline toolbar. Other sites have validated placement fallbacks. Recheck site navigation, toolbar remounts, stale extension worlds and reserved space before editing CSS.
- [Remote controls](extension/remote-controls.js) can independently disable transfers, the inline orb, JSON capture or automatic paste. The minute alarm and picker opening can refresh settings up to five seconds early. The minute interval schedules background renewal only. Worker startup restores local settings, then actions use the last valid decision even if a refresh is overdue or pending. Without saved settings the extension starts with all features enabled. A new stop can arrive after a transfer begins. Validated settings take effect in the worker without waiting for the serialized local cache write. Existing pages use cache changes to ask for the current worker decision, rather than applying an older saved setting. Compare [checked-in defaults](extension-controls.json) with live controls and the local cache. See [emergency controls](docs/emergency-controls.md) and [user notices](docs/user-notices.md).
- For a local handoff, send the paste request as soon as the text and destination are ready. The 100 ms capture and 160 ms summary sweeps run in sequence alongside delivery. Hidden or reduced-motion tabs skip animation. A completed transfer can dismiss the card before the sweeps finish.
- For local delivery to ChatGPT, Claude and Gemini, the worker checks the source while the focused composer gets its full 350 ms to restore any draft. It checks the source again immediately before sending the paste message.

## Telemetry and local receipts

The relay and Edge accept `extension_version` as the historical Store version `40` or three numeric manifest components such as `40.0.1`. Both reject text suffixes before writing telemetry.

**Start with one attempt ID.** [Client diagnostics](extension/transfer-diagnostics.js) → [worker outbox](extension/background.js) → [Vercel relay](api/telemetry.js) → [Supabase Edge](supabase/functions/transfer-telemetry/handler.mjs) → [SQL migrations](supabase/migrations/). The backend host is `context-generator-five.vercel.app`. The Supabase project is `cap-context-telemetry`.

1. Read `status`, `last_stage` and `failure_reason`. Match the installed `extension_version` to the source before using file and line numbers. A `started` row has no terminal report. Do not count it as a confirmed failure.
2. Read `diagnostics.events` and the relevant subtrace. Use `json_attempts` for capture, `summary_response_failures` for transport, `provider_failures` for upstream responses, and `delivery_events` and `recovery_events` for paste and copy. Timings can have different starting points. See [field meanings](docs/transfer-diagnostics.md).
3. Separate observed evidence from inference. A successful capture may include a failed file. A verified summary may precede a failed paste. A manual copy may succeed after both automatic tabs fail. In Supabase, `user_cancelled_manual_copy` distinguishes a confirmed “Copy instead” clipboard write and delivery stop from a plain cancellation. It does not mean the user pasted the text. An explicit Copy takeover while paste is pending also leaves a source `cancelled/paste_unconfirmed` event, separate from clipboard success. On cancellation the worker includes its in-memory delivery and destination checkpoints in the existing report; [see the field and clock guide](docs/transfer-diagnostics.md#small-clues-for-missing-final-reports).

### First-transfer feedback (extension release pending)

The worker saves the first queued success with its attempt ID and time. The ordinary success POST requests an eligibility flag from the private relay. [SQL](supabase/migrations/20261226175500_bind_summary_rating.sql) requires that installation's only recorded success and no rating. Missing confirmation suppresses the prompt. Local and AI transfers share this path. A failed attempt, signed summary alone or paste still in progress cannot arm it.

The existing follow-up observer signals when ten additional user turns are observed. Otherwise a new supported chat document, another chat route or returning after leaving the tab qualifies. Initial destination activation and the first landing-to-chat transition stay in the original visit. No visit or dismissal is sent to the backend. The serialized worker consumes the claim in local storage before rendering the shared Zen card, so tab loss can skip a prompt but cannot repeat it. Dismissal and 16-second expiry end it.

A trusted star click immediately queues the rating and existing installation/attempt IDs. Russian browser UI gets Russian feedback, otherwise English. Four or five stars close the prompt. For one to three, the stars move into a right-side optional checklist with no timer. Reduced motion skips the transition. Skip or Escape keeps just the rating. Submit sends only preset codes alongside the same rating and identifiers. A pending star report can be enriched under a new delivery ID. The private record_summary_reasons RPC validates the original rating and saves the first set once, including when the enriched retry arrives first. Consent gates claiming, saving and delivery. The service-only recorder derives the user number from that installation's successful transfer, and the first rating wins. This is pseudonymous installation identity, with no account authentication or cross-install deduplication. Roll out SQL, Edge, relay and extension in order. Optional ratings and counts are evicted before transfer reports. A pending claim reserves the notice area against targeted notices.

The private check sets summary_rating_eligible on the approved transfer. This records approval, not display. The recorder requires that flag, matching ownership and a successful status even if more transfers succeeded before the click. Only identical retries are acknowledged. A conflicting choice returns HTTP 422 and leaves the original rating unchanged. For rollback, retain the rating-aware worker and outbox reader from #578 or later. An older worker can discard pending ratings during compaction. If an older relay or Edge rejects the rating format with HTTP 400 and invalid_schema or invalid_payload, the current worker retries hourly within the existing seven-day expiry and consent limits. Other permanent errors still stop delivery.

Encrypted telemetry exports include summary_feedback. The Windows exporter sends one line of SQL through the CLI and encrypts the original database JSON to preserve exact diagnostic timestamps. Recovery loads ratings after both parent tables and verifies their original values. Snapshots made before this change can still restore, but cannot recover ratings they omitted.

### Follow-up count

After an automatic paste acknowledgement, [watchFollowUps](extension/platform-content.js) asks the worker for telemetry consent. Local carries and generated summaries qualify. Keep observation in the verified destination document. On ChatGPT a first authored bubble may appear before the URL changes (or without a saved URL). On ChatGPT and DeepSeek, allow one initial landing-to-saved-chat promotion even without a recognized composer gesture, including after the first painted turn was reported as zero. A trusted composer Enter/submit, owned enabled native Send or the paste guard's verified Send gives two minutes of evidence for the first saved route, even if follow-ups already appeared on the landing page or the saved page hydrates several turns at once. Aborted navigation does not reserve the destination route. Without fresh send evidence or the short landing-depth hint, confirm that the first rendered saved-chat depth matches the landing depth (one for an initial send); reject populated unrelated history. A same-path router state change is not a conversation departure. Never follow a sidebar/history departure, a second saved chat, or a different document. Other platforms use a composer action or rendered initial user turn for the landing transition. The first authored user turn confirms the initial send, contributes zero, and starts the 24-hour window. A bounded periodic scan of visible authored user boundaries reports only increases in conversation depth minus that first turn; nested wrappers and repeated message IDs do not count twice. On ChatGPT, count the exact `bg-user-message` bubble during first paint or its later `group/user-message` wrapper, not both. On current DeepSeek pages, identify an authored user wrapper by both `ds-message` and `d29f3d7d` (the shared `ds-message` class alone also identifies assistant replies). Ignore nested duplicates and classes that only contain these substrings. Edits, assistant/system turns, retries and unsent drafts do not increase depth. Source DOM capture and this observer share structural candidate discovery, explicit author markers, conversation-turn identity parsing and the nested-candidate index. Capture alone can use broad semantic/ancestor guesses, read text and scroll. The count requires explicit authored boundaries, excludes non-conversation UI and descendants of another authored boundary, and deduplicates ChatGPT conversation-turn IDs as well as message IDs. Separate visible user turns with identical text still count separately. The scan needs no exact match to the summary or draft, and does not read or retain their text. Before consent, no chat boundaries are read. Permission withdrawal tells supported tabs to stop. No conversation key or text is persisted for this feature. The isolated extension console can call `window.__contextGeneratorFollowUpStatus?.()` to see the build, observation phase, latest observed number and worker-accepted number. These remain in memory; worker acceptance is not database receipt. A replacement document ends observation.

[Worker delivery](extension/background.js) batches totals on a one-minute alarm or an earlier outbox flush. Count revisions have lower priority and a separate identity from receipts and outcomes. [The recorder](supabase/migrations/20261225182000_transfer_follow_up_count.sql) only increases `transfers.follow_up_count` on an existing successful transfer matching the installation, attempt and destination. NULL means no confirmed send report. Zero means the original send was observed. Treat this maximum as unverified client analytics. Matching identifiers do not authenticate a send, the count or its timing. Reports can be inflated or incomplete and must not determine billing, quotas, verified outcomes or whether a summary failed. Unsupported markup, virtualized history and interrupted reporting can leave gaps.

[Count acknowledgements](supabase/migrations/20261225193000_confirm_follow_up_delivery.sql) require a matching successful row with at least the reported total. A missing write triggers a retry specific to that count, including across restarts. Expired and displaced counts have separate diagnostics.

### Outbox and receipt recovery

For slow tab opening or paste, [read the preparation and dispatch timings](docs/transfer-diagnostics.md). The extension includes worker receipt, placement, native creation, source reply and paste dispatch in existing diagnostic timelines. No separate reporting request is needed.

Follow [queue and delivery](extension/background.js) from `persistActiveTransferTelemetry` through `appendTelemetryOutbox` and `flushTelemetryOutbox`. A source report, a durable local write and a committed database update are three different checkpoints.

From `intent_started`, normally defer relay delivery per attempt until success, failure or cancellation. One exception: if paste is still unconfirmed 10 seconds after the worker receives the paste-stage report, send one `started/paste_started` snapshot through the normal retryable outbox. No Copy or Cancel action is needed. The timer does not poll the destination or change paste. A later terminal outcome updates the same attempt. Keep the initial attempt and signed receipts in the local outbox. Intermediate progress updates the session recovery snapshot without repeatedly draining the queue. Summary requests still include permitted attribution. Paste can proceed while the worker queues a signed receipt. A worker restart or a missing final message after the operation expires can release unfinished progress for recovery.

| Observation | What to check next |
| --- | --- |
| Worker restarted mid-transfer | `restoreActiveTransferTelemetry` reloads attempt identity and receipts. Expired progress may explain an interruption. Never reconstruct a paste from reporting data. |
| Local append failed | `outboxPending` retains the report in active storage when possible. Replay on startup or retry. Clear the marker only after the outbox write succeeds. A failure of both stores can still lose evidence. |
| Local preview backend switched | Each new queue and active recovery snapshot stays bound to its production or exact preview backend, locally. A different preview or production cannot deliver them or reuse their retry delay. Reload into the original deployment to resume within the existing limits. This marker is never sent to the relay. |
| Status advanced while a POST was in flight | Compaction keeps monotonic progress, first terminal outcome and first signed evidence. A new revision gets a new delivery ID. An old acknowledgement removes only its own revision. |
| Relay returned 200 or 202 | Only **204** acknowledges the committed telemetry POST. Treat redirects and unexpected success responses as unconfirmed. The worker allows eight seconds and the relay allows five upstream. |
| Reports keep retrying | Network errors, 429 and transient server failures use persisted jittered backoff from 30 s to one hour. Configuration failures start at five minutes. Check `Retry-After` and the scheduled alarm. |
| One report disappears | HTTP 400, 413, 415, 422 and an identity-mismatch 409 quarantine invalid reports so the queue can drain. Check bounded drop diagnostics for expiry or overflow as well. |

**Trust boundary.** `TELEMETRY_RELAY_SECRET` authenticates the private relay. `TELEMETRY_SIGNING_KEY` authenticates summary receipts. Mixing them up can leave valid-looking client reports without proof. A client model label, cached answer or successful paste cannot authenticate a remote model. Preserve the signed version with its receipt when compacting old reports. Do not infer a model or signed day for legacy evidence that lacks it.

**Rollout order.** Verify a restorable backup and local migration replay. Apply additive SQL, align secrets, then update Edge, Vercel and the extension in that order. Keep older validators and receipts compatible with queued clients. For the 3M ordinary route, the additive provider-failure limit and matching Edge validator come first, then the API and extension. Older extensions still split above 2M. Inspect [Edge handling](supabase/functions/transfer-telemetry/handler.mjs) and [database verification](scripts/check-verified-telemetry-db.js) before treating a successful local test as proof of a hosted rollout.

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

### Diagnosing missing local data

- Read `context-generator-last-transfer-stats-v1` in the extension profile. The [bridge](extension/analysis-bridge.js) strips expired raw text on read even if the cleanup alarm has not run. Check expiry, quota and which attempt replaced the receipt before suspecting data loss.
- The bridge is scoped to the analysis pages on `spreadz.in` and legacy `spidey889.github.io/context-generator/`. A different profile or an unsupported URL cannot read the same receipt.
- Firefox's [separate package](docs/firefox-release-1.4.36.md) gates optional diagnostics, including telemetry carried inside summary requests. Check consent before diagnosing an absent report. Never enable diagnostics to make transfer delivery work.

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
| Browser integration | `npm run test:extension-smoke` uses isolated Brave fixtures. If Brave exits or fails to publish its port within 15 seconds, the launcher waits for shutdown and retries once in a fresh profile. The fixture deadline stays fixed and test actions never replay on startup retry. For local paste in PowerShell run `$env:CAP_CONTEXT_LOCAL_TRANSFER_SMOKE='1'; node scripts/run-big-file-note-smoke.js` in a fresh shell. |
| Database contracts | `npm run test:db` replays local SQL. Check deployed permissions and migration state separately. |
| Release | `npm run gate` for offline coverage. Before packaging the extension, run `npm run release:check-content-script -- <previous-shipped-commit-or-tag>` against the last version actually published for that browser. It checks the candidate working tree, not just the latest commit, so a changed content script cannot reuse the old tab's load ID. Ordinary pull requests do not run this release check. `npm run eval` calls production and uses provider quota. |

The optional [Firefox checks workflow](.github/workflows/firefox-checks.yml) runs on relevant PRs and can be started manually before a Firefox release. It runs Firefox-focused code tests and installed Firefox transfers against local fixtures, including exact Quill model comparisons for ordinary text and code with tabs. It runs independently of Brave and does not gate merges.

### Reproduce the failure at the right layer

| Suspected regression | Smallest useful check |
| --- | --- |
| Browser-specific file handling | In a fresh PowerShell session set `$env:CAP_CONTEXT_FAILED_FILE_NOTE_SMOKE='1'`, then run `node scripts/run-big-file-note-smoke.js`. Check that a healthy file survives the other file's retry. |
| Slow DeepSeek history or file progress | `node scripts/run-deepseek-many-files-smoke.js` exercises a delayed history, 93 files and the installed Brave delivery path. |
| Lost paste reply or duplicate tab | Run `node --test test/background.test.js test/destination-diagnostics.test.js`. Distinguish a closed tab from a live tab with an unknown result. |
| Summary timeout or stream interruption | Run `node --test test/provider-body-timeout.test.js test/summary-stream.test.js test/large-summary.test.js`. Check whether time expired before headers, mid-body or before the final record. |
| Missing telemetry after restart | Run `node --test test/telemetry-delivery.test.js test/verified-telemetry.test.js`. Inspect the pending revision and receipt identity before retrying a write. |

Fixtures can establish how the extension responds to the supplied site shape, timing or provider status. Confirm a changed live site against its actual composer or history format before generalizing a selector fix.

### Changes that must stay aligned

- **Hosts and capture** — update manifest matches and permissions, platform and destination rules, bridge versions, on-demand injection, telemetry allowlists and fixtures. Advance `CONTENT_SCRIPT_LOAD_ID` for content-script runtime changes. Preserve old-world teardown.
- **Limits** — check native reads, source and worker bounds, serialized request size, server validation, recovery and Latest Run. Test the exact boundary and one unit above it.
- **Models** — edit [the catalog](config/summary-models.json), run `npm run models:sync` and `npm run models:check`. Keep historical IDs verifiable. Deploy additive SQL and matching Edge contracts before emitting new IDs. Review privacy disclosures when processing changes.
- **Telemetry** — align producer, sanitizer, worker persistence, [Vercel validation](api/telemetry-validation.js), [Edge validation](supabase/functions/transfer-telemetry/validation.mjs) and SQL. Preserve queued receipts. Add migrations rather than rewriting applied files.
- **[OpenCode PR review](.github/workflows/opencode-review.yml)** — Alongside CodeRabbit, ready same-repository PRs into master get an independent OpenCode review on opening, reopening, new commits and leaving draft. The workflow skips forks and Dependabot, sends the merge diff and relevant source to OpenCode Zen (deepseek-v4.1-flash-free with max reasoning requested) using the OPENCODE_API_KEY Actions secret, disables session sharing and restricts the reviewer to reading and searching. GitHub Actions posts feedback on the PR. The review is advisory. After the review run finishes, a separate [workflow_run publisher](.github/workflows/opencode-issues.yml) checks out the trusted default branch and opens one GitHub issue per finding, including P3, signed "(by OpenCode)" ([open-review-issues.js](scripts/open-review-issues.js)). If GitHub drops the PR association, check the run number against the bot comment footer before trusting the PR number in the run name. Cancelled, failed, or timed-out reviews publish only if the matching bot comment was already posted; otherwise the publisher exits without writing. Once verified, it sweeps every OpenCode review comment on the PR so a partially published earlier run is reconciled; clean reviews and "No issues found" verdicts create none.
- **Shipping** — follow [AGENTS.md](AGENTS.md). The [routine PR command](scripts/open-routine-pr.js) opens a ready PR and immediately requests and verifies squash auto-merge for the pushed commit, even when the agent stops before CI finishes. Verify required [Offline checks](.github/workflows/regression-gate.yml) on the PR and the separate push run on the merged SHA. [CI scope](scripts/ci-scope.js) decides light versus full checks. [CodeRabbit](.coderabbit.yaml) reviews PRs and new commits in the background. Reviews continue after merge or closure. A separate [workflow](.github/workflows/coderabbit-issues.yml) checks out the master base commit and turns every finding in each CodeRabbit review on the PR (Critical, Major, Minor, Trivial and Info inline or architecture findings) into a GitHub issue signed "(by CodeRabbit)", sweeping all reviews on the PR so a replaced queued run still publishes earlier findings. Both reviewers include the source PR number in new issue titles (for example, `P2: [PR #32] Missing result (by OpenCode)`) and link to the PR in the body. Both workflows support manual replay from master by PR number after a missed run. Each reviewer queues publication across PRs to serialize duplicate checks. Both publishers recognize earlier per-PR markers, read every API page, build PR links from the repository, and skip findings already tracked repo-wide by a hidden marker written by the automation; line moves and later PRs do not create duplicates, while distinct findings on the same line stay separate. We request P0 through P3 priorities and a clean verdict only after a completed review with no findings. Offline checks alone gate merging. For authentication, payments, privacy or data loss risks, [AGENTS.md](AGENTS.md) directs us to wait for review before enabling auto-merge. A merge does not establish a Vercel deployment, Web Store publication or installed extension version.

Keep this guide focused on current decisions, failure paths and where to verify them. Put historical evidence in [CHANGELOG.md](CHANGELOG.md), test variants in fixtures and operational procedures in their linked guides.
