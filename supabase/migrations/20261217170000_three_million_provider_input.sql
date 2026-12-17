-- Accept provider-failure metadata for the 3M single-request path.
-- Preserve function identity, grants, transfer rows and counters.
begin;
do $$
declare original text; rules_text text; rules jsonb;
begin
  original := pg_get_functiondef('public.is_valid_provider_failure(jsonb)'::regprocedure);
  rules_text := substring(original from $pattern$rules constant jsonb := '([^']+)'::jsonb$pattern$);
  rules := rules_text::jsonb;
  if rules #>> '{input_chars,max}' is distinct from '2000000' then
    raise exception 'Unexpected provider failure validator input_chars limit';
  end if;
  execute replace(original, rules_text, jsonb_set(rules, '{input_chars,max}', '3000000'::jsonb)::text);
end;
$$;
commit;
