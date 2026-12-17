begin;
set local lock_timeout = '5s';
set local statement_timeout = '15s';

-- The existing WHERE already admits new recovery observations. Keep them
-- even when the report is too old to replace the saved progress snapshot.
do $migration$
declare
  rpc regprocedure;
  original text;
  updated text;
-- Dollar-quoted snippets inherit the checkout's line endings. Normalize them
-- to match the CR-stripped function definition on Windows and Linux.
  anchor constant text := replace($anchor$      else transfers.diagnostics end,
    character_count = case$anchor$, chr(13), '');
  recovery_branch constant text := replace($recovery$      when excluded.diagnostics ? 'recovery_events' and
        public.merge_transfer_recovery_events(transfers.diagnostics->'recovery_events',excluded.diagnostics->'recovery_events')
          is distinct from coalesce(transfers.diagnostics->'recovery_events','[]'::jsonb)
        then coalesce(transfers.diagnostics,'{"version":1}'::jsonb) || jsonb_build_object('recovery_events',
          public.merge_transfer_recovery_events(transfers.diagnostics->'recovery_events',excluded.diagnostics->'recovery_events'))
$recovery$, chr(13), '');
begin
  select oid::regprocedure into strict rpc from pg_proc
    where pronamespace='public'::regnamespace and proname='record_transfer_event';
  original := replace(pg_get_functiondef(rpc),chr(13),'');
  if (length(original) - length(replace(original,anchor,''))) <> length(anchor)
    or strpos(original,'    or (excluded.diagnostics ? ''recovery_events'' and') = 0 then
    raise exception 'Unexpected transfer report function';
  end if;
  updated := replace(original,anchor,recovery_branch || anchor);
  execute updated;
end;
$migration$;
commit;
