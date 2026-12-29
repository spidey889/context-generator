const { waitUntil } = require("@vercel/functions");
const { getHeader } = require("../api/request-validation");

const STORE_ORIGIN = "chrome-extension://lpkaciijlhckkdhbgidbjfkldigghnjf";
const PREFIX = "cap-context:traffic:v1";
const SPIKE_KEYS = [PREFIX + ":summary", PREFIX + ":multipart"];
const THRESHOLDS = { summary: 30, multipart: 100 };

// Origin is a hint, not authentication. Never store an origin or infer abuse
// from an unpacked build, Firefox, or an absent Origin.
function otherChrome(req) {
  const origin = getHeader(req, "origin").toLowerCase();
  return /^chrome-extension:\/\/[a-p]{32}$/.test(origin) && origin !== STORE_ORIGIN;
}

// Count admitted requests, including retries and transfers without telemetry.
// Leave a short-lived marker for the next telemetry relay, even across a minute boundary.
const COUNT = `
local n = redis.call("INCR", KEYS[1])
if n == 1 then redis.call("EXPIRE", KEYS[1], 120) end
if n == tonumber(ARGV[1]) then redis.call("SET", KEYS[2], "1", "EX", 120) end
return n`;

async function countSummary(route, env, send, now) {
  const url = env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL;
  const token = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN;
  if (!url?.startsWith("https://") || !token) return;
  const marker = PREFIX + ":" + route;
  const minute = Math.floor(now / 60000);
  const response = await send(url, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(450),
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify(["EVAL", COUNT, 2, marker + ":" + minute, marker, THRESHOLDS[route]])
  });
  if (!response.ok) throw new Error("counter unavailable");
  const { result } = await response.json();
  if (!Number.isSafeInteger(result)) throw new Error("invalid counter");
  if (result === THRESHOLDS[route]) console.warn("cap_context_traffic_spike", { route, minute, count: result });
}

let nextWarning = 0;
function observeSummary(req, route, { env = process.env, send = fetch, defer = waitUntil, now = Date.now() } = {}) {
  if (env.VERCEL_ENV !== "production") return;
  try {
    if (otherChrome(req)) console.info("cap_context_other_chrome", { route });
    // The summary handler never awaits monitoring. No new retries or provider gates.
    defer(countSummary(route, env, send, now).catch(() => {
      if (now >= nextWarning) {
        nextWarning = now + 60000;
        console.warn("cap_context_traffic_unavailable", { route });
      }
    }));
  } catch { /* A missing invocation context must not interrupt a transfer. */ }
}

function trafficFlags(req, usage) {
  const flags = [];
  if (otherChrome(req)) flags.push("other_chrome");
  if (usage?.installMinute >= 60) flags.push("install_telemetry_spike");
  if (usage?.globalMinute >= 300) flags.push("global_telemetry_spike");
  if (usage?.summary) flags.push("global_summary_spike");
  if (usage?.multipart) flags.push("global_multipart_spike");
  return flags.join(",");
}

module.exports = { observeSummary, trafficFlags, SPIKE_KEYS };
