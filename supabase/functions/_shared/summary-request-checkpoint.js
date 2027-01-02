// Private server observations: no conversation content or arbitrary error strings.
(function (root) {
  const int = (n,a,b) => Number.isInteger(n) && n >= a && n <= b;
  const stages = ["admitted","profile","classification","generation","provider_dispatch","response"];
  const outcomes = ["ok","rejected","failed","disconnected"];
  const names = ["Error","TypeError","RangeError","SyntaxError","AbortError","TimeoutError","other"];
  const codes = ["summary_failed","summary_unavailable","rate_limited","service_busy","request_too_large","summary_timeout","unexpected_exception","client_disconnected","other"];
  const required = ["request_id","rank","stage","elapsed_ms","request_bytes","input_chars","provider_dispatched"];
  const keys = [...required,"outcome","status","error_name","error_code"];
  function validate(e) {
    if (!e || typeof e !== "object" || Array.isArray(e) || !required.every(k => Object.hasOwn(e,k)) || Object.keys(e).some(k => !keys.includes(k))
      || typeof e.request_id !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(e.request_id)
      || !stages.includes(e.stage) || !int(e.rank,1,3) || !int(e.elapsed_ms,0,360000) || !int(e.request_bytes,1,8000000) || !int(e.input_chars,1,3000000)
      || typeof e.provider_dispatched !== "boolean" || ("outcome" in e && !outcomes.includes(e.outcome))
      || ("status" in e && (!e.outcome || !int(e.status,100,599)))
      || ("error_name" in e && (!e.outcome || e.outcome === "ok" || !names.includes(e.error_name)))
      || ("error_code" in e && (!e.outcome || e.outcome === "ok" || !codes.includes(e.error_code)))) return null;
    if (e.rank !== 1 + Number(e.provider_dispatched) + Number(!!e.outcome)) return null;
    if (!e.outcome && e.stage !== (e.provider_dispatched ? "provider_dispatch" : "admitted")) return null;
    return { ...e };
  }
  root.CapSummaryRequestCheckpoint = { validate };
  if (typeof module !== "undefined" && module.exports) module.exports = root.CapSummaryRequestCheckpoint;
})(globalThis);
