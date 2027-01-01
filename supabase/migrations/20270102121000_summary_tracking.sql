-- Optional, content-free diagnostics. Preserve the existing validator, grants and old rows.
begin;
do $$
declare
  original text := pg_get_functiondef('public.is_valid_client_transfer_diagnostics(jsonb,integer)'::regprocedure);
  rules_text text := substring(original from $pattern$rules constant jsonb := '([^']+)'::jsonb$pattern$);
  additions constant jsonb := '{
    "summary_prompt_version": {"type":"string","values":["v1","coding_v2","mixed_v2"]},
    "summary_path": {"type":"string","values":["single","multipart"]},
    "summary_finish_reason": {"type":"string","values":["stop","length","other","unknown"]},
    "summary_classification": {"type":"string","values":["coding","mixed","general"]},
    "summary_route_reason": {"type":"string","values":["classified","low_confidence","timeout","rate_limited","unavailable"]},
    "summary_ai_chars": {"type":"number","min":1,"max":2147483647},
    "summary_confidence_bps": {"type":"number","max":10000},
    "summary_classification_ms": {"type":"number","max":2147483647}
  }'::jsonb;
begin
  if rules_text is null or not (rules_text::jsonb ? 'summary_chars')
    or rules_text::jsonb ?| array(select jsonb_object_keys(additions)) then
    raise exception 'Unexpected transfer diagnostic rules before summary tracking';
  end if;
  execute replace(original, quote_literal(rules_text), quote_literal((rules_text::jsonb || additions)::text));
end;
$$;
commit;
