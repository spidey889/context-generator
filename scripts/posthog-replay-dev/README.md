# Local-only actual CapContext PostHog test

This is **not a fake chat fixture and not a separate extension installation**.
The test uses your existing unpacked CapContext folder and ordinary transfer
workflow. The generated local manifest points at a worker with three narrow
hooks; the production source files, backend, and existing browser identity
remain intact. PostHog's own bundled rrweb implementation records the selected
actual page's DOM. The extension-owned uploader forwards the sanitized native
replay events to your own test project.

## Start

1. From the repository root, run `npm run dev:posthog-test`. Open
   `brave://extensions` and press **Reload** on your existing unpacked
   CapContext. Do not remove it, load another path, or make a new profile.
2. Open that same extension's Details → Extension options. Enter the public
   project token (`phc_…`) and region of **your own PostHog test project**, with
   Session Replay enabled there. Confirm the dummy-chat test and Arm. Leave
   the Options tab open. The token is kept only in page memory; never use a
   personal or secret API key.
3. Open your own fresh synthetic/dummy AI chat in the same profile. Right-click
   the page and choose **Start CapContext replay (my dummy chat only)**.
   Use CapContext normally for one transfer. If checked in Options, the exact
   new destination you pick via CapContext's transfer picker is also recorded,
   including its initial background preparation. No other tabs are selected.
4. Right-click and Stop, or Stop from Options, then inspect Session Replay in
   your test project. A session can have the two separately recorded tabs.
   A destination that leaves its approved new-chat URL is stopped deliberately,
   as is a changed/closed source, another destination, or a three-minute
   limit. No unattended recording.

This is actual rrweb DOM replay, not literal screen/video pixels. It preserves
the chosen dummy conversation's visible message text, recognised dummy chat composer, and DOM interaction.
Unrelated sidebar/account/navigation text and non-chat input values, media, raw DOM
attributes, URLs and credentials are excluded; some style fidelity may be
reduced. Real computed layout values are included from a strict safe CSS
property/value list. Network and console recordings aren't installed.
No replay capture for actual users; this is exclusively a developer self-test.
The SDK uploader in the extension's own page does not receive raw third-party
DOM, but only reconstructed allowlisted replay events from the armed documents.

The normal transfer still uses your normal CapContext backend/user identity.
Only replay events go to your separately chosen PostHog test project. The
ordinary extension behavior and its telemetry stay unchanged.

## Finish and restore

Run `npm run dev:posthog-test:off`, then Reload the same CapContext.
The utility restores the original manifest exactly and removes the ignored
overlay, without resetting the profile or storage. It refuses to overwrite
manifest edits made while activated. Release/Firefox/feedback-test packaging
and the regular CI guard reject an active replay overlay. Do not ship it.

## Checks

The focused release/scope checks are:
`node --test test/local-replay-release-guard.test.js scripts/posthog-replay-dev/worker.test.cjs`

To exercise the genuine rrweb recorder and real SDK ingestion envelope with
all vendor network requests intercepted, use
`node scripts/posthog-replay-dev/browser-smoke.cjs` with Chromium and Playwright
available (set `CHROMIUM_PATH` and `PLAYWRIGHT_MODULE` if necessary).
This uses a controlled dummy DOM **only for the automated privacy regression
test**, not for the developer transfer. It verifies readable dummy messages
and mutations, while rejecting private sidebar, title, input, attribute and
URL canaries at both the local recorder and mocked ingestion boundaries.
A real project and unpacked Brave still require the owner's local test.
