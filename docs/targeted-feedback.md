# Targeted feedback

A question can be sent to specific existing installation numbers without a release, a new dashboard or a new automatic trigger. Use private operator database access only. Create the question and recipient assignments together in one statement, for example:

```sql
with question as (
  insert into public.feedback_questions (question, options, allow_text)
  values ('What could we improve?', array['Summary quality', 'Pasting the summary', 'Something else'], true)
  returning id
)
insert into public.feedback_replies (question_id, user_no)
select question.id, recipient.user_no
from question cross join (values (42::bigint), (49::bigint)) as recipient(user_no)
returning question_id, user_no, state;
```

Replace the sample text and numbers before running. An unknown user number fails the whole statement. An operator may add more assignments for the same immutable question later using its ID. A repeat assignment fails (or use `on conflict do nothing` to keep the existing state). Create a new question rather than editing a sent one. A question can have up to six plain-text choices, each up to 500 UTF-16 units, and optionally accept a typed answer up to 1,000 units. Question length is at most 1,000 units. Empty choices are allowed only for a text-only form. Do not solicit chat content or sensitive information.

See completed replies and queued assignments in the private feedback_replies table; pending means no explicit response yet, not that the question was shown. Answered rows contain a zero-based option index and/or the optional text. Skipped rows contain neither. The first response wins, and identical retries acknowledge the original database commit. Keep these tables private; ordinary clients cannot enumerate user numbers, questions or answers. The existing relay maps the installation UUID to its user number and only returns that user's oldest pending question. This is pseudonymous installation identity, not account authentication.

Delivery checks reuse the visible supported-chat/composer gate from notices. The worker does not check on every message. It shares a one-minute refresh interval across tabs. The active card is reserved only in extension storage, not consumed on the server; leaving or closing a tab without submitting preserves the queued assignment. Questions wait behind the transfer UI and existing feedback/notices; an offline recipient can receive the question on returning. Showing the question does not mark it answered. The compact Zen notice uses one wrapping radio list, an optional typing field, explicit Submit and Skip, and a short slide/fade respecting reduced motion. The worker saves the explicitly chosen reply locally before dismissing, then retries it without re-displaying the question. Only the server's accepted reply ends the assignment. No chat text is collected, and raw question and response text never appears in application logs. The same optional diagnostics consent used for notices gates this path.

The backend rewrite shares the existing telemetry function; it does not increase the Vercel function count. Runtime logs under `cap_context_user_feedback` use fixed `stage` (`extension`, `vercel`, or `supabase`) and `reason` codes. The extension distinguishes local operations, display availability, rejected/rate-limited requests and unknown fetch failures without guessing which backend failed. Supabase reasons distinguish configuration, RPC error, timeout and invalid response; Vercel reasons distinguish request validation, upstream transport, rate limiting and configuration. No new tracking table is needed.

## Rollout

1. Use the existing, pre-change encrypted application backup command and confirm it restores before applying the additive migration. The new backup command includes the two new tables after migration.
2. Apply the one targeted feedback migration, then deploy the matching private Edge function and Vercel relay.
3. Verify existing notice/rating/transfer compatibility, then release the extension. Do not send to real users until the new version is available.

Old extensions ignore the new route and tables. Older Edge versions cause a retryable failure on the new route; they do not acknowledge a saved reply. Keep the two additive tables on rollback, so queued questions/replies are not discarded. Backups made before this feature remain restorable; newer ones include both tables and must restore the parent users/questions before assignments.
