# Local CapContext Replay Lab (not a release)

This experiment makes an unpacked **copy of current CapContext** with one extra
Options page. The page simulates an AI conversation and transfer interactions
using fixed dummy content. No recorder is added to CapContext's ordinary
content scripts, actual AI sites, or background worker. The original extension,
its installation identity, and existing backend are unchanged.

1. From the repository root run `npm run dev:posthog-test`.
2. In Brave, open `brave://extensions`. Enable Developer mode. Temporarily
   disable your ordinary CapContext (do not remove it), then Load unpacked
   `dist/posthog-replay-test`. No new Brave profile is required.
3. Open the developer test extension's Details → Extension options. This opens
   the synthetic Replay Lab, not a real chat.
4. In a separate PostHog test project, enable Session Replay. Enter its **public
   project token** (`phc_…`) and region into the Lab. Click Start test recording.
   Try the fixed transfer/send buttons; then Stop recording. Open Session Replay
   in that project. Reload the Lab to run another test.

The generated copy has a different extension ID by design. **The synthetic
fixture does not use user 1, the Supabase database, or the summary backend.**
If you use the copy for normal transfers separately, its regular extension code
still uses the existing backend and a separate install identity. To finish the
experiment, remove only the generated test extension and re-enable your
original one, keeping your browser profile and user 1.

## Safety and scope

- Local test only; do not upload this unpacked developer build to any store or
  publish it as the normal extension. The regular `extension/` tree is unchanged.
- The bundled recorder runs only in the fixture's extension-owned Options page,
  after the explicit Start click. A project token is held only for that page;
  it is removed from the DOM before recording. Do not paste a personal/secret
  API key.
- The demo conversation's public sample lines are deliberately readable; fake
  sensitive text/metadata/input are blocked before capture. The page accepts
  no free-text chat input. The recorder is not allowed on actual AI documents.
- No autocapture, other pageview tracking, network/console replay capture or
  profile creation. Browser replay needs newly generated test-session
  identifiers and standard request metadata; no CapContext user/install IDs,
  real chat URLs or conversation data are supplied. The synthetic URL label
  replaces the recorded fixture URL.
- The pinned SDK is built from npm and the fixture blocks remote executable code.
  No external requests occur until an explicit Start with a test project token;
  test project config and recordings are sent only to the selected PostHog
  region. The original extension's existing network behavior is unaffected.
- A second guard passes only inspectable replay DOM events, drops unexpected
  payload formats, and refuses any recording chunk that contains a known dummy
  private-data canary. This is deliberately not a general sanitizer for real
  user chat pages. Nothing here authorizes production collection.

## Checks

`node --test scripts/posthog-replay-test/guard.test.cjs` after the generated build
checks the replay guard and unchanged release code. The browser smoke test
(`node scripts/posthog-replay-test/browser-smoke.cjs` with Playwright and Chromium
installed; set `CHROMIUM_PATH` / `PLAYWRIGHT_MODULE` if needed) intercepts all
remote requests, including the recorder's requests; it requires no project
token and makes no vendor calls. For Chromium headless-shell installations
without extension support, `HEADLESS_MODULE` selects an isolated loopback-only
fixture test built into memory (not the distribution folder).
