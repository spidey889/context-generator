# Reusable feedback test profile

Use this only for a dedicated Brave/Chromium test profile. It exercises real first-use eligibility on the production service without altering the regular installation or relaxing server rules.

1. From the current checkout run `npm run dev:feedback-test`.
2. In the dedicated profile, disable the ordinary CapContext extension (leave your regular profile alone). Load unpacked from `dist/feedback-test` once. Keep the same directory and profile for future tests.
3. Open the test extension's **Extension options** from `brave://extensions`. Close all supported AI tabs in that profile and wait for any queued reports to finish.
4. Click **Reset feedback test** and confirm. The button refuses a packaged build, pending outbox, active transfers, pending feedback checks, open AI tabs or disabled telemetry. Do not clear storage or force the reset.
5. Open an AI chat, do one transfer, then send ten follow-ups. The backend must still approve the first success and the extension must count real messages to display feedback.

Each reset rotates only the generated unpacked build's install UUID and resets its local one-time feedback state. Cookies, browser sign-ins, extension settings, queued reports, and earlier production records are preserved. The next transfer is a new **test** installation in analytics: keep track of its user number and exclude it from organic retention/feedback metrics, rather than deleting records.

After pulling new source, run the same preparation command and reload the test extension in the same directory. That updates its code while retaining its test-build storage. The Store and Firefox release sources remain in `extension/`; never package `dist/feedback-test` or distribute the test build.
