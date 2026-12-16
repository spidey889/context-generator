-- Align fixed metadata validators with the larger single-request transcript limit.
-- Preserve existing function identities, grants, transfer rows and counters.
begin;
do $$
declare original text; updated text; rules_text text; rules jsonb;
begin
  original := pg_get_functiondef('public.is_valid_provider_failure(jsonb)'::regprocedure);
  rules_text := substring(original from $pattern$rules constant jsonb := '([^']+)'::jsonb$pattern$);
  rules := rules_text::jsonb;
  if rules #>> '{input_chars,max}' is distinct from '1000000' then
    raise exception 'Unexpected provider failure validator';
  end if;
  updated := replace(original, rules_text, jsonb_set(rules, '{input_chars,max}', '2000000'::jsonb)::text);
  execute updated;
end;
$$;
commit;
