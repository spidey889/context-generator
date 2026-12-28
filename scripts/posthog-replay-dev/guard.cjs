const SAFE_URL = "https://capcontext-local-replay.invalid/test";
const SAFE_HOST = "capcontext-local-replay.invalid";

// Replay needs its own random session identifiers, not CapContext installation
// IDs. Never send analytics/autocapture or attach profile data to this lab.
// The recorder first masks/blocks sensitive regions. The second, fail-closed
// guard is deliberately specific to the isolated geometry-only recorder (not a general
// sanitizer for arbitrary third-party pages).
function onlySafeReplay(event) {
  if (!event || event.event !== "$snapshot" || !event.properties) return null;
  const p = event.properties;
  const snapshots = p.$snapshot_data;
  if (!Array.isArray(snapshots)) return null;
  // With compress_events:false the SDK hands us inspectable rrweb events.
  if (!snapshots.every(v => v && typeof v === "object" && !("cv" in v))) return null;
  // Do not send unknown custom/plugin events, including console/network events.
  // Keep rrweb DOM/video-like changes only, plus its metadata.
  const filtered = snapshots.filter(v => {
    if ([0, 1, 2, 4].includes(v.type)) return true;
    return v.type === 3 && [0, 1, 2, 3, 4, 5, 6].includes(v.data?.source);
  }).map(v => v.type === 4 ? { ...v, data: { ...v.data, href: SAFE_URL } } : v);
  if (!filtered.length) return null;
  // rrweb serializes the fixture's stylesheet URL too. Rewrite only the
  // private extension-origin prefix into an inert placeholder here, never
  // forward the extension's actual id or host URL.
  const wire = JSON.stringify(filtered)
    .replace(/chrome-extension:\/\/[a-p]{32}(?:\/[^"\s]*)?/gi, SAFE_URL)
    .replace(/moz-extension:\/\/[0-9a-z-]+(?:\/[^"\s]*)?/gi, SAFE_URL)
    .replace(/http:\/\/127\.0\.0\.1:[0-9]+(?:\/[^"\s]*)?/gi, SAFE_URL);
  if (/CC_PRIVATE_CANARY_|private-fixture\.invalid|phc_|chrome-extension:\/\/|moz-extension:\/\//i.test(wire)) return null;
  if (!p.$session_id || !p.$window_id || !p.distinct_id) return null;
  return {
    event: "$snapshot",
    timestamp: event.timestamp,
    uuid: event.uuid,
    properties: {
      $snapshot_data: JSON.parse(wire),
      $snapshot_bytes: new TextEncoder().encode(wire).length,
      $snapshot_host: SAFE_HOST,
      $session_id: p.$session_id,
      $window_id: p.$window_id,
      distinct_id: p.distinct_id,
      token: p.token,
      $lib: p.$lib,
      $lib_version: p.$lib_version,
      $process_person_profile: false,
    },
  };
}

module.exports = { SAFE_URL, onlySafeReplay };
