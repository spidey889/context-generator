# Personal PostHog transfer test

Use only with your own chats in the existing unpacked Brave extension. Anyone with replay access in US PostHog project 350534 may see **pasted context**, including private information. Do not distribute an enabled checkout.

## Setup

Run from the repository root with the authenticated project owner's `hog` CLI and Node 22 or newer.

```powershell
npm ci --prefix scripts/transfer-replay --ignore-scripts
npm run enable --prefix scripts/transfer-replay
```

Reload the existing extension in Brave. No reinstall is needed. Setup writes two ignored assets alongside the extension and temporarily changes only the script entries in `extension/manifest.json`. It preserves the directory, name, ID, storage and permissions. The generated worker contains the public project token, never the CLI login credential.

To stop, run `npm run disable --prefix scripts/transfer-replay` and reload the extension. Do this before committing manifest edits, packaging or switching branches. Disabling does not delete existing replays.

On each trusted orb click, the test records the picker and transfer UI. Select a destination normally. Only the new tab created for that transfer can claim its replay session. The destination records when visible. The worker sends rrweb snapshots to the project's US ingestion endpoint using the public project token. The CLI login credential never goes into the extension.

- Playback is a simplified DOM view. It includes extension notices and can expose the pasted text when the editor matches it, even before verification. Rich editors may split or transform text and display a partial or empty field.
- The observer marks the initial send as zero. Later sends appear as count markers. The recorder does not need the text of follow-ups. It stops at five observed follow-ups, explicit dismissal, failed paste, observation ending, page exit, hiding a recording tab or ten minutes per page. A background destination starts only when shown.
- User navigation, browser sleep, worker restarts, oversized snapshots or blocked requests can leave gaps. There is no durable replay queue. The normal extension's follow-up analytics run independently.
- The session does not include desktop video, other tabs or a source transcript. It does not establish whether a provider accepted a message or whether the summary was correct.

## Verify

`npm test --prefix scripts/transfer-replay` runs an isolated Brave fixture, intercepts uploads and replays both windows. `npm test --prefix scripts/transfer-replay -- --live` sends the generated fixture to the project and prints its session ID. Check the project for ingestion. Neither smoke test accesses your browser profile.

`node --test test/transfer-replay.test.js test/extension-packaging.test.js` checks the worker and packaging without a browser or a project key.
