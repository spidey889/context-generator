-- Extend only the bounded recovery trail, retaining the validator OID and ACL.
begin;
do $migration$
declare
  original text := replace(pg_get_functiondef('public.is_valid_client_transfer_diagnostics(jsonb,integer)'::regprocedure),chr(13),'');
  old_rules text;
  rules jsonb;
  anchor constant text := $old$or (entry->>'event' not like 'retention_%' and entry->>'event' <> 'box_shown' and not entry ? 'method')$old$;
  replacement constant text := $new$or (starts_with(entry->>'event','tab_') <> (entry->>'surface' = 'destination_tab'))
          or (entry->>'surface' = 'destination_tab' and
              (entry->>'side' <> 'destination' or entry ?| array['method','reason','cause','stop_confirmed']))
          or (entry->>'surface' <> 'destination_tab' and entry->>'event' not like 'retention_%'
              and entry->>'event' <> 'box_shown' and not entry ? 'method')$new$;
begin
  old_rules := substring(original from $pattern$recovery_rules constant jsonb := '([^']+)'::jsonb$pattern$);
  rules := old_rules::jsonb;
  if old_rules is null or position(anchor in original) = 0 or not (rules #> '{event,values}' ? 'retention_unknown') then
    raise exception 'Unexpected recovery validator';
  end if;
  rules := jsonb_set(rules,'{event,values}',(rules #> '{event,values}') ||
    '["tab_removed_unknown","tab_window_closing","tab_extension_cleanup"]'::jsonb);
  rules := jsonb_set(rules,'{surface,values}',(rules #> '{surface,values}') || '["destination_tab"]'::jsonb);
  execute replace(replace(original,quote_literal(old_rules),quote_literal(rules::text)),anchor,replace(replacement,chr(13),''));
end;
$migration$;
commit;
