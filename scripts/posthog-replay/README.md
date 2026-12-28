# Command-free CapContext owner replay experiment

This is the normal unpacked extension folder, not an overlay, fork, demo or new
profile. Sync this PR, then Reload the existing CapContext in Brave. Do not
remove/reinstall it. The extension name, path, manifest identity, storage and
CapContext backend are unchanged.

One-time for your own dummy transfer: open its extension Options, enter your
own PostHog **test project** public token and region, read/confirm the notice
and select Arm next transfer; grant PostHog's optional host permission. Leave
Options open. Use the normal CapContext orb on a fresh conversation of
synthetic content. Only the actual newly created destination tab can record.
The browser extension action shows REC; Stop in Options to end recording. The chat page has no recording overlay. PostHog's
native DOM recorder sends actual visible dummy chat messages and composer
through its bundled SDK. No desktop pixels, sidebar/account text, unrelated
inputs, private attributes, URL strings, network or console logs are sent.
This is the owner's self-test, never a real customer's session. Stop on ten
follow-ups, navigation, tab closure, leaving the foreground, three minutes or
closing Options. Initial same-document ChatGPT/DeepSeek saved-chat promotions
are paused until the ordinary follow-up observer confirms trusted send
evidence and rendered conversation turns; uncertain navigation stops.

Browser-supplied management.getSelf().installType must be "development" in
both the Options page and worker. No token is committed or stored, no new
required hosts, no automatic SDK startup, no remote JS. Firefox and the
generated feedback-test packaging exclude replay files and settings; the
Chrome release check refuses to package this experimental state. Do not
publish the Chrome package. The dependency versions are pinned; generated
minified SDK bundles are checked in so the owner need not run a build.

Maintainer-only reproduction: npm ci --ignore-scripts in this source folder,
then node build.cjs. Focused worker tests run from the repo root; browser-smoke
exercises actual rrweb through a mocked PostHog endpoint with synthetic data.
The first full snapshot must fit the existing 800,000-byte cap before upload.
Repeated allowlisted computed styles share generated CSS classes. If the
actual tree is too complex, retain offscreen boxes without their descendants;
the next full snapshot can describe newly visible content. Fixed-code
snapshot and stop diagnoses remain only in this Options page and are not
sent to PostHog. The SDK submission label is not proof of cloud receipt.
No actual PostHog project or Brave account was used in automated tests.
