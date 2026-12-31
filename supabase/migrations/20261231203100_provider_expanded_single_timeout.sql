-- Accept the longer single-upload deadline in existing provider evidence.
-- No new records, fields, tables or access changes.
begin;
do $$
declare original text; rules_text text; rules jsonb;
begin
  original := pg_get_functiondef('public.is_valid_provider_failure(jsonb)'::regprocedure);
  rules_text := substring(original from $pattern$rules constant jsonb := '([^']+)'::jsonb$pattern$);
  rules := rules_text::jsonb;
  if rules #>> '{budget_ms,max}' is distinct from '90000'
    or rules #>> '{first_answer_budget_ms,max}' is distinct from '90000' then
    raise exception 'Unexpected provider failure validator timeout limits';
  end if;
  rules := jsonb_set(jsonb_set(rules, '{budget_ms,max}', '120000'::jsonb),
    '{first_answer_budget_ms,max}', '120000'::jsonb);
  execute replace(original, rules_text, rules::text);
end;
$$;
commit;
