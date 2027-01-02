# Changelog

Use [LOGIC.md](LOGIC.md) for current behavior and tests. This file explains why the design changed. Dates refer to project work. A merge alone does not establish a store release or a live deployment.

**Jump to** [Release and CI](#2026-12-15) · [Provider policy](#2026-12-14) · [Store versions](#2026-11-04) · [Controls and notices](#2026-11-01) · [Large chats](#large-chat-reliability) · [Paste safety](#2026-10-30) · [Capture](#2026-10-13-to-2026-10-27) · [Counting and privacy](#counting-and-privacy)

## 2027-01-02

### Record ordinary summary request failures in transfer diagnostics (#713)

- A client-side 502 with no provider attempts did not explain what the ordinary Vercel summary handler observed. Multipart had separate server checkpoints already.
- Reproduced a pre-provider exception escaping the handler and an actual mocked provider failure with no ordinary request checkpoint.
- Record private admission, first actual provider dispatch and observed terminal snapshots, with fixed codes/stages/error classes and bounded input size/timing. A missing terminal remains unknown; a terminated function cannot report its own termination.
- Reuse the relay and existing provider failure sink; cap at three observations per admitted opted-in request and 16 IDs per transfer. Protect the server-only section across transfer updates. No raw error strings or conversation data.
- Handler exceptions produce JSON when still possible. Signed result, provider budgets, local fallback, multipart and consent behavior stay unchanged.
- Requires the additive summary request checkpoint migration and matching Edge handler before the backend emits this new kind. Synthetic request handler and database replay tests verify the path; no production access or release.

### Preserve a deferred checkpoint when its active report expires (#484)

- A 26-minute capture that stopped reporting left the latest checkpoint only in the session snapshot.
- The three-minute release timer fired at minute 27, after that snapshot expired, and the worker sent only the old intent. A worker restart had the same result.
- Mark intentionally deferred pending progress and give its metadata one bounded six-minute recovery window into the existing outbox. The active transfer deadline does not change.
- Recovery preserves the unfinished stage, verified receipt if any, and original identity; a later tab close cannot create a false terminal result for expired work.
- Both expiry-cleanup paths, restart, temporary outbox-write failure and final expiry pass synthetic worker tests. No extra reporting while capture is active, no change to retry/retention limits, and no production data access.

### Report failures before paste accurately (#365, #349)

- An acknowledged route change before the first editor scan distinguishes a known unwritten stop from an uncertain paste. The existing single fresh-tab recovery uses that proof; no new reload or replay permissions.
- A failed wake of an owned DeepSeek destination reports its actual activation, unavailable or closed-tab error rather than a missing paste. Keep one tab and source copy recovery; actual lost paste replies remain unconfirmed.
- Regression tests exercise both handlers: all five destinations stop before the first scan and recover once, and a never-waking or activation-failed tab dispatches no paste. Source copy and failure diagnostics still work.

### Measure known installations' last-seen date

Reuse the existing consent-gated notice lookup for known users. Store one coarse date per installation, with no extra requests, popups, new tracking identifiers or history. Do not interpret an absent signal as an uninstall; updates are best effort and not a transfer measure.

### Keep ChatGPT and DeepSeek follow-up counts after a batched first paint (#658)

- In the paste-receiver fixture, the first native message IDs arrived together. The scanner counted visible turns but never learned their positions.
- In ChatGPT and DeepSeek fixtures, shrinking to six visible rows at the eighth follow-up left the count stuck at seven.
- When observation starts on the first route with a fresh Send, anchor the first complete keyed batch at its visible lower bound. Later overlapping rows can advance the count without rereading message text.
- Keep the existing Send deadline, route/consent guards, bounded in-memory map and normal reporting schedule. Do not guess a missing prefix.
- The regression also checks expired evidence, old-window scrolls, edits, disjoint windows, the ten-follow-up threshold and a different saved chat. Live frequency is unknown.

### Route 1M through 4M summaries by task

- Kept V1 for other sizes and rollback. Replaced fixed word guidance in this range with a 16K output allowance. High-confidence coding chats use a shorter OpenCode-inspired handoff after the transcript. Other chats and decision failures use mixed V2.
- Added a reminder after the transcript for both V2 prompts above 1M through 4M, including parts and merges. A synthetic coding benchmark with a more specific reminder improved evidence coverage. The general wording still needs live evaluation.
- Reuse one Google decision across parts and report the prompt, confidence, time and fallback reason through existing tracking. Updated the privacy notice for excerpt sampling.

### Track summary quality before changing prompts

- Preserve the original prompt as v1. Separate AI output length from the final carry, which can include recent messages and file reminders.
- Add bounded diagnostics for fresh 1M–4M results and reserve optional routing fields without enabling classification.
- Report measured continuation and return visits separately. Older transfers without observations must not count as confirmed zero follow-ups.

### Preserve rejection reasons for missing transfer reports (#729)

- A synthetic completed transfer received HTTP 422 and disappeared from the reporting queue without a database row.
- The existing local quarantine log kept the HTTP status but lost the server’s fixed reason.
- Save only allowlisted reasons in the same local write that removes the report; unknown codes remain unknown.
- For validated, rate-admitted reports that Supabase rejects, Vercel logs the fixed reason and random attempt receipt, not installation IDs, proofs or response bodies.
- This adds no requests, retries or database writes, and does not accept rejected reports as successful transfers.
- Offline tests exercise rejection codes, bounded storage, unrelated healthy reports and existing rate limits. The cause of older missing reports is unconfirmed.

### Keep DeepSeek’s Copy Summary through a same-page redraw (#232)

The paste status already lived outside the page body, but the manual copy button disappeared if DeepSeek replaced that body and its composer. Keep the existing destination copy control outside the replaceable body as well. No new paste, reload retry or tab. This covers the reproduced redraw, not every cause of a white screen.

### Stop polling remote frontend switches (#696)

Updated extensions stop waking every minute to fetch the four emergency switches. Local preferences and transfer protections remain in place. The existing version-1 file stays available for older clients, which will continue polling until they update.

## 2027-01-01

### Keep DeepSeek follow-up counts after an early native Send (#621)

- If Send was clicked during paste verification, a delayed first saved chat rendering two user turns together could go uncounted.
- The paste guard recognized the click, but the follow-up observer started afterward without that evidence.
- Pass only an enabled native Send on the live DeepSeek composer still holding the verified carry.
- This is local evidence for the existing first-chat check, not a new delivery receipt or a reason to hide Copy Summary.
- The regression starts at the paste receiver, checks one follow-up for two turns, and excludes edits, upload, untrusted clicks and a second chat.

### Give unrelated transfer reports a turn after a retry (#425)

- Two synthetic transfers showed that a repeated 503 for the first could keep the second off the wire.
- On a due retry, the worker now tries the next eligible transfer. The failed report stays queued.
- The worker remembers its place across restarts. Counts and ratings still wait behind transfers.
- The whole queue still observes the existing backoff and Retry-After; an outage gets no early probes.
- Offline tests cover an unrelated transfer being accepted and a shared rate limit blocking all three test transfers.

### Reject a doubled summary during paste verification (#162)

- A synthetic destination returned two complete summaries after one write. CapContext incorrectly marked that draft ready.
- The ordered-word match stopped after finding enough of the first copy and did not inspect the second.
- Check for a repeated whole carry, in both original and rendered form, before the tolerant comparison.
- Leave the doubled draft untouched and keep one complete summary available to copy; do not retry or send.
- The regression covers the destination and worker reply, the source copy option and one attempted write. It does not establish how often a live editor creates a duplicate.
- Minor omissions, including the existing clipped-readback threshold, are unchanged.

### Ask for summary ratings only after ten follow-ups

Returning to an AI tab or opening another chat no longer triggers a rating question. The existing one-time rating is offered only after ten follow-ups in the eligible transfer’s destination chat. Existing ratings are unchanged.

### Keep Gemini, Grok and DeepSeek orbs inline during native button changes

- Brave fixtures showed the 36 px orb moving to the 42 px backup while its slot remained visible.
- Fresh toolbar discovery depended on Gemini's trailing buttons, Grok's attachment button or DeepSeek's circle action.
- Retain the mounted orb while its editor, toolbar identity and visible slot remain valid. Navigation still closes the old picker.
- Repeated button toggles passed in Brave alongside narrow layouts, fallback recovery and editor replacement.
- This does not add new toolbar layouts. Signed-out Grok used fallback on first load and signed-out DeepSeek showed no editor during verification.

### Keep the ChatGPT orb inline during chat navigation (#728, #731)

- Briefly hiding the attachment button could send a 36 px inline orb to its 42 px floating backup.
- #731 retained a validated visible slot, but required the chat URL to stay unchanged.
- Switching chat URLs while hiding the attachment button reproduced the jump twice in the Brave fixture.
- The orb now follows the same visible composer across navigation. The picker still belongs to the original chat.
- Both switches stayed inline after the fix. The regression also checks that hiding the actual slot still permits floating.
- The exact sequence on the reporting user's device remains unknown.

### Reuse the extracted stable Brave browser in CI (#727)

- A full package index refresh delayed the post-merge browser job by over a minute even though downloading Brave took one second. Refresh only Brave's signed index for version selection.
- Restore the matching browser on both runners and verify it can actually render a page. Keep installation as the fallback and run every selected fixture with fresh profiles.

### Run full CI in parallel while retaining one required result

- Run code and database checks alongside two Brave groups. The six longest browser cases overlap the remaining fixtures. The partition test covers standard, targeted recovery and extended selections.
- The handoff test used the first matching copy delay, which belonged to tab preparation. Both delayed paste cases waited ten seconds. Target the pending copy offer for the already-inserted case and retain real tab and paste deadlines in their dedicated cases.
- Compare the second full recovery string inside Brave to avoid moving millions of characters over DevTools twice. Keep real notice expiry, progress animation and the 30-second file stall.

### Protect wrapped user messages during auto-paste (#373, #722)

- A DeepSeek message mentioning “new chat” could slip through the welcome-screen filter and allow a paste into an existing conversation.
- Turn selection preferred the inner markdown element while its parent held the user marker.
- Destination detection and manual copy recovery now check the nearest authored turn on Claude, Grok and DeepSeek.
- The regression fixture checks that a wrapped message leaves the editor untouched and preserves the full carry for manual copy. A standalone “New chat!” label still permits paste.
- Reproduced the unwanted paste in an isolated Brave fixture and verified both blocked and empty-chat cases after the fix. Live provider pages were not tested.
- The first fixture relied on a user role attribute. Replaying DeepSeek’s native markup without that attribute reproduced the unwanted paste again.
- Destination checks now share the native user and assistant selectors with capture. A sent “New chat” inside a native user bubble also blocks paste.
- Added native message and greeting cases and verified the original failing message in isolated Brave. Manual copy retained the carry and the empty composer still accepted paste.

### Focus OpenCode reviews on concrete regressions and useful product ideas

- Stop turning optional P3 suggestions into issues. Ask OpenCode to verify a reachable failure, check existing protections and compare with open OpenCode titles before reporting. A complete review can be clean.
- Allow one separate Idea issue per review when the proposal explains a specific user problem, change, benefit and tradeoff. Existing issues and CodeRabbit publication stay unchanged.

### Offer a shorter local copy after large summary failures

- Lowered the original 1M cutoff to 500,000 characters. Above that limit, a failed summary that falls back to local text now opens a manual choice instead of automatically inserting the raw chat.
- Keep the original request and recent turns within a destination-specific character limit. Mark omissions and keep the exact full conversation one click away. Local selection cannot identify every important decision in the middle.
- Successful summaries, existing mixed recoveries and chats through 500,000 characters keep their delivery paths.
- A single textarea spent hundreds of milliseconds laying out a 1.1M-character transcript on each switch in Brave. Defer offscreen layout in this dialog and animate the mode indicator. The 4M and 8M recovery checks explicitly select Full chat before comparing the original text.

## 2026-12-31

### Give very large single uploads more time (#712)

- A 2,080,893-character DeepSeek-to-Gemini transfer received its first NVIDIA answer at about 71 seconds but hit the 90-second completion deadline with only 3,844 answer characters.
- Let the OpenRouter route for single chats above 2M through 3M use 120 seconds to start and complete, including time for request setup.
- Keep the original 180-second chain; a silent 120-second attempt leaves up to 60 seconds for TokenHarbor, while earlier failure can leave up to the original 90 seconds. Partial answers still never trigger a replacement or multipart replay.
- Leave smaller chats, multipart requests, the extension's transfer deadline, and paste/manual recovery unchanged.
- Existing provider failure evidence accepts both 120-second budget fields after a matching additive SQL migration and Edge validator deployment. No new data or permissions.
- Offline request tests exercise a late answer, full silence, the shared deadline and the 2M boundary; database replay checks the new diagnostics. These tests establish the timeout behavior, not whether the original live provider would have finished in 120 seconds.

## 2026-12-30

### Report confirmed manual copies separately

- Count an observed successful clipboard/native copy once per transfer; showing a copy box or failing to copy does not count.
- Keep verified automatic pastes distinct. Only a confirmed Copy instead write with confirmed automatic stop removes a cancellation from the operational failure count; a copy after a real paste failure does not erase that failure.
- Use a read-only SQL report rather than rewriting sticky statuses or historical daily counters. Late copy evidence can change the report, not the original terminal receipt day.

## 2026-12-29

### Ask selected users reusable feedback questions

- Add private operator-created questions and assignment/reply rows. Any targeted user can receive a queued question when they return to a supported chat. Submit or Skip resolves it once, including after a failed response acknowledgement.
- Reuse the existing notice-style delivery and Zen UI; options and typing availability are configured per question. Keep existing transfers, notices and first-use ratings independent.
- Use fixed error categories in the local worker and existing Vercel/Supabase logs; never log response text or conversation content.

### Observe unusual backend traffic without blocking transfers

- Use the existing diagnostics JSON for server-observed traffic flags. Keep non-store Chrome origins, installation spikes and global traffic separate so development builds and users caught in a busy minute are not labeled as abusers.
- Summary counters run in the background. The telemetry relay reads short-lived markers alongside existing Redis limits. A missing monitor does not deny a transfer.
- Deploy the SQL validator before the Edge handler. The Vercel header is ignored by older handlers. No extension update, table, column or backfill.

### Expand source summaries without changing what gets copied

- All full source copy boxes use the compact V11 layout with the destination logo and name. Expand resizes the same read-only field. Copy still uses the complete prepared text.
- Keep pending-paste and recovery instructions specific to the situation. Unsummarized large chats use **Copy conversation**. Destination draft previews keep their separate behavior.
- Register Inter alongside the picker font. Re-registering it in the frequently updated notice stylesheet left the preloaded picker font unloaded in Brave.

## 2026-12-28


### Keep feedback out of the original transfer visit

- A fresh DeepSeek feedback-test installation showed stars after sending only the transferred summary, while the live follow-up total was zero. No actual later visit was reported.
- The existing later-visit gate used raw paths and timed the visibility return rather than the departure. A real-paste regression on the previous content script reproduced a claim at zero when the initial native landing alias changed before the first saved chat. A pre-success departure could also appear to be a later visit.
- Bind the original visit clock to the exact verified destination paste; normalize equivalent route spellings and honor the follow-up observer's accepted first saved/provisional promotion. Only a genuine visibility departure after success qualifies on return.
- Preserve ten follow-ups, new supported documents, another saved chat, genuine later tab returns, prior candidates, consent, approval recovery and the existing one-time claim protocol.
- The same real-paste fixture verifies no claim on initial alias, pre-success return or same saved path spelling, and valid claims on later route/return. ChatGPT's canonical promotion and delayed approval after ten remain covered.
- The separate generated feedback-test build copies the same production content script; no backend, storage schema or release-policy change is needed. The precise native event sequence in the real user's original tab was not logged, so verify the corrected live journey again.


### Preserve first-transfer feedback when approval acknowledgement is missing

- A fresh installation sent twelve follow-up turns and its first success was approved in the database, but its browser had permanently marked feedback done without displaying or rating the card.
- The original 500 ms optional eligibility check could time out while its database update still committed. The relay and worker treated a missing approval header like a denial.
- Forward explicit approval and denial; keep an absent acknowledgement unresolved rather than consuming the prompt. Recover with at most three separate, restart-safe identity-only checks, retaining the first attempt and existing ownership, rate limits and consent.
- Reuse a previously committed approval for the same successful attempt after a later transfer only if there is no saved rating. New approval still uses the existing first-success RPC; no migration or additional private data is needed.
- Regression coverage exercises the timeout and late approval, relay response, worker restart, exhausted retry, explicit denial, exact attempt/install binding, consent withdrawal and approval arriving after ten observed turns.
- Existing consumed local state cannot safely be re-armed after its identity was erased. A new profile with the updated Edge, relay and extension is needed to verify the live behavior; the separate already-claimed-but-not-rendered race is unchanged.

### Flush healthy follow-up totals sooner

- All five platforms already report confirmed authored user turns to the worker promptly, but healthy count delivery waited on a one-minute browser alarm unless another event flushed the outbox.
- Keep durable high-water coalescing and start a non-resetting three-second worker timer. Send the latest queued total even if the user sends only one follow-up; the existing alarm and startup recovery remain fallbacks.
- Retain receipt priority, acknowledgement rules, independent retry deadlines, server Retry-After, consent, local observation and first-use feedback eligibility.
- Regression tests cover all five platforms' healthy timing, one-message and rapid updates, revisions during an in-flight request, restart recovery, retry isolation and consent withdrawal. Backend timing is still subject to network and worker availability.

### Preserve ChatGPT follow-up depth in virtualized history

- A live test sent exactly ten follow-ups after a transfer. The browser observer, worker and database all stayed at seven, while only six native user bubbles remained mounted.
- The current ChatGPT page had no old conversation-turn test IDs; each mounted user bubble belonged to a distinct accepted-prompt search unit inside one shared transcript.
- Reuse the bounded logical-position map from DeepSeek with those native accepted-prompt identities. Require a unique owner for every already-admitted user bubble within the same transcript; never use the common transcript key as a message identity.
- Preserve provisional-to-canonical URL promotion, consent, expiry, existing visible-depth fallback, feedback and delivery. No new network request, message text, persisted prompt identifiers or database changes.
- The real paste receiver regression reproduces the seven-count plateau on master, then checks sixteen follow-ups, scrolling/remounts, edited prompt keys, malformed/disjoint windows and departure on the candidate.
- Earlier ChatGPT/DeepSeek follow-up tests remain covered. A separate fresh installed-extension run is required to establish the fix on the actual ChatGPT page.

### Preserve DeepSeek follow-up depth in virtualized history

- A first-use test sent more than fifteen follow-up messages, but the browser observer, worker acceptance and database agreed at seven. Only six user bubbles remained mounted, confirming a counting problem rather than a lost report.
- DeepSeek's visible virtual-list rows expose distinct negative user keys and positive reply keys; their numbers identify rows, not turn depth.
- Anchor the initial confirmed summary and infer logical user positions from overlapping keyed windows, retaining bounded position evidence only in the current watcher.
- Scrolling, remounts, regenerated response keys, shorter edited branches and ambiguous or disjoint windows must not add false sends. Preserve exact route, consent, feedback, reporting and expiry behavior.
- The regression drives the real paste receiver, advances past fifteen with six mounted user rows at a time, and exercises key replacement, scrolling, edited branches, a disjoint window and departure. No message text, row key, additional network request or database field is added.
- The old observer reproduces the plateau; a clean installed-extension run through ten or more follow-ups is still required to verify the corrected live flow.

### Retain exact recent DeepSeek messages (#515)

- For native DeepSeek chats above 1M characters with a successful AI summary, preserve complete recent request/reply text alongside that result, up to 24,000 appended characters with no turn-count limit.
- Do not clip turns, repeat older history across a gap, copy hidden thinking/tool contents, or include attachment bodies. If the newest turn cannot fit, preserve the normal summary alone.
- The source adds this optional quoted history before the final handoff instruction, within the existing carry envelope. AI requests, model/cache/receipt accounting, local recovery and paste/copy paths remain unchanged.

## 2026-12-27

### Keep the selected destination available after a lost paste reply (#645)

- A real DeepSeek-to-ChatGPT transfer prepared its complete local carry but lost the paste reply after roughly 32 seconds of searching for an editor. The exact reason the receiver disappeared remains unknown.
- Do not replay after an uncertain acknowledgement. Stop remaining automatic writing in the owned destination while preserving its existing Copy Summary and any draft.
- ChatGPT and other already-revealed destinations stay selected. A lost reply from a normally background DeepSeek paste may reveal the exact existing tab, allowing its pending copy notice to appear.
- Require unchanged source and destination, source ownership, source tab selection, the same focused window, and the original deadline. A tab/window switch, changed destination, cancellation or dismissed source copy prevents a late reveal.
- Source Copy Context remains available unless the user explicitly dismissed it or left the original chat. A missing receiver cannot restore its destination notice; no new tab or replacement write is attempted.
- Eight synthetic worker-to-content scenarios verify the recovery and the no-focus cases; the original incident's live browser was not reproduced. Required CI retains the regression cases.


### Preserve healthy multipart work after interrupted request dispatch (#521)

- On a 3.49M-unit transfer, two part requests exhausted their normal retry with a pre-header fetch failure; the worker then cancelled five concurrent siblings and could only offer the full transcript for manual copy.
- The same-sized large input fits the request and provider byte bounds. A pre-header failure does not reveal whether the remote service actually received or executed that request.
- The legacy multipart worker now holds qualifying failed parts when their loss would exceed the existing quarter limit, and may make at most two additional one-shot requests after seeing a valid sibling.
- Recovery requires at least the existing 75-second provider budget before the original part deadline. Completed receipts are reused; HTTP/provider errors, timeouts, interrupted bodies, rate limits, final retries, the larger-than-4M policy and raw-text limit remain unchanged.
- An offline replay with the reported character/byte shape and failure timing through the actual worker and signed handler now preserves all seven accepted parts and reaches a complete merge; an outage with no successful sibling issues no third requests.
- The exact earlier 2.614M-character / 4.534MB case also enters the same bounded recovery after a compressed single-request failure, without renewing its original deadline.
- With the independent server checkpoint route, both successful third attempts are labeled as try 3 in the actual HTTP query and the server-owned terminal observation.
- The underlying live network failure remains unidentified. This mitigates the verified fail-fast behavior without authorizing extra provider routes, a longer deadline or changes to persistent telemetry.

### Trace missing multipart replies (#521)

- A failed browser fetch can have no HTTP status. Older two-sample failure records did not identify the actual part or retry.
- For consented multipart transfers, keep independent server receipts, provider dispatch flags, and outcomes in the existing transfer diagnostics. No request body, raw error, credential, user ID or URL is added to those snapshots.
- Browser failure samples distinguish their sample position from the actual part and try (1–3). Older workers still work without supplying the try number.
- Vercel `waitUntil` is registered before the first receipt so the final database snapshot remains scheduled even after the response closes. The summary does not wait for checkpoint writes.
- A missing server receipt is unknown, not proof of a network failure. Dispatch is not proof the provider accepted an upload.
- Apply the additive DB migration and deploy Edge, then relay, before distributing the extension. This does not retry or fix the historical transport failure.

### Recover silent single-request failures before any answer

- A large single upload could fail before the first reply and leave only local recovery. Waiting for the full 320-second backend timeout also left too little time to split.
- Above 1M through 3M, retry the original transcript as signed parts on a transport failure or pre-answer timeout while time remains. Preserve the original deadline. A reset cannot erase evidence of a partial answer.
- Require all provider routes to fail for transport reasons before the backend suggests splitting. Keep older workers, generic failures, rate limits, authentication errors and cancellations on their existing paths.

### Compress oversized summary uploads through 3M characters (#526)

- The 2,614,397-character example in #521 took 4,534,061 bytes and required six parallel parts. The original network failure remains unexplained.
- Use gzip for oversized text or JSON only. Bound both decompression and the final provider request separately. Keep the existing plain JSON limits and use signed parts when compression is unavailable or capacity is insufficient.
- Exact round-trip tests cover the incident size, Unicode and formatting, damaged gzip and excessive expansion. Isolated Brave sent a 3M-character fixture to the local backend in one request and pasted one test summary. Vercel preview unpacked the synthetic #521 upload. OpenRouter refused its token count and TokenHarbor returned HTTP 413. The first preview returned 502 instead of allowing parts, so compressed requests now recognize this combination before any answer is exposed.


### Restore working copy controls after extension reload

- A late transfer reply could mount a Copy Context dialog after the replacement extension had already cleaned the page.
- The visible DOM survives across isolated extension worlds, but the old click handlers do not belong to the replacement. Reusing that dialog left its Copy button dead.
- Live ownership now gates late worker continuations and Copy instead. Recovery recreates orphaned controls before presenting the current carry.
- Regression fixtures reproduce the late reply and confirm that a fresh copy writes the new carry once, without replaying a paste or touching the old carry.
- This does not restore an interrupted transfer or persist any text. The reported Windows Brave session was not accessed.

### Count follow-ups from user turns, not exact text

- A successful transfer followed by real messages could leave the follow-up total NULL, keeping the first-transfer feedback prompt from appearing.
- The old observer required exact matches between the pasted carry, the edited composer and the resulting user turn. Normal formatting or a card could break its first-send match even though paste verification succeeded.
- The new observer counts the destination conversation's visible authored user-turn depth, excluding the initial context message. It keeps only the highest observed number, deduplicates nested boundaries and message IDs, and recognizes crossing ten even when several turns appear together.
- Existing consent, the single-conversation scope, 24-hour window, feedback claim and numeric delivery format remain unchanged. No message text is read for counting or collected.
- A synthetic transfer through the real paste message handler reproduced the missing zero on master and exercises differently rendered text, duplicate user nodes, non-user turns and a later route switch. This is approximate engagement data, not proof of what was sent or of summary quality; virtualized or unrecognized history can still undercount.

- A real signed-in ChatGPT test still reported no user turns after a successful paste: the older authored-role selectors found zero nodes.
- The live page exposed 13 related visible nodes for three user messages: one global container and two nested wrappers, a bubble and a control for each message. Only the exact `group/user-message` class identifies the three outer wrappers.
- Recognize that exact class on ChatGPT only. Do not count the nested wrapper, bubble or control; retain legacy markers and the existing route, consent, data and feedback rules.
- The live-DOM-shaped regression fails on the previous counter, then confirms zero through ten follow-ups and one feedback claim after the selector fix, including a nested legacy marker and an edit remount.

- A live send exposed a second timing gap: ChatGPT painted only the `bg-user-message` bubble on the landing page before adding the paired wrappers on its saved route. The landing textarea was also replaced by a different editable element.
- A test through the paste entry point reproduced a missing initial count when the saved URL or first bubble arrived without a recognized composer gesture. Count the optimistic bubble immediately and permit one guarded adoption of the newly created chat.
- Coverage includes the first follow-up, a no-route-change chat, a remounted composer, nested replacements, sidebar/history departures and an unrelated chat already populated when the route changes. No message content or conversation key is sent.

- DeepSeek also had NULL follow-up counts. A fresh synthetic send showed two `ds-message` nodes, one user and one assistant, but zero of the previous authored-role selectors. Only the user wrapper has the exact additional `d29f3d7d` class.
- Match that combination on DeepSeek only and extend the bounded first-route adoption to DeepSeek. The regression fails before the change and verifies zero through ten, no count for assistant or look-alike wrappers, no duplicates from legacy nested markers, and no counting a different conversation.
- The real content receiver and worker sent the numeric first follow-up to an isolated simulated relay. Installed-extension and long virtualized DeepSeek history remain unverified.

- After the first zero reached production, later follow-ups still stayed at zero. There were no later follow-up count RPCs for that test. Two independent synthetic reproductions exposed premature observer retirement: an initial saved-chat URL delayed past the 15-second gesture hint, and a history-state event on the unchanged route. These are concrete failure modes, not proof of the exact live trigger.
- Preserve the observer across that first delayed route, with a rendered-depth guard against populated history, and ignore same-path router events. Different saved-chat routes and genuine history departures still stop observation.
- The counter regression covers both failures, a synthetic first-route router event, unrelated history and the previous DeepSeek/ChatGPT cases. The isolated real receiver/worker test posts 0 after one alarm, restarts the worker, then posts 2 after the next alarm when two follow-ups arrive. Live installed-extension confirmation remains necessary.

### Share structural user-turn discovery between capture and follow-up counting

- Source DOM capture and the follow-up observer had independent selector lists despite using the same chat pages. A source turn with an explicit human author could be invisible to the counter; duplicate ChatGPT conversation-turn IDs without message IDs could also inflate it.
- The source's broader role inference is useful for collecting text, but blindly using it for analytics would count UI and lose identical sends to the scraper's text deduplication.
- Share explicit authored markers, candidate exclusion, turn identity parsing and indexed containment. The observer consumes only verified user boundaries, never the transcript or scrolling work.
- Retain the exact live ChatGPT and DeepSeek native markers for both paths, reject nested user-like content in an assistant turn and retain distinct repeated messages in the count.
- Regression fixtures exercise all five platforms, preserved short and identical sends, native wrappers, and structurally duplicated ChatGPT turns. This addresses a proven discovery mismatch, not a proven explanation for the last live Brave failure. The separate observer lifecycle and worker-delivery investigation is unchanged.

### Deliver follow-up totals promptly after transient transport failures

- A live Claude transfer showed worker-accepted two while Supabase was still zero. The correct total and identity remained durable with a per-count retry deadline. Vercel had no matching requests during early failed attempts; the later scheduled retry reached the relay and SQL and stored two. This was delivery latency, not another bubble-count or route bug.
- The old count retry path waited at least five minutes even for a transient fetch failure. Use the existing 30-second retry base with bounded, durable exponential failure progression; retain the longer configuration policy, server Retry-After and expiry/capacity limits.
- Preserve backoff when a greater total supersedes a failed in-flight request for the same scoped identity. Record only the numeric total, deadline, bounded failure progression, fixed failure category and safe HTTP status in local diagnostics. Ratings, terminal ordering, initial count batching, consent, API and database contracts remain unchanged.

### Count only actual authored Claude user bubbles

- A reported Claude count was one higher than expected. The explicit role set treated every test ID containing user-message as a User turn, although the destination safeguards already distinguish a helper from an authored boundary.
- A regression through the real paste receiver reproduces a count of three after two follow-ups when a visible helper sibling is present. Removing it cannot lower the existing high-water count.
- Require an exact user boundary or explicit user/human role for Claude's numeric observer. Keep the broader source capture and pasted-card fallback, native assistant boundaries, nested/ID deduplication and separate identical messages unchanged. The precise live DOM trigger remains to be confirmed.

### Preserve ChatGPT's optimistic local chat until its canonical route

- A live transfer screenshot showed a ChatGPT local-chat UUID immediately after Send. The saved-route regex accepted that as final, so its later canonical UUID looked like an unrelated chat and stopped counting.
- Reproduce the full landing → optimistic local-chat UUID → canonical UUID sequence through the paste receiver. Preserve the original observer for one bounded replacement, including follow-ups already rendered on the local route and a second router event before the next scan.
- Both encoded and decoded spellings of the same local UUID are one identity. Another local UUID, expired promotion, explicit sidebar/history departure or a second canonical chat still stops observation. No chat ID or message text is persisted or sent.

### Keep the first saved chat's observer across delayed route hydration

- A verified local-transfer test still reported zero after two follow-ups. Local and AI carry parity passed separately; this investigation focuses only on the URL transition.
- The first route's 15-second hint could expire before its saved page rendered two or more user turns. Observation also retired if follow-ups appeared on the landing page before its first saved URL, or an abandoned router navigation reserved the wrong pathname.
- Keep trusted first-party Send evidence for two minutes in the same destination document, including a verified Send during paste. Discard aborted navigation intents and permit the one saved route to hydrate before or after follow-ups.
- Preserve strict unrelated-chat, history and document-departure guards. Unexplained populated history still fails closed. Do not resume an old observation in a replacement document.
- Regression coverage uses the actual paste receiver and shared user-bubble finder, both native platforms, real-looking optimistic and saved wrappers, repeated sends, aborted navigation and negative route cases. A local read-only phase/observed/worker-accepted diagnostic assists the next live test. No content, route IDs or new server fields are recorded. These are verified failure paths, not proof of the precise cause of the last live zero.

## 2026-12-26

### Optional reasons for low summary ratings

- Keep the immediate star save independent of the right-side follow-up. Only a trusted Submit sends preset reasons for one to three stars. The browser UI language selects Russian or English locally.
- An enriched retry reuses the approved transfer and rating. The first set of choices wins, and older ratings keep null reasons. No free text or conversation content is collected.
- Local database replay covers ownership, retries, invalid choices and restore. The extension needs a separate store release.

### Bind each rating to the approved transfer (#586, #589)

- A second successful transfer could take the rating slot even after its eligibility check failed. Local migration replay reproduced this before the fix.
- The recorder checked ownership and success but lost the original approval decision. Recounting successes on click would also reject delayed ratings for the first transfer.
- Persist approval on the transfer and require it when saving. Only existing rating rows establish approval during migration.
- The first choice wins. An identical replay succeeds, while a different choice now reaches the existing HTTP 422 path instead of reporting delivery.
- Local tests cover delayed clicks, unapproved attempts, duplicate and conflicting retries, user preservation and relay rejection.

### Preserve ratings across backup and backend rollback (#588, #587, #593)

- Windows verification exposed two export problems. The npm command wrapper truncated multiline SQL, and PowerShell JSON conversion rewrote values so diagnostics failed the database constraint during restore.
- The exporter now passes one read-only SQL line with the project specified first and encrypts PostgreSQL JSON text directly. A synthetic Windows check verifies exact recovery.
- A fresh encrypted production export restored locally with the original row values. A successful decryption alone cannot establish that the database will accept the snapshot.

- The encrypted export omitted summary_feedback, so a restore could forget which installations had rated.
- Exports now include the rows and restore checks verify their values after users and transfers. Older snapshots remain readable.
- The previous relay and Edge reject unknown rating payloads with HTTP 400. The worker treated this as permanent and discarded the choice.
- Retry only those two schema errors for locally validated ratings, hourly within the normal consent and expiry limits. Keep the rating-aware worker when rolling back.
- Local tests cover an encrypted synthetic rating, a database restore and delivery after both simulated backend rollbacks. Old exports cannot recover omitted choices.

### One optional rating for the first successful transfer (pending rollout)

- Reuse confirmed follow-ups and the Zen notice for local and AI transfers. A durable claim prevents repeat prompts across tabs, restarts, dismissal and timeout.
- The private feedback table stores only user number, attempt ID and stars. Existing analytics consent and delivery retries apply. Older installations with a prior recorded success are excluded.
- A previously visible tab can qualify when returning after a success elsewhere. Reserve the notice during a claim and drop optional ratings before terminal reports in a full retry queue.

### Offer Copy instead while the first tab reply is pending (#481)

- A short local transfer could leave ready text inaccessible while the handoff still said “Summarizing”.
- The copy button and the passive recovery timer both used to start only after the tab reply.
- A separate ten-second wait now exposes the ready text on the card without starting a second tab or shortening paste time.
- The high-contrast white button copies immediately; verified clipboard success dismisses the handoff and shows only the existing right-side confirmation. Copy or Escape blocks late dispatch. Protect its icon border and shadow from theme overrides, just like the existing handoff palette.
- A controlled Brave run reproduced the missing button before the change. Timed tests cover Escape and normal delivery after the delayed reply.
- The browser fixture uses synthetic text and a mocked clipboard. It does not establish why the original tab request was slow.

### Release page clicks as the Copied notice fades (#420)

- The card reached zero opacity after 105 ms but remained clickable until its 280 ms cleanup.
- In isolated Brave, a trusted click 175 ms into dismissal landed on the invisible notice text.
- Mark the shared notice inert on dismissal and restore interaction on reveal, preserving the fade.
- The same click reached the page button after the fix. A regression test covers reusing the card during its exit.
- This check used the installed extension fixture with synthetic text and a mocked clipboard.

### Recognize the unlabeled DeepSeek Send action (#562)

- The live DeepSeek Send control is a native circle action without text, label or a submit type; the existing trusted-click matcher cannot identify it by name.
- A synthetic receiver demonstrated that a trusted user click followed by clearing the composer, while route and history were delayed, caused the activation check to refill the draft.
- The guard now recognizes the unique primary filled circle in the same live composer's verified upload/Send group only when enabled and holding the carry.
- This stops local recovery on the user's action, without proving submission or changing analytics. Unrelated circles, upload actions, disabled controls, untrusted actions and ambiguous groups still use the existing behavior.
- Synthetic Chromium and Firefox cases exercise pre-acknowledgement and post-activation clicks, delayed history, competing controls, trusted Enter and page-only clears. No live message was sent to reproduce the race; production timing remains unknown.

### Preserve DeepSeek attachment-only drafts (#561)

- An authorized empty live DeepSeek test chat showed that long native text paste can produce a file card beside a zero-length textarea without sending the message.
- Pending cards have the same visible attachment structure while Send is disabled; settled cards enable Send. A genuinely empty composer still has the upload control and disabled Send but no card.
- The actual synthetic paste receiver wrote the carry into this file-only draft and acknowledged success, mixing independent user content.
- Recognize visible attachment cards only in the sibling branch of the selected textarea's already-verified native editor and upload row. Do not infer drafts from generic icons, localized labels, hashed classes or Send state.
- The existing draft guard checks again after focus and before recovery writes, preserving the exact manual-copy path and the actual textarea named search.
- Synthetic Chrome and Firefox cases exercise pending/settled attachments, appearance on focus/activation, ordinary controls and foreign/hidden/nonattachment cards. The live synthetic drafts and attachments were cleared without sending; no production frequency measured.

### DeepSeek activation recovery avoids replay into a mounted replacement (#558)

- A verified background textarea could remain mounted with the full draft but become hidden when another composer appeared.
- The activation recheck selected the new empty textarea, inserted a second copy and left the first draft intact.
- DeepSeek now verifies the visible replacement without rewriting if the old writer merely became hidden; an unconfirmed result keeps manual recovery.
- After the source ownership check, rediscover rather than write to a candidate that changed while waiting. A genuinely detached editor or a clear of the same visible editor keeps the existing one-write recovery.
- Synthetic Chromium and Firefox receiver tests reproduce the duplicate and exercise retained successor, protected draft, detached, same-editor clear and ownership-check transitions. The authenticated empty DeepSeek UI used a textarea named search; its current chat search is a separate modal input. The hidden-mounted race was not observed on the live page, so production frequency remains unknown.

### Keep acknowledged delivery without taking over a different source chat (#271, #272)

- The original #265 ownership fix stopped writes when the source chat changed, but a confirmed DeepSeek paste could still bring its background tab forward after a source switch.
- A fast acknowledgement could also show the usual source backup before final presentation, and its cleanup only knew about the ten-second pending offer.
- Reuse the source URL and departure latch in the existing activation checks; skip optional presentation and window focus when the source leaves, without changing the verified result or making an extra browser lookup.
- Close only the old source backup belonging to that attempt on navigation, without restoring focus or disturbing a newer recovery box.
- Synthetic worker and source-to-destination fixtures reproduce both defects; verify one exact unsent draft, completed receipt, no repeat or late activation, and unchanged fragment/steady controls.
- Preserve the intentional #405 closed-destination behavior. These checks do not establish the frequency of source switches on hosted sites.

### Hidden helper text in empty composers (#182)

- The earlier verification fix (#211) still let hidden helper text block the first paste.
- The installed Firefox extension showed “Your draft is safe” and made zero writes on a local ChatGPT-style editor with only a hidden span.
- The first paste now checks that the rendered editor is empty and the hidden text stays unchanged through focus. Native insertion starts beside the helper.
- A hidden copy of the incoming carry, changed text, visible drafts and inline images still receive draft protection. Recovery checks remain conservative.
- Local Firefox verified one exact visible paste with the helper intact. Moving the carry into a hidden child during verification left Copy Summary available without a second insertion.
- Offline tests exercise Firefox and Chromium command paths. The fixture does not establish how often hosted editors contain these helpers.
- Follow-up #550: discovery previously exhausted helper eligibility even when click/focus retired the editor before a write. Confirmed pre-write refusals now keep the first-write allowance for a replacement; once any native or DOM write may have occurred, hidden content still blocks replay. Synthetic remount cases cover Claude and ChatGPT, Chromium and Firefox, and a native exception after a possible write.
- Follow-up #551: blank rendered whitespace, such as a layout newline, now uses the same hidden-helper rules as empty rendered text. Native selection preserves unchanged helpers, while hidden carries and changed hidden drafts still block insertion. Synthetic Chromium and Firefox command fixtures verify the difference.

### Firefox Gemini line breaks (#184)

- Firefox could report a successful paste while adding blank lines to code and other multiline drafts.
- The installed extension reproduced 15 line breaks from a nine-break summary in stock Quill 2.0.3.
- Quill turned bare HTML breaks into extra blocks. The plain contenteditable fixture missed this normalization.
- Firefox now inserts escaped paragraphs only for Gemini’s Quill editor, preserving intentional empty lines.
- The Firefox smoke check reads Quill’s text model after paste and compares it with the original summary, including a case with code, tabs and Unicode.
- The fixture runs locally and does not verify the hosted Gemini configuration.

## 2026-12-24

- **Reserve the second TokenHarbor key for large transfers (#522).** Smaller chats previously spent both free credentials while ordinary large chats discarded the second.
  A configured primary is the only TokenHarbor key through 350k; an absent primary can still be replaced by the sole configured credential.
  Larger ordinary requests and multipart parts/final merges can advance to the distinct backup only after an eligible operational failure. Both keys share the unchanged 90s ordinary or 75s multipart lane; a full first-attempt timeout leaves no backup time.
  A short, genuine network interruption may get one primary retry inside that lane while preserving time for the backup. Quota, provider waits, input/context and policy refusals never rotate accounts.
  Safe dispatch/failure/completion/skip observations report key slot and clock, without recording transcript or credentials. A backend-only expansion of the existing deadlines would outlive older workers; no clocks or receipt schema changed.
  Controlled fixtures exercise exact boundaries through 3M, 8M parts and signed final consolidation, retries, cancellation, hard failures and exhausted budgets. Live provider timing and the deployed telemetry connection are not established by these checks.

## 2026-12-25

- **Count follow-ups after a transfer (#530).** Replace the proposed ten-message milestone with the highest observed total per transfer, including short continuations and counts above ten.
  Start with the sent context and observe the same open chat for up to 24 hours. Leave unconfirmed sends blank and keep follow-up reports separate from success counts and signed receipts.
  A reload ends observation to avoid retaining chat identifiers. A partial count cannot establish abandonment or summary quality.
  Review of #532 found that an early send could be missed during consent, a sidebar switch could be mistaken for that send, and withdrawal could leave local observation running. Guard those transitions without reading messages before approval.
  A count arriving before its transfer row could be acknowledged without a write. Require a stored total, isolate count retries from receipts and outcomes, and separate count drops from terminal failures.
  Treat these client reports as unverified analytics. Synthetic checks cover consent, matching turns, repeated text, edits, navigation, expiry and delivery retries. Live provider markup remains unverified.

## 2026-12-21

- **Expose tab and paste delays in saved diagnostics.** Local timing marks previously required access to the tester's browser. Existing event lists now distinguish worker receipt, placement, browser creation, reply, handoff and prepared-tab checks without sending tab IDs or chat contents.

- **Defer transfer reporting until the outcome.** Repeated progress updates caused storage and relay work while the browser was opening a tab and pasting.
  The worker now combines progress locally and sends the outcome after success, failure or cancellation. Signed summary receipts stay queued without delaying paste.
  Controlled Brave checks covered reload, source closure and a subsequent successful paste. The effect on intermittent delays under heavy system load is still unknown.

- **Skip repeated tab repairs on worker wake.** In a delayed DeepSeek transfer the source requested a tab after 1 ms. The worker reached preparation at 12.7 seconds and creation completed at 19.8 seconds.
  The original measurements cannot separate worker startup, settings, placement and browser scheduling. Capture completed after 421 ms.
  Worker initialization repeated three script injections per supported open tab, even if the previous worker had just repaired them.
  Successful repairs now set a session flag. Explicit startup and update events still repair tabs, and failed repairs can retry on a later wake.
  A ten-tab worker test showed 30 fewer injections on the second wake. The controlled Brave transfer also verifies the new local timing breakdown.
  This removes a confirmed source of work. The exact attribution of the original delay is unknown.

- **Prioritize the tab request and retry rejected creation.** One transfer recorded about 20 seconds from selection to tab opening. A separate attempt reached paste after unsuccessful preparation.
  The picker sent reporting work first, and a rejected browser create previously fell through to later delivery recovery. The records do not identify the cause of the long browser delay.
  A trusted selection now asks for the background tab before reporting. A rejected native create gets one immediate retry with live source placement.
  Pending creates and missing message replies cannot trigger this retry because they may already own a tab.
  Tests cover delayed creation, a moved source, a changed chat and repeated rejection. Controlled Brave verified background creation and paste with settings refresh pending.
  The intermittent long delay remains unverified on live AI sites.

- **Keep early capture available with long chat sidebars.** A short chat could wait until destination selection to start its history request.
  Generic selectors matched chat links in navigation, pushing the page over the 160-candidate cutoff even though those links were never captured.
  In a controlled Brave run with Claude and 161 sidebar links, the picker stayed open without starting a history read.
  All five sources now apply the same navigation exclusions before counting candidates and before checking turn visibility.
  The browser fixture includes a long sidebar and checks that selection reuses the early request. The long-history cutoff still applies.
  This explains a delayed start only. The reported wrong-chat result remains unverified.

- **Reduce repeated work on transfers.** Selection validates visible history and counts turns in one scan for every ready picker capture. This first reduced short chats from three scans to one, then removed the second scan for chats of 10,000 characters and above. Pending reads still check for edits after completion. Local delivery overlaps a source-tab lookup with the existing draft restoration wait on ChatGPT, Claude and Gemini. The cutoff and exact local text are unchanged.

- **Request the background tab on selection, including after switching chats.** A trusted click could finish a short summary and then cancel without opening a tab in the Desktop test build.
  In Brave, switching chats with `pushState` left the original page in `sender.url` while the browser tab showed the new chat. Comparing those paths rejected a legitimate selection.
  The picker now supplies the click-time URL for a local comparison with the current and pending tab URLs. A later switch still stops the transfer.
  Opening the picker wakes the worker and hints all five origins before layout. Selection requests the tab before card layout even during page startup. The worker still enforces saved pauses.
  A fresh top-frame click can reuse browser placement for the first inactive tab. Recovery and paste still check live tabs.
  The controlled Brave test reproduced the missing tab before the fix and verified a background tab and exact draft afterward. Browser scheduling and page load time remain variable.

- **Refresh emergency settings in the background.** After restoring #441 in #459, we brought over the two settings changes tested on #414.
  A minute alarm could arrive just before the previous check expired and skip renewal. The alarm and picker opening can now refresh up to five seconds early.
  Early renewal alone still left “Checking chat” waiting when the cache was cold, overdue or the server was slow.
  The worker now restores saved controls locally and refreshes them in the background. The picker and paste handler can proceed while a request is pending.
  Existing pauses remain effective through restarts and outages. With no saved settings the extension uses the enabled defaults until it receives an update.
  This accepts a delay in applying newly published stops. A draft already pasted before a stop arrives stays in place.
  Regression coverage holds a settings response through destination creation and paste, checks saved pauses after restart and exercises later updates.

## 2026-12-20

- **Use the Gemini race on the live route after the compatible backend is released.** Flash 3.6 and Gemini 4 Hydrogen now race by default when production reaches Gemini on a chat through 350,000 characters. The free providers stay first, and Flash-Lite remains the fallback only if both fail and funded time and quota allow.
  Legacy extensions receive the same winning summary without the model field that would make them reject their terminal report; the existing signed proof/time still records the real winner.
  New production receipts are explicitly bound to the production endpoint. Preview receipts still wait for their original preview if the worker is switched, including after restart.
  The existing Hydrogen database migration and matching Edge and relay validators must be verified before this routing change goes live. Tests exercise mocked provider work and local receipt processing; no live model availability, quality or speed was measured.

- **Keep an unrelated draft when Escape stops a transfer (#362).** A transfer-created tab used to close based only on its new-chat URL, even after the user typed there.
  Escape still stops delivery immediately on the source or destination, without waiting for a page reply or changing Copy Summary recovery.
  All five destination adapters now check their own document for a usable empty composer and no history, recheck it immediately before requesting native closure, and leave the tab open when unsure.
  No draft text goes to the worker or diagnostics. A tab that loads, navigates, refuses the page close or owns a draft stays available.
  Synthetic transfers cover typed and empty composers on all five destinations, plus later typing, navigation and missing replies. Installed Brave verifies trusted Escape for both empty and typed composers.
- **Keep the source tab active while preparing a summary (#432).** Selecting a destination still starts loading its tab in the background.
  Previously, reaching the last five seconds of an estimate or seeing the final headings in a preview could reveal the destination before a summary arrived.
  Neither signal can switch tabs now. The source handoff keeps showing progress until the complete carry is ready and paste starts.
  Focus happens inside the existing paste flow: editors that need it activate before writing; inactive delivery keeps its normal reveal behavior.
  The synthetic browser checks hold both kinds of summary, then verify one exact draft and no Send. A terminal failure or a cancelled summary does not trigger a late switch.

- **Preview a two-model Gemini race without changing production routing.** An enabled preview starts Gemini 3.6 Flash and Gemini 4 Hydrogen together, each with its own funded reservation. The first complete accepted result cancels the other request and no partial output is shown. Flash-Lite remains a sequential fallback if both fail and quota permits. Both initial requests may still be billed. Google routes regular 3.5 Flash to 3.6, so it would not be independent. Offline tests use fake timing and responses, not live Gemini speed or quality measurements.
  Latest Run distinguishes a cancelled peer from a genuine failure. A preview’s signed receipts now wait for their original configured backend if the extension is switched to production or another preview. Offline restarts verify that a receipt reaches only its issuing preview, including when a failed local queue write requires recovery from active storage.

- **Avoid repeating a complete multiline paste in Claude (#347).** In offline Chromium, a native paste could fill a Claude-style paragraph editor while the extension did not observe its input event.
  The browser rendered extra line breaks around the paragraphs. The old exact-text check missed the complete write and sent a full-text edit request, which the fixture editor appended.
  Count this silent write as complete only when every plain paragraph reconstructs its original line and the complete text is visible. Do not substitute the existing partial-match threshold.
  Keep the normal input/change notifications, automatic retry rules, existing draft protection and the exact Copy Summary.
  The same synthetic picker-to-worker-to-editor path tests one exact draft after the fix, with no Send. It does not establish the cause or frequency of the live Claude report.

- **Keep one paste when a destination closes without a reply (#382).** A browser tab could disappear after receiving the draft but before confirming it to Cap Context.
  Previously the missing tab was treated as proof that the receiver never wrote, so a prepared-tab failure could open a replacement and write again.
  Keep the result unconfirmed when the draft may have been written, and show that the destination closed while preserving the exact summary in the original source’s Copy Context dialog.
  A native rejection proving no receiver got the paste, or a tab already missing before dispatch, still allows the existing one safe replacement; a transient lookup failure is not called a tab closure.
  Synthetic DeepSeek-to-ChatGPT transfers cover a lost reply from the prepared or replacement tab and verify one write, exact manual Copy and no Send. These fixtures do not identify what closed either tab in the user reports.

- The source handoff card now opens from the chosen destination in one short motion instead of traveling from the whole picker with staggered text. Its look, copy action and transfer timing are unchanged. Reduced motion skips the animation.

- Restrict telemetry versions to three numeric manifest components and the published `40` exception. The relay and Edge previously allowed free-form text in version suffixes and rejected `40`.

- **Keep picker motion and Copy feedback responsive.** On a long open chat, optional history warmup did a full rendered-history scan during the picker animation. With 280 synthetic turns at 2× CPU throttling, it took 38–60 ms; the picker now skips just the optional warmup above 160 rendered candidates and still reads the full history on selection.
  The clipboard write already started on the Copy click. The confirmation used to fade in from invisible, so it could look late after copying finished. A confirmed copy now starts visibly and settles with a small movement, without changing clipboard, cancellation, or paste behavior.
  In three offline Chromium checks per speed, after a mocked clipboard resolved, readable confirmation fell from a median 157 ms to 13 ms at normal speed and from 200 ms to 19 ms at 2× throttling. These are synthetic browser timings, not measurements from Windows, live AI pages, or the operating-system clipboard.

- **Keep the picker readable when it reopens quickly.** Pressing Escape and reopening before the close animation finished could leave the first frame invisible. The picker now starts from its normal readable opacity while keeping the same motion and immediate destination selection. An offline Chromium fixture reproduced the blank first frame when reopening about 125 ms after Escape, and verified it was readable after the fix; no live account or provider was used.

- **Keep destination starter buttons separate from messages.** A blank chat can put starter controls inside a scroll wrapper that looks like a message, so skipping the controls themselves was not enough.
  Drop clearly marked starter buttons from that wrapper's copied text, but keep authored turns, sign-in UI and other ambiguous text.
  A turn with native message identity still blocks auto-paste when it repeats the exact words of a welcome label.
  Real history and an unsent draft keep the existing manual copy path; a blank composer receives a single draft.
  Local synthetic destination fixtures cover all five platforms without signing in, sending a message or contacting a provider.

- Preserve code indentation inside expanded, numbered pasted-text card rows in Claude and ChatGPT page capture. Per-row trimming previously flattened indented bodies, and later cleanup also stripped the first line of nested code. Preserve its leading spaces even when the card is the entire user message. The ordinary panel cleanup, card ownership, native JSON capture and destination paste paths are unchanged.

## 2026-12-19

- **Keep document boundaries in generated code examples.** A valid generated summary could contain a two-document YAML example, but the backend removed the literal `---` between its documents as decorative formatting. The formatter now preserves dash-only lines inside matched Markdown fences, including examples nested in list items; separators outside, section checks and the fixed final greeting are unchanged. Verified with synthetic structured output, not a live provider or deployment.
- **Keep full recovery controls reachable in a short window (#249).** At high zoom, the centered panel could place Close above the page and Copy Context below it.
  The summary preview had a minimum height, but the surrounding panel could not scroll.
  Limit the panel to the available viewport height and let its contents scroll when necessary, just as the draft-present variant does.
  Normal windows retain the same dimensions when the contents fit. The summary, clipboard and transfer actions are unchanged.
  The installed-browser regression checks actual pointer targets in a 320 × 180 viewport and an unscrolled 1280 × 720 control using synthetic text.

- **Avoid installing the page scripts twice on a single browser startup.** Overlapping worker and browser initialization still discover all open AI tabs. Each unchanged tab receives one set of scripts, not two; a reload or update still gets a fresh installation, and a partial failure retains its repair opportunity.

- **Ignore welcome labels, not the user's message.** On Claude, Grok and DeepSeek landing pages an actual user turn that mentioned “new chat” was dropped from the check for an empty conversation. With a ready editor this allowed automatic paste beside the message. The same fixture stopped on changing “new” to “different”. The destination check now retains a structurally marked user turn with additional words; standalone labels, greeting controls and ambiguous wrappers keep their prior behavior. The carry remains available for manual copy without modifying the editor.

- **Release the transfer when its source chat changes during an online summary (#298).** A second chat in the same tab could stay locked while the original summary was pending.
  The page noticed the chat change, but the source transfer held its lock until the outstanding summary replied.
  Release that lock on navigation and cancel the old summary waiter while keeping the destination tab open.
  The next chat still requires a destination click. A late reply cannot paste, focus a tab or unlock the next transfer.
  The regression deliberately holds the first reply while starting the second transfer, then delivers both a late success and a late failure in separate runs.

- **Preserve visible line breaks when reading a source chat from the page.** A short handoff could join list items or two lines of code before a summary was ever requested.
  Reading a detached copy lost browser layout and could also include labels hidden on the page.
  Read the visible source turn directly if it has no extension UI or welcome block to exclude.
  Keep the filtered path for turns that require exclusions; native history and destination paste checks are unchanged.
  Chromium fixtures cover lists, paragraphs, explicit line breaks, preformatted code, hidden labels and inline text.

- **Teach the orb once per browser profile.** Clicking the orb, opening its picker from the toolbar or dismissing the first-use tip keeps the same tip from reappearing on another supported AI site. This stores one boolean on this device, never chat text; it does not delay the orb or transfer. Previously dismissed tips on a site stay dismissed there.

- **Do not replay an unconfirmed draft after the destination changes chats (#178).** A conversation change while verifying a paste could leave the full draft in the original tab and trigger a second write in a fresh tab.
  The worker treated a change before editor discovery like a change after a possible write. It now requires an explicit pre-editor stop before retaining the existing fresh-tab recovery.
  If the first editor might hold the carry, keep the existing unconfirmed result and manual copy. Do not open, focus or write to another destination.
  Older or incomplete replies cannot grant a replay. Other destination errors and ordinary pastes are unchanged.
  A synthetic worker/content-script regression covers navigation during verification, navigation before the first editor and an old receiver without proof. No live-site frequency is inferred.

- **Keep a different chat open when Escape cancels a transfer (#171, #289).** A tab ID survives a chat switch, so cancelling could close a saved conversation the user had opened.
  A regression on master reproduced the closure after a switch to another Claude chat.
  The worker now stops delivery immediately and checks current and pending navigation before closing a transfer-created tab.
  A switch observed during the transfer still protects the tab if the user returns to the landing page.
  Claude’s normal redirect to `/new` remains eligible for closure. Typing in the same chat does not prevent closure.
  Worker tests cover those route changes and cancellation without a second paste. They simulate browser events and do not verify live Claude.

- **Avoid freezing the original chat to align an unchanged capture window.** Scrolling through long replies can leave exactly the same messages mounted. Page capture was still aligning every turn against every other turn.
  An equal-length window now checks roles, source IDs and full text in order before taking the existing alignment path. It never assumes that equal counts or matching previews mean identical content.
  When an identified ChatGPT window grows or moves, unique role/ID matches that are already in the same order give the exact existing alignment without a full table. Ambiguous matches still use that table. Empty gaps no longer build a set of every collected message.
  Local Chromium rendered 600 synthetic turns (322,200 characters); one repeat comparison held up the page timer for 361–461 ms before, and under one millisecond after. This is the matching step, not a full transfer timing.
  Tests cover repeated words under different IDs, a growing answer, and moved windows. The collected transcript stays the same; no changes to summarization, navigation or paste.
- After Gemini receives a line-dense handoff, typing a follow-up now appends it instead of replacing the entire draft. A changed focus or selection is left alone.

- **Keep a waiting paste bound to the selected source chat (#168).** Switching from source chat A to B while the destination editor was loading could paste A’s summary anyway, then report a failure.
  The pre-write check now compares the selected source conversation and remembers a departure even if the user returns to A. Changing only the URL fragment or switching browser focus does not cancel.
  If the source changes before writing, keep the existing tabs open and cancel without replaying or sending. If the destination already confirmed the write, Latest Run keeps it completed. A missing acknowledgement is not counted as success.
  A restarted worker that no longer has the original operation asks the source page to confirm the still-pending transfer before writing.
  The simulated picker-to-destination test covered switching before and after writing, leaving and returning, and worker restart with the original or a different source. It checked write counts, source copy UI and private diagnostics.
  At the time of the fix, 1,324 offline tests, three slow tests and ten Firefox code checks passed locally. These checks did not run an installed browser or a live ChatGPT session.

- **Wake an unloaded DeepSeek destination before paste (#180).** An inactive tab could have the right URL while the browser had discarded or frozen its page.
  Ordinary background delivery expects a running script, so it could exhaust its wait without writing.
  When the transfer owns that tab and its summary is ready, select it once and verify its source and exact destination again before dispatch.
  A failed wake or route change leaves the copy fallback; it does not open a replacement or replay. A healthy background tab follows its old path with no added poll.
  Deterministic worker checks cover discarded, frozen, never-wakes, wrong-chat and healthy states, asserting the number of tabs and writes.

- **Keep an inline picker open on resize (#256).** An ordinary window resize was mistaken for a change of composer on recognized ChatGPT, Gemini, Grok and DeepSeek toolbars. The same open picker now adjusts to the pane. A real owner replacement or chat switch still dismisses it; floating and Claude picker behavior is unchanged.

- **Stop rewriting a draft ChatGPT repeatedly clears (#169).** The destination could flash the same carry over and over before copy recovery.
  Its first stability check re-entered editor discovery after every clear, without limiting the number of actual writes.
  A verified clear now permits at most one recovery write to the same safe, blank composer. Another clear returns an unconfirmed result and cannot open a fresh tab.
  Clicking the matching destination Zen Copy Summary stops pending paste efforts before the clipboard call. Merely offering the button leaves automatic paste alone.
  A synthetic transfer regression checks actual writes, the full manual copy, destination count and zero sends. The installed-browser fixture counts trusted native writes for one-time and persistent clears.
  The fixture does not establish how often the live ChatGPT editor clears a draft.

- **Stop when a destination leaves the new chat before paste (#177).** A prepared blank tab could start loading an existing chat during activation. Cap Context could confirm a write to the departing page even though the visible editor ended up empty.
  The first reuse check inspected the pending address, but the last tab read before delivery checked for sign-in only.
  The worker now checks for a known change of destination before dispatch and before retrying a missing receiver. It does not open a replacement tab or write to the old page.
  A known empty-chat redirect can commit before delivery under the existing deadline. Stable tabs do not gain an extra poll.
  The original source chat offers the small Zen Copy Summary notice. A source chat switch prevents copying a stale transfer.
  Controlled worker and content-script tests cover a navigation starting during activation, the normal flow, a landing redirect, and the original source's copy action.

- **Do not require sign-in just because a guest chat has an account link (#181).** On Grok or Gemini, a navigation link could make a slow editor look like a blocked login page.
  The link only offers an account action; it does not say the composer requires one.
  New-chat routes now ignore account links in native navigation when deciding whether sign-in blocks delivery.
  Actual sign-in routes and sign-in controls inside a form or modal retain the normal recovery. The existing paste retry budget is unchanged.
  Synthetic checks distinguish an optional link from a blocking control for both providers, without sending a message or visiting a live site.

- **Prefer ChatGPT’s message box over a separate feedback field (#175).** On a local ChatGPT-style page, a feedback textarea beat the recognized composer and received the entire carry while the destination reported success.
  Both fields were writable: a form, a prompt-like label and its position made the generic field look like the better editor.
  When more than one field is eligible for paste, known ChatGPT composer markers now take priority. With no such marker the existing fallback remains available.
  Destination-handler checks cover an adjacent feedback form, the normal and unmarked composers, and a draft that must not be overwritten or sent.
  The reproduction uses a controlled page; it does not establish how often this layout appears on the live site.

- **Stop resending a summary that Claude repeatedly clears.** A synthetic rich Claude composer discarded each confirmed insert. The transfer made 82 writes across two tabs and left both blank.
  After a verified clear in the same connected composer, recover once in that composer. If that draft disappears again, keep manual copy instead of trying another tab; the later retention check shares the same rewrite budget.
  On local headless Chromium with stock ProseMirror and the production destination handler, repeated clears took 38 writes and about 22 seconds in one page before; after, two writes took about two seconds and Copy Summary kept the exact text.
  A single clear still recovered automatically; normally retained drafts took one write, and typing in the composer preserved the user's edit. No scenario activated Send.
  Separate source/worker/destination checks cover a change to another chat and a second loss during the later retention check. These controlled fixtures do not establish the rate on the live Claude site.

## 2026-12-18

- **Offer a source copy during a slow paste (#234).** After 10 seconds in paste handoff, the original chat offers the ready summary without stopping delivery or moving focus.
  Closing leaves paste running. Clicking the box’s Copy button takes over that pending attempt without closing the destination or erasing a draft that already landed. Clipboard failure retains the full summary for another copy, not another automatic paste. Fast transfers keep their normal backup.

- **Don’t open a destination for the previous source chat (#228).** Switching chats while the worker looked up the source tab could open an unwanted tab.
  Check the existing lookup and source navigation events without delaying a valid click. If a native create is already in flight when canceled, preserve a focused or repurposed tab instead of closing it. No change to normal focus, capture, or paste.

- **Start destination loading without waiting for the source’s settings cache (#217).** A slow page-startup read could delay a valid destination click before its timing mark or tab request, even when the worker already had a current answer.
  Opening the picker now warms the worker’s settings only. Selection asks again, accepts a valid worker reply without waiting for the page’s older cache, and still waits for startup when that reply is missing or malformed.
  DOM-only chats must still show real turns before admission. A saved native chat can begin opening its destination before the diagnostic count of rendered turns.
  The worker still validates transfers, ownership and placement before opening a single inactive tab. The handoff and focus point are unchanged.
  Installed Firefox with synthetic chats reproduced the delay with an injected 800 ms page-startup wait; on the patched path the tab opened without waiting for that read. This measures a reproducible cause, not live-provider performance.

- **Ignore visibly mounted but inert paste targets (#170).** A retired textarea could accept a scripted value change and falsely confirm delivery while the usable composer stayed empty.
  The shared readiness check now excludes an inert editor or ancestor during discovery, retained-input fallback and focus-time checks.
  If focus retires the editor before insertion, look for a usable one; if a write may have landed in an editor that is now inert, never replay it just to verify success.
  The synthetic DeepSeek destination compares self/ancestor inertness with native disabled, an inert-only page and retirement during focus or insertion.
  The installed Brave DeepSeek fixture also contains a visible inert competitor. This is a controlled case, not evidence of the current live site's layout.
  Treat an inactive editor after a possible write or at the delayed recheck as uncertain delivery, not permission to replay into another field.

- **Protect unsent inline images from automatic paste (#172).** An editor with no words can still contain an unsent image; the text-only check could replace it with the carry.
  Check the selected rich editor for a visible inline image before insertion, after focus and during existing recovery paths.
  Preserve the draft and use the existing Copy Summary fallback, just as for a text draft.
  Hidden images, button icons and empty editor placeholders do not count as draft content.
  Synthetic Claude and ChatGPT regressions cover images already present and images restored on focus, and show that normal pastes still land once and stay unsent.
  This is limited to rendered images inside the composer; it does not claim protection for every provider-specific attachment UI.

- **Confirm the current ChatGPT composer after a remount (#163).** A hidden-but-connected editor could still hold the draft and report success while its visible replacement was empty.
  Check the live composer at existing readback, stability and final-focus boundaries. Do not write into an empty replacement to guess whether the first write worked.
  Accept a carry retained in the replacement without a second edit. An empty or unrelated draft keeps Copy Summary available; it does not open another tab.
  A trusted Send control acting on the visible carry retires that transfer’s destination copy notice and skips the optional source backup box.
  Cross-layer synthetic tests cover the empty and retained replacements, unrelated drafts, Send by click and Enter, and untrusted or empty controls without changing the normal wait.
  This reproduces the reported editor state with synthetic chat data, not a claim about the live site.

- **Don't confirm a paste that retained only hidden editor text (#182).** A visible rich message box could look empty while a hidden child still held the inserted carry.
  The rendered reading could be an empty string, but falling back to raw DOM text made the extension report delivery.
  Use the rendered reading for rich-editor verification and the live value for native input fields; the existing draft-protection checks are unchanged.
  If a possible write retained text only in the hidden DOM, stop the current verification or recheck and keep existing Copy Summary recovery. Never issue a second edit or open another tab for that observation.
  Synthetic transfer regressions cover immediate hidden insertion, text hidden during the existing stability wait, and a later visibility recheck. Normal visible paste still uses the same timers and source check.
  Unknown hidden helper content before insertion still takes the conservative draft path. This change does not select a different composer or change what is captured.

- **Restore Copy Summary after a confirmed before-editor DeepSeek reload (#188).** The old DeepSeek page could lose its copy backup while waiting for a message box.
  The original document must confirm it was reloading and revoke a paste that never reached its first editor; a lost reply alone does not establish this.
  The worker offers recovery without the carry, and the new document can claim it only for the same live transfer, exact blank page and existing destination tab.
  Restore the compact copy notice without focusing the tab, restarting a paste or changing the source backup and transfer outcome.
  The cross-layer regression replaces a synthetic DeepSeek page during editor discovery and checks both the ordinary reply and a lost reply with separate release proof.
  Navigation, pending source changes, an existing draft and possible prior writes keep source-only recovery; the live report's navigation cause remains unknown.
  Follow-up (#232): a slow page resource could outlast the three-second copy window even with a usable empty editor already on screen.
  Once the replacement DOM is parsed, the existing guarded copy claim no longer waits for the whole page to finish loading; an existing copy or active notice keeps its place.
  Closing the original destination copy notice revokes the grant for that transfer synchronously. A reload with a lost message cannot undo that choice; an older receiver without a dismissal-aware grant keeps source-only fallback.
  The worker checks immediately for the missing box and allows up to five seconds for the editor to appear, never extending the transfer deadline. A four-second editor mount recovers; a mount after the limit keeps only source copy.
  A synthetic regression holds the load event for four seconds, checks the original source backup and exact destination copy, and rules out a second paste or Send. This does not diagnose the pale flash itself.

- **Report potentially clipped drafts to maintainers only (#162).** The existing paste check tolerates omissions to account for editor formatting; an accepted prefix can miss the ending.
  The first reporting change showed a warning in the destination, toolbar and Latest Run. Keep those surfaces on the existing transfer flow, including when displaying an old local receipt.
  A shorter normalized prefix now adds a fixed observation to the existing private transfer diagnostics when allowed, without including text or changing the transfer outcome.
  The acceptance check, writes, retries, retention and Copy Summary are unchanged; this does not address duplicate text.
  Regressions compare clipped, exact and formatting-only readbacks, preserve the full copy backup and exercise the opt-out and both relay validators.
  Controlled synthetic clipping demonstrates the report only; it does not prove that a live site clipped a draft.
  Follow-up (#207): a quick Send or edit used to skip the private clue. Successful verification now includes the same text-free observation from before that action, without rereading the changed draft or changing the acknowledgement.

- **Keep the destination open on Escape after paste (#174).**
  Pressing Escape after a confirmed paste could close the destination tab and take the unsent draft with it.
  The draft retention monitor still intercepted Escape and sent a transfer cancellation after verification.
  The fix lets Escape reach the destination page once a paste is verified, while keeping the draft retention check active.
  Before verification, Escape still cancels pending paste; the existing copy recovery does not change.
  Worker and content-script tests reproduced the old closure on Claude, Gemini, Grok, and DeepSeek, with ChatGPT as a control. With the fix, the exact unsent draft remained and the retention check finished.
  Installed Firefox also kept one exact unsent draft after an Orb handoff on a synthetic Claude page. The Escape event was simulated in the integration tests; no live provider or physical key was tested.

- **Do not replay a timed-out paste authorization (#195).** When the source check stalls while the transfer is still live, preserve Copy Summary without attempting a second tab or write.

- **Retire stale destination copy dialogs (#167).** The full paste-failure dialog stays usable on the same landing, and closes on a different chat or matching cancellation. A delayed clipboard callback cannot reopen it or copy via native fallback in the wrong chat.

- **Require paste acknowledgements (#164).** A missing, invalid, or lost reply no longer authorizes a destination write or records a completed transfer. Keep the full summary available with the existing unconfirmed copy warning, without retrying the paste.

- **Protect new-chat paste from short existing messages (#166).** The new-chat check could miss a submitted message like “Y” or “OK.” Recognize it as authored history and offer the existing Copy Summary dialog without retrying in a new tab. Generic controls and zero-state UI still do not count; blank destinations still receive one unsent draft.

- **Ignore Gemini’s welcome banners and disclaimers during message detection (#161).** An empty landing page could be rejected before paste when its history scroller inherited an assistant role.
  The signed-out page has dedicated banner and disclaimer containers beside its main zero-state card; they were empty when observed.
  A synthetic browser fixture populated those native containers and reproduced a rejection in both the prepared and replacement tabs.
  Exclude only those zero-state subtrees, even when a surrounding history scroller matches a message selector.
  An installed Firefox fixture verifies one exact unsent draft on the prepared tab; separate tests still block real turns beside those containers. This does not identify a historical production failure.

- **Avoid a second edit request after a confirmed native paste.** A single paste could fill the same composer twice if it handled the full-text synthetic `beforeinput` sent after the native write.
  Check for the browser's own input event in the same composer and a successful readback before omitting only that extra event.
  Claude’s native text command can complete silently. A complete visible readback there also suppresses the extra edit request (#273).
  The original exact comparison missed a complete multiline carry when Windows CRLF line endings rendered as LF. Match only that conversion, never partial words, punctuation differences or general whitespace normalization.
  Keep the existing `input` and `change` notifications, no-write fallbacks, ownership checks and the original Copy Summary.
  In a synthetic Chromium-style worker-to-Claude flow, the CRLF mismatch produced two copies from one transfer. The same controlled editor now retains a single complete multiline draft without Send; the real-site frequency is unknown.
  The offline regression uses both native command paths across the five adapters and exercises the silent fallback notifications. An installed Firefox fixture reproduces one unsent draft with the fix; the live site that triggered the report is unverified.

- **Do not wait for the local remote-settings cache before a paste (#179).** A synthetic DeepSeek transfer timed out without reaching its editor when a local settings save stalled after an allow was already validated.
  The worker now acts on the in-memory decision immediately and keeps one ordered cache writer, saving only the most recent waiting snapshot.
  A newer paste pause is enforced by the existing worker authorization even if the destination page is still waiting for its settings notification.
  Existing pages ask the worker for the live decision after a cache notification, so an older delayed save cannot lift a pause already received.
  Regressions hold, fail and release cache writes, check paste expiry and pause, and verify durable restart behavior. The reproduction does not measure how often browser storage stalls in production.

## 2026-12-17

- **Preserved the TokenHarbor opt-out for 2–3M chats.** Moving these chats to one request had bypassed the runtime opt-out because ordinary requests use the model catalog.
  The new band now excludes TokenHarbor when the operator turns it off, even if a key remains configured.
  Smaller ordinary summaries and multipart requests are unchanged. Offline fixtures exercise both an unavailable NVIDIA route and a pre-answer failure without making any live provider calls.

- **Windows-safe recovery-event migration.** Applying `20261217000100_preserve_older_stage_recovery_events.sql` from a Windows checkout failed its precondition because the multi-line anchor kept CRLF line endings while the live function was normalized to LF. Strip CR from both dollar-quoted snippets so matching works on Windows and Linux. The local database replay now feeds this migration CRLF input so Linux CI covers the Windows case. No table or row data is changed by the fix; it only corrects the migration source before it is applied.

- **Transfer up to 8M captured characters (#85).** Keep existing routes through 4M. Above that, split into parts of up to 2M, verify every receipt in order and send one merged handoff. Byte-heavy text may need smaller parts. If the transfer cannot fit or a part fails after retries, offer the full transcript for manual copy rather than pasting a partial result.

- **Recover a stalled Brave launch in CI.** On #74 the 4M fixture timed out before DevTools was ready, with no transfer requests or reports.
  The identical commit passed on rerun. The reason Brave failed to publish its port remains unknown.
  The shared launcher now stops a stalled process, confirms exit and tries once more with a separate profile so a late port file cannot be reused.
  A second failure still fails the check. Tests never restart after the browser publishes its port, and the overall fixture deadline stays fixed.
  Simulated launches cover stale ports, repeated timeouts and missing executables. All five 4M scenarios passed in isolated Brave windows.

## 2026-12-16

- **Larger single summaries and fewer parallel parts.** Use one summary request through 2M characters when the payload fits, then dispatch up to 500k characters per part through 4M. Keep OpenRouter reasoning disabled. In synthetic tests, one request finished faster through 2M, and 500k parts beat 250k at 3.5M under test-key pacing. These runs do not guarantee production latency or accuracy.
  Give the final merge 16,000 output tokens instead of 10,000. Keep rejecting truncated answers. The benchmark reported a cut-off merge but did not identify the production cap as its cause.
  Preserve multipart compatibility above 1M for older clients and byte-heavy chats. Raise only the existing provider failure input-count validator to 2M in SQL and Edge.

- **Routine PR auto-merge.** #71 passed required checks but stayed open because the agent stopped after creating it. The shared CLI command now opens a PR and verifies squash auto-merge in one step. Sensitive changes retain their separate review process.

- **Reviewer findings become GitHub issues.** OpenCode and CodeRabbit now open one issue per finding, including P3/Trivial and Info notes, with titles ending "(by OpenCode)" or "(by CodeRabbit)" and an "Opened automatically by ..." footer like Instinct. OpenCode findings are published by a workflow triggered by review completion from the trusted default branch, and a second workflow checks out the PR base commit to handle CodeRabbit reviews because its repository config cannot create issues automatically. Both workflows sweep every review on the PR, read all API pages, use real PR links, and dedupe repo-wide with line-number-insensitive finding identities verified against automation-authored issues. Clean reviews never open an issue, existing markers in user-authored issues or PRs are ignored, and both reviewers remain advisory with unchanged merge gates.

- **Restored finding delivery after #54.** The bot comment on #54 did not trigger another workflow. Review completion now triggers publication even after a merge, using the PR number in the run name when GitHub drops its PR association. Accept plain priority paragraphs like #38, recognize both older marker formats and serialize publication per reviewer across PRs. Verify the fallback against the review run link. Reconstruct older OpenCode findings from the original bullet to distinguish same-line reports and compare old CodeRabbit hashes using the original PR. Both publishers allow manual replay from master.

- **Keep a slow primary summary running when the backup starts.** A 323,660-character transfer lost an active answer at 45 seconds. The default ordinary chain now starts DeepSeek then and lets the first complete accepted answer win within the original 90-second free window. Early failures still advance immediately. Overlapping requests can consume both providers’ quotas.

- **Preserved useful output during the 45-second overlap (#42, #43).** A failed peer could leave a useful token-limited response as the sole answer.
  The overlap treated that response as a failure even after the peer stopped, needlessly calling a funded provider.
  Keep the first useful limited answer in reserve while complete answers still have priority. Large-chat validation stays unchanged.
  Request setup now counts against the deadline, and starting the muted backup leaves the existing preview intact.
  Timing includes a cancelled second TokenHarbor key as well as the first key.
  Simulated streams reproduced the losses, timing undercount and deadline drift. They verify recovery in both arrival orders and when both answers reach their limits.

- **Launch all large-chat parts together.** A 3,903,674-character transfer peaked at three overlapping requests. The repository already allowed eight.
  The extension now dispatches up to 16 parts together and the large endpoint admits 16 per warm instance. Ordinary capacity and rate limits stay unchanged.
  Each part can race two providers, so provider quotas and connection limits still affect completion time. Tests cover dispatch, ordered merge, cancellation and capacity isolation.

- **ChatGPT personal agents.** A populated `/dots/` thread could show “Chat is empty” because its transcript is unsupported. The orb and toolbar now explain that limitation before transfer. The Brave regression visits an agent route and returns to a regular ChatGPT chat.

- **Gemini missed real messages mentioning welcome prompts.** While investigating #29 and #30, we reproduced a false empty chat on the page capture path.
  The filter discarded short messages containing labels like “new chat” anywhere in a sentence.
  Gemini now ignores standalone prompts and retains sentences mentioning them.
  Regression coverage checks both cases alongside the existing welcome screen and paste safeguards.
  The reports do not establish whether this caused either transfer failure.

## 2026-12-15

- **Gemini welcome text in history wrappers ([#24](https://github.com/spidey889/context-generator/issues/24)).** Both tabs reported one message before insertion.
  In Brave, Gemini’s markdown styling made the entire history scroller a candidate, including its welcome text.
  The unmodified signed-out page allowed paste. Adding a Gemini accessibility label to the scroller reproduced the rejection because it supplied an assistant role.
  Remove native welcome subtrees from candidate copies while preserving surrounding history and draft checks.
  The browser regression exercises the labeled wrapper. Production diagnostics do not identify the original matched element.

- **Second PR reviewer.** Added OpenCode alongside CodeRabbit for an independent review with the free DeepSeek model. Offline checks remain the only merge gate.

- **Faster picker opening.** Show the choices at full opacity on the first paint and shorten the orb response. Previously the picker waited for an animation frame before starting its fade.

- **Continue on the same platform.** Uninstall feedback highlighted missing DeepSeek-to-DeepSeek transfers. Added a full-width New chat row above the four other providers and covered the new path in the DeepSeek browser check.

- **Keep reviews running after merge.** CodeRabbit cancelled the second review on #17 when the PR closed. Disabled cancellation, requested P0 to P3 priorities and a clean verdict, and reserved waiting for sensitive changes.

- **Kept CodeRabbit advisory.** The first review on [#17](https://github.com/spidey889/context-generator/pull/17) took over five minutes. Removed the experimental wait so Offline checks remain the only required checks.

- **Required PRs for every change.** Temporary verification branches tested commits but left no PR record. [#13](https://github.com/spidey889/context-generator/pull/13) documented strict Offline checks, squash auto-merge without reviewer approval and verification of the separate `master` run. Protection applies to administrators too.
- **Fixed an intermittent Brave check.**
  [#12](https://github.com/spidey889/context-generator/pull/12) passed before merge, then the master run sampled the capture bar at 4% and 99.99%.
  Local frame gaps exceeded 350 ms during a 100 ms sweep.
  The fixture now checks actual transition keyframes, duration and final width across a measured stall.
  Two isolated Brave runs and the merged CI run passed. Stage order and product timing stayed intact.
- **Corrected ChatGPT message detection.** “How do I start a new chat?” was mistaken for welcome text. Match standalone prompts only. The logs do not establish that this caused the December 13–14 empty-chat reports.

## 2026-12-14

- **Changed the default model and updated our privacy disclosure.** Dots returned repeated 404s. NVIDIA Nemotron replaced it for ordinary summaries. The free route rejected ordinary requests under the old collection restrictions. We published the [retention and training disclosure](PRIVACY.md) before enabling the NVIDIA exception across both endpoints. This superseded the brief per-request opt-in. Other OpenRouter models kept their collection restrictions.
- **Kept useful work when large chats fail.** One exhausted part used to force a full manual copy. Up to one quarter of parts can now retain their exact original text alongside successful summaries, in order. A mixed result has no signed final merge. Eight parallel workers reduced sixteen parts from six rounds to two, with separate capacity for ordinary chats.
- **Preserved rate limits.** OpenRouter 429 plus TokenHarbor 403 became a generic 502 and retried within seconds. Return the quota wait in the stream result even after HTTP 200 headers. This changed retry timing. The provider’s reason for the 403 remained unknown.
- **Retried unavailable DeepSeek history.** Two transfers spent about 26 minutes scrolling. An HTTP 200 with unavailable history bypassed retry. Retry that condition once before page capture. Malformed history still follows its own checks.
- **Accepted empty ChatGPT continuation markers.** Blank strings and empty objects blocked complete conversations. Populated markers and independent evidence of missing history still stop the read.
- **Recovered ChatGPT reloads.** A reload before editor discovery can resume once in the same tab only if the departing page confirms it never started a write. A lost reply remains ambiguous.
- **Preserved Gemini line breaks.**
  Two 404,988-character transfers stalled at insertion. Production logs did not record the line count.
  At the same text size, 146 lines passed while 9,000 short lines stalled native insertion in Brave.
  Escaped HTML was faster but lost line breaks. A local Quill check preserved the full plain text and a subsequent edit.
  Use guarded plain text for Quill with at least 4,096 line feeds. Keep the original deadline and verification.

## 2026-11-04

- **Recovered Chrome updates after numeric version 40 was published.** The store rejected the lower `1.4.x` sequence. [The repair](https://github.com/spidey889/context-generator/commit/43d5c22) paired numeric `40.0.1` with display label `1.4.44`. Future builds must increase the numeric version independently. The temporary CI exception for this release ended.
- **Centralized model changes.** The [catalog](config/summary-models.json) now drives worker, validator, diagnostic and receipt labels. Keep retired IDs readable and add SQL allowances for new ones. Earlier client and database mismatches could hide successful work.

## 2026-11-02

- **Allowed separate OpenRouter credentials by workload.** Ordinary summaries gained an optional main-account key with the original key as the configuration default. Large parts and final merges kept their existing key. The split did not add error-driven key rotation.

## 2026-11-01

- **Added [emergency controls](docs/emergency-controls.md).** A broken site integration can be paused independently of a store release. Cached stops survive malformed replies, outages and restarts. A first install with no valid settings starts enabled.
- **Moved [user notices](docs/user-notices.md) to Supabase.** Operators can target an existing installation without deploying a JSON file. Preserving message hashes and local history prevented repeat delivery. Later reporting distinguishes explicit dismissal from expiry.
- **Retried only failed DeepSeek files.** A capture hit 429s and skipped 33 files. Retry failed downloads once alongside remaining files, keeping the original history and healthy bodies. A slow 93-file case joined regular Brave coverage.

## 2026-10-31

### Large chat reliability

- **October 29 · Introduced the 4M route.** A single request could exceed upload or context limits. [PR #10](https://github.com/spidey889/context-generator/pull/10) split verified history into ordered parts. Signed receipts protect coverage before a final merge. The live backend, Edge validators and SQL model allowances had to support the route before the extension could rely on it.
- **October 30 · Replaced sequential provider waits.** Dense 500k-character input timed out while prose of the same size finished. The original 45-second primary window also squeezed the backup. We moved to 260k parts and [raced both free routes](https://github.com/spidey889/context-generator/commit/50c9139) inside 75 seconds. TokenHarbor quota errors later gained one distinct backup key.
- **Separated worker interruptions from provider failures.**
  Brave reproduced a closed message channel before any HTTP request.
  Yield between part preparations and acknowledge provider start immediately.
  A later body disconnect needs a bounded retry of the affected request.
  Retain completed parts and record per-part checkpoints.
- **Kept diagnostics safe to deploy.** A helper under `api/` became a thirteenth Vercel function and exceeded the deployment limit. Move shared helpers outside the endpoint directory. Record bounded failure categories and timings without upstream response bodies.

## 2026-10-30

- **Protected drafts across focus changes.** Claude restored a draft on retry focus. ChatGPT moved focus to search, where a document-wide selection could overwrite the query. Revalidate the intended editor and its contents before every recovery write.
- **Stopped reporting successful pastes as failures.** Sending immediately can clear the editor and change routes. Once insertion is verified, delayed source checks and optional DeepSeek activation must not reverse success. Gemini’s delayed retention check stays local.

## 2026-10-29

- **Fixed extension startup.**
  An ignored preview-only import prevented Chromium from starting the production worker even inside `try/catch`.
  VM tests only checked whether JavaScript caught the import error. Chromium resolved dependencies before execution.
  The preview helper now creates its dependency before adding the import and removes that import when restoring production.
  Verify startup from an installed build without local preview files.
- **Kept Latest Run current under storage pressure.** A rejected write left the preceding transfer visible. Fall back to the current receipt without the oversized transcript.
- **Separated Firefox packaging and consent.** The [Firefox build](docs/firefox-release-1.4.36.md) added optional diagnostic consent, including telemetry embedded in summary requests. Revocation stops pending reports. Private windows were excluded because Latest Run stores chat text locally.

## 2026-10-28

- **Preserved paste evidence when replies disappear.** A timed-out handoff lost every observation because diagnostics travelled with the final reply. Record receipt, editor readiness, insertion and verification separately. Bind checkpoints to the dispatched tab and source. A later manual copy cannot prove automatic delivery.
- **Kept short replies during scrolling.** Dropping verified one- and two-character turns lost real answers. Capture and scroll settling now use the same turn set. Initial empty-chat detection kept its separate threshold.

## 2026-10-13 to 2026-10-27

- **Retired unavailable models without losing attribution.** Ling (Space Bunny 2) gave way to Dots on OpenRouter. Repeated Haiku 404s led to DeepSeek on TokenHarbor. Preserve old labels for historical receipts even after active routes disappear.

- **Stopped silent truncation.** An oversized DeepSeek chat fell back to a much smaller visible subset. Hard size failures now stop capture. A separate native size check can also stop an oversized DOM attempt without substituting its text. The 32 MB native history allowance accommodates metadata and unused branches.
- **Preserved readable history.** Validate the selected chain so malformed unused branches cannot discard a good chat. Keep readable turns when a supported file fails. DeepSeek → ChatGPT can request oversized originals separately. Quote filenames as data and keep them out of telemetry.
- **Reduced unnecessary scrolling.** Retry temporary native failures once before eligible scrolling. Slow DOM capture gained a renewable allowance recorded with the active report so a worker restart would not expire it early.
- **Corrected Gemini’s empty destination check.** Native welcome text appeared in message-shaped wrappers. Exclude the welcome boundary while preserving real messages. Prefer a reproduction from the actual page when changing selectors.
- **Split website ownership.** The homepage and finished media moved to `context-generator-website`. Privacy, analysis, backend and extension code stayed here. Preserve redirects, analysis bridge access and legacy Pages compatibility.

## 2026-10-01 to 2026-10-12

- **Made retries depend on delivery evidence.** A timeout can follow successful insertion. Never resend solely because a live tab lost its reply. A confirmed missing tab permits one fresh destination with the prepared carry. Losing the source cancels work.
- **Moved native capture into the picker.** Prefetch saved history in source memory. Invalidate stale reads on navigation or changes. Summarization, destination preparation and reporting still wait for a selection.
- **Kept one authoritative result.** Streaming previews can change on fallback. Only a complete final result can reach the destination. Prompt experiments favored preserving decisions, failed approaches and unresolved work over rigid headings and word counts.

### Counting and privacy

- **Separated attempts, summaries and delivery.** Client claims cannot authenticate remote work. Signed receipts established completion and serving model. A verified summary can count even when paste fails. Later successful local carries gained separate counting rules without retroactively authenticating older attempts.
- **Preserved historical accounting.** A users-only reset retained transfer history. Daily counters use India calendar days and exclude `no_conversation` from failed-attempt counts. Replaying migrations must preserve the cutoff and first terminal outcome. Keep applied SQL intact for [restore and replay](supabase/README.md).
- **Bounded funded work.** Shared reservations precede paid Gemini and Mistral attempts, including retries. Disconnects cancel unused work. The extension’s public client marker cannot protect provider spend.

## Earlier milestones

- **September 2026** — Virtualized pages hid older turns. Fresh native history became the default across five sites. Composer placement moved to site-specific adapters to survive remounts and layout changes.
- **June–July 2026** — The Claude-to-ChatGPT relay expanded to five destinations and a Vercel backend. Automatic submission gave way to a reviewable draft. Role-verified capture replaced broad page scraping. Latest Run kept the last receipt locally.
- **April–May 2026** — The project began as a downloadable skill. Its historical instructions do not define the extension’s runtime prompt.

## Looking further back

[History before this edit](https://github.com/spidey889/context-generator/blob/b91a0c52f1528aaad8bef72af813b0cb1085551e/CHANGELOG.md) · [History before the October consolidation](https://github.com/spidey889/context-generator/blob/9b663fdfbe98204803ec5526f91be2c01c61d62e/CHANGELOG.md)

Follow [the documentation rules](AGENTS.md#documentation). Combine follow-ups with the original decision. Keep the trigger, the outcome and any constraint a future change could accidentally undo. Leave command output, routine bumps and implementation steps in Git.
