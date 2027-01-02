-- Server-only request evidence in existing diagnostics; no table or backfill.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '15s';
create function public.is_valid_summary_request_checkpoint(e jsonb) returns boolean
language plpgsql immutable security invoker set search_path = '' as $$
declare k text; n numeric;
begin
  if jsonb_typeof(e) is distinct from 'object' or not e ?& array['request_id','rank','stage','elapsed_ms','request_bytes','input_chars','provider_dispatched']
    or (e - array['request_id','rank','stage','elapsed_ms','request_bytes','input_chars','provider_dispatched','outcome','status','error_name','error_code']) <> '{}'::jsonb
    or coalesce(e->>'request_id','') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][a-f0-9]{3}-[0-9a-f]{12}$'
    or coalesce(e->>'stage','') not in ('admitted','profile','classification','generation','provider_dispatch','response')
    or jsonb_typeof(e->'provider_dispatched') is distinct from 'boolean' then return false; end if;
  foreach k in array array['rank','elapsed_ms','request_bytes','input_chars','status'] loop
    if not e ? k then continue; end if;
    if jsonb_typeof(e->k) is distinct from 'number' then return false; end if;
    n := (e->>k)::numeric;
    if n <> trunc(n) or n < (case k when 'elapsed_ms' then 0 when 'status' then 100 else 1 end)
      or n > (case k when 'rank' then 3 when 'elapsed_ms' then 360000 when 'request_bytes' then 8000000 when 'input_chars' then 3000000 else 599 end) then return false; end if;
  end loop;
  if (e ? 'outcome' and coalesce(e->>'outcome','') not in ('ok','rejected','failed','disconnected'))
    or (e ? 'status' and not e ? 'outcome')
    or (e ? 'error_name' and (not e ? 'outcome' or e->>'outcome' = 'ok' or coalesce(e->>'error_name','') not in ('Error','TypeError','RangeError','SyntaxError','AbortError','TimeoutError','other')))
    or (e ? 'error_code' and (not e ? 'outcome' or e->>'outcome' = 'ok' or coalesce(e->>'error_code','') not in ('summary_failed','summary_unavailable','rate_limited','service_busy','request_too_large','summary_timeout','unexpected_exception','client_disconnected','other')))
    or (not e ? 'outcome' and e->>'stage' <> case when (e->>'provider_dispatched')::boolean then 'provider_dispatch' else 'admitted' end) then return false; end if;
  return (e->>'rank')::numeric = 1 + (e->>'provider_dispatched')::boolean::integer + (e ? 'outcome')::integer;
end;
$$;
revoke all on function public.is_valid_summary_request_checkpoint(jsonb) from public,anon,authenticated;
grant execute on function public.is_valid_summary_request_checkpoint(jsonb) to service_role;

do $migration$
declare s text; u text; rules text; rpc regprocedure;
begin
  s := replace(pg_get_functiondef('public.is_valid_transfer_diagnostics(jsonb,integer)'::regprocedure),chr(13),'');
  if strpos(s,'if input ? ''provider_failures'' then')=0 then raise exception 'Unexpected transfer contract'; end if;
  u := replace(s,'if input ? ''provider_failures'' then',$patch$if input ? 'summary_server' then
    if depth <> 0 or jsonb_typeof(input->'summary_server') <> 'array' then return false; end if;
    if jsonb_array_length(input->'summary_server') > 16 then return false; end if;
    for entry in select value from jsonb_array_elements(input->'summary_server') loop
      if not public.is_valid_summary_request_checkpoint(entry) then return false; end if;
    end loop;
    -- Preserve independent bounds on every existing client and server section.
    input := input - 'summary_server';
  end if;
  if input ? 'provider_failures' then$patch$);
  execute u;

  s := replace(pg_get_functiondef('public.protect_transfer_diagnostics()'::regprocedure),chr(13),'');
  if strpos(s,'- ''provider_failures''')=0 then raise exception 'Unexpected terminal guard'; end if;
  u := replace(s,'- ''provider_failures''','- ''provider_failures'' - ''summary_server''');
  u := replace(u,'begin' || chr(10),'begin' || chr(10) || $patch$  if old.diagnostics ? 'summary_server' and not coalesce(new.diagnostics ? 'summary_server',false) then
    new.diagnostics := coalesce(new.diagnostics,'{"version":1}'::jsonb) || jsonb_build_object('summary_server',old.diagnostics->'summary_server');
  end if;
$patch$);
  execute u;
  select oid::regprocedure into strict rpc from pg_proc where pronamespace='public'::regnamespace and proname='record_transfer_event';
  s := pg_get_functiondef(rpc);
  if strpos(s,'coalesce(p_diagnostics ?| array[''provider_failures'',''multipart_server''],false)')=0 or strpos(s,'transfers.diagnostics - ''provider_failures''')=0 then raise exception 'Unexpected transfer RPC'; end if;
  u := replace(s,'coalesce(p_diagnostics ?| array[''provider_failures'',''multipart_server''],false)','coalesce(p_diagnostics ?| array[''provider_failures'',''multipart_server'',''summary_server''],false)');
  execute replace(u,'transfers.diagnostics - ''provider_failures''','transfers.diagnostics - ''provider_failures'' - ''summary_server''');

