// Server-only, cumulative observations. Nothing here is taken from chat content.
(function (root) {
  const int = (n,a,b) => Number.isInteger(n) && n >= a && n <= b;
  const outcomes = ["ok", "rejected", "failed", "disconnected", "deadline"];
  const required = ["request_id","phase","part_index","part_total","rank","elapsed_ms","openrouter_dispatched","primary_dispatched","backup_dispatched"];
  const keys = [...required,"client_try","outcome","status"];
  function validate(e) {
    if (!e || typeof e !== "object" || Array.isArray(e) || !required.every(k => Object.hasOwn(e,k)) || Object.keys(e).some(k => !keys.includes(k))
      || typeof e.request_id !== "string" || e.request_id.length !== 36 || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(e.request_id)
      || !["part","final"].includes(e.phase) || !int(e.part_total,2,16) || !int(e.part_index,0,16)
      || (e.phase === "part" ? e.part_index >= e.part_total : e.part_index !== e.part_total)
      || !int(e.elapsed_ms,0,360000) || !int(e.rank,1,5) || ("client_try" in e && !int(e.client_try,1,3))
      || ["openrouter_dispatched","primary_dispatched","backup_dispatched"].some(k => typeof e[k] !== "boolean")
      || ("outcome" in e && !outcomes.includes(e.outcome)) || ("status" in e && (!e.outcome || !int(e.status,100,599)))) return null;
    if (e.rank !== 1 + Number(e.openrouter_dispatched) + Number(e.primary_dispatched) + Number(e.backup_dispatched) + Number(!!e.outcome)) return null;
    return { ...e };
  }
  root.CapMultipartCheckpoint = { validate };
  if (typeof module !== "undefined" && module.exports) module.exports = root.CapMultipartCheckpoint;
})(globalThis);
