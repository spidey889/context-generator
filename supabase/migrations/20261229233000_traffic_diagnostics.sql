-- Sparse server observations on real transfers only. No backfill or new grants.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '15s';
do $migration$
declare
  s text;
  rpc regprocedure;
begin
  s := replace(pg_get_functiondef('public.is_valid_transfer_diagnostics(jsonb,integer)'::regprocedure),chr(13),'');
  if strpos(s,'if input ? ''multipart_server'' then')=0 then raise exception 'Unexpected diagnostics validator'; end if;
  execute replace(s,'if input ? ''multipart_server'' then',$patch$if input ? 'traffic' then
    if depth <> 0 or jsonb_typeof(input->'traffic') <> 'object' or input->'traffic' = '{}'::jsonb
      or not (input->'traffic' <@ '{"other_chrome":true,"install_telemetry_spike":true,
        "global_summary_spike":true,"global_multipart_spike":true,"global_telemetry_spike":true}'::jsonb)
      then return false; end if;
    input := input - 'traffic';
  end if;
  if input ? 'multipart_server' then$patch$);

  -- A sparse server flag must neither consume the late client snapshot nor
  -- disappear on newer reports, recovery updates or provider checkpoints.
  s := replace(pg_get_functiondef('public.protect_transfer_diagnostics()'::regprocedure),chr(13),'');
  if strpos(s,'- ''provider_failures''')=0 or strpos(s,'begin' || chr(10))=0 then raise exception 'Unexpected diagnostics guard'; end if;
  s := replace(s,'- ''provider_failures''','- ''provider_failures'' - ''traffic''');
  execute replace(s,'begin' || chr(10),'begin' || chr(10) || $patch$  if old.diagnostics ? 'traffic' then
    new.diagnostics := coalesce(new.diagnostics,'{"version":1}'::jsonb)
      || jsonb_build_object('traffic',old.diagnostics->'traffic' || coalesce(new.diagnostics->'traffic','{}'::jsonb));
  end if;
$patch$);

  select oid::regprocedure into strict rpc from pg_proc where pronamespace='public'::regnamespace and proname='record_transfer_event';
  s := pg_get_functiondef(rpc);
  if strpos(s,'transfers.diagnostics - ''provider_failures''')=0 then raise exception 'Unexpected transfer RPC'; end if;
  execute replace(s,'transfers.diagnostics - ''provider_failures''','transfers.diagnostics - ''provider_failures'' - ''traffic''');
end;
$migration$;
commit;