end;
$migration$;
create function public.record_summary_request_checkpoint(p_event jsonb,p_context jsonb) returns void
language plpgsql security invoker set search_path = '' as $$
declare target public.transfers; entries jsonb; prev jsonb; pos integer; aid uuid;
begin
  if not public.is_valid_summary_request_checkpoint(p_event) or jsonb_typeof(p_context) is distinct from 'object'
    or p_context->>'status' is distinct from 'started' or p_context->>'install_id' is null or p_context->>'attempt_id' is null
    or p_context ?| array['summary_proof','summary_confirmed_at','summary_server','follow_up_count','rating'] then
    raise exception 'Invalid summary checkpoint' using errcode='22023'; end if;
  aid := (p_context->>'attempt_id')::uuid;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_context->>'install_id',0));
  if not exists(select from public.transfers where attempt_id=aid) then
    perform public.record_transfer_event(aid,p_context->>'install_id',(p_context->>'attempted_at')::timestamptz,
      p_context->>'source_platform',p_context->>'destination_platform',(p_context->>'character_count')::integer,
      'started','summary_request_started',null,p_context->>'extension_version');
  end if;
  select * into strict target from public.transfers where attempt_id=aid for update;
  if row(target.install_id,target.attempted_at,target.source_platform,target.destination_platform,target.extension_version)
      is distinct from row(p_context->>'install_id',(p_context->>'attempted_at')::timestamptz,p_context->>'source_platform',
        p_context->>'destination_platform',p_context->>'extension_version') then
    raise exception 'Transfer identity mismatch' using errcode='22023'; end if;
  entries := coalesce(target.diagnostics->'summary_server','[]'::jsonb);
  select value,(ordinality-1)::integer into prev,pos from jsonb_array_elements(entries) with ordinality where value->>'request_id'=p_event->>'request_id';
  if prev is not null then
    if (prev - array['rank','elapsed_ms','outcome','status','provider_dispatched','stage','error_name','error_code'])
      <> (p_event - array['rank','elapsed_ms','outcome','status','provider_dispatched','stage','error_name','error_code']) then
      raise exception 'Request identity mismatch' using errcode='22023'; end if;
    if prev ? 'outcome' or (prev->>'rank')::numeric >= (p_event->>'rank')::numeric then return; end if;
    if (prev->>'elapsed_ms')::numeric > (p_event->>'elapsed_ms')::numeric or
      ((prev->>'provider_dispatched')::boolean and not (p_event->>'provider_dispatched')::boolean) then
      raise exception 'Invalid checkpoint progression' using errcode='22023'; end if;
    entries := jsonb_set(entries,array[pos::text],p_event);
  else
    if jsonb_array_length(entries)>=16 then return; end if;
    entries := entries || jsonb_build_array(p_event);
  end if;
  update public.transfers set diagnostics=coalesce(diagnostics,'{"version":1}'::jsonb) || jsonb_build_object('summary_server',entries) where attempt_id=aid;
end;
$$;
revoke all on function public.record_summary_request_checkpoint(jsonb,jsonb) from public,anon,authenticated;
grant execute on function public.record_summary_request_checkpoint(jsonb,jsonb) to service_role;
commit;
