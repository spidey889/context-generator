// Lookup behind existing private relay authentication. A normal check also
// records the date for known installations; dismissal only resolves identity.
export async function lookupNoticeUser(input, { createClient, getEnv, timeoutMs }, headers) {
  const reply = (status, body) => new Response(JSON.stringify(body), {
    status, headers: { ...headers, "Content-Type": "application/json", "Cache-Control": "no-store" }
  });
  const includeMessage = input.include_message === true;
  if (Object.keys(input).length !== (includeMessage ? 3 : 2) || typeof input.install_id !== "string"
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.install_id))
    return reply(400, { code: "invalid_payload" });
  if (!getEnv("SUPABASE_URL") || !getEnv("SUPABASE_SERVICE_ROLE_KEY"))
    return reply(503, { code: "notices_unavailable" });
  let timer;
  try {
    const client = createClient(getEnv("SUPABASE_URL"), getEnv("SUPABASE_SERVICE_ROLE_KEY"), {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) }) }
    });
    const result = await Promise.race([(async () => {
      const { data, error } = await client.rpc("lookup_user_notice", {
        p_install_id: input.install_id, p_include_message: includeMessage
      });
      if (error || !data || (data.userNumber !== null && (!Number.isSafeInteger(data.userNumber) || data.userNumber < 1)))
        throw new Error("lookup_failed");
      if (!includeMessage) return { userNumber: data.userNumber };
      if (data.message !== null && (typeof data.message !== "string" || data.userNumber === null))
        throw new Error("lookup_failed");
      return { userNumber: data.userNumber, message: data.message };
    })(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("lookup_timeout")), timeoutMs); })
    ]);
    return reply(200, result);
  } catch { return reply(503, { code: "notices_unavailable" }); }
  finally { clearTimeout(timer); }
}
