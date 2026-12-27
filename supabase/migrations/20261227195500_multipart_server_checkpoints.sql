-- Private server evidence in existing transfer diagnostics. No table, column or backfill.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '15s';
create function public.is_valid_multipart_checkpoint(e jsonb) returns boolean
language plpgsql immutable security invoker set search_path = '' as $$
declare k text; n numeric;
begin
  if jsonb_typeof(e) is distinct from 'object' or not e ?& array['request_id','phase','part_index','part_total','rank','elapsed_ms','openrouter_dispatched','primary_dispatched','backup_dispatched']
    or (e - array['request_id','phase','part_index','part_total','rank','elapsed_ms','openrouter_dispatched','primary_dispatched','backup_dispatched','client_try','outcome','status']) <> '{}'::jsonb
    or coalesce(e->>'request_id','') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
    or coalesce(e->>'phase','') not in ('part','final') then return false; end if;
  foreach k in array array['openrouter_dispatched','primary_dispatched','backup_dispatched'] loop
    if jsonb_typeof(e->k) is distinct from 'boolean' then return false; end if;
  end loop;
  foreach k in array array['part_index','part_total','rank','elapsed_ms','client_try','status'] loop
    if not e ? k then continue; end if;
    if jsonb_typeof(e->k) <> 'number' then return false; end if;
    n := (e->>k)::numeric;
    if n <> trunc(n) or n < (case k when 'part_total' then 2 when 'rank' then 1 when 'client_try' then 1 when 'status' then 100 else 0 end)
      or n > (case k when 'rank' then 5 when 'elapsed_ms' then 360000 when 'client_try' then 2 when 'status' then 599 else 16 end) then return false; end if;
  end loop;
  if ((e->>'phase')='part' and (e->>'part_index')::numeric >= (e->>'part_total')::numeric)
    or ((e->>'phase')='final' and (e->>'part_index')::numeric <> (e->>'part_total')::numeric)
    or (e ? 'outcome' and coalesce(e->>'outcome','') not in ('ok','rejected','failed','disconnected','deadline'))
    or (e ? 'status' and not e ? 'outcome') then return false; end if;
  return (e->>'rank')::numeric = 1 + (e->>'openrouter_dispatched')::boolean::integer + (e->>'primary_dispatched')::boolean::integer
    + (e->>'backup_dispatched')::boolean::integer + (e ? 'outcome')::integer;
end;
$$;
revoke all on function public.is_valid_multipart_checkpoint(jsonb) from public,anon,authenticated;
grant execute on function public.is_valid_multipart_checkpoint(jsonb) to service_role;

do $migration$
declare s text; u text; rules text; rpc regprocedure;
begin
  s := replace(pg_get_functiondef('public.is_valid_transfer_diagnostics(jsonb,integer)'::regprocedure),chr(13),'');
  if strpos(s,'if input ? ''provider_failures'' then')=0 then raise exception 'Unexpected transfer contract'; end if;
  u := replace(s,'if input ? ''provider_failures'' then',$patch$if input ? 'multipart_server' then
    if depth <> 0 or jsonb_typeof(input->'multipart_server') <> 'array' then return false; end if;
    if jsonb_array_length(input->'multipart_server') > 68 then return false; end if;
    for entry in select value from jsonb_array_elements(input->'multipart_server') loop
      if not public.is_valid_multipart_checkpoint(entry) then return false; end if;
    end loop;
    -- Preserve independent bounds on every existing client and server section.
    input := input - 'multipart_server';
  end if;
  if input ? 'provider_failures' then$patch$);
  execute u;

  s := replace(pg_get_functiondef('public.protect_transfer_diagnostics()'::regprocedure),chr(13),'');
  if strpos(s,'- ''provider_failures''')=0 then raise exception 'Unexpected terminal guard'; end if;
  u := replace(s,'- ''provider_failures''','- ''provider_failures'' - ''multipart_server''');
  u := replace(u,'begin' || chr(10),'begin' || chr(10) || $patch$  if old.diagnostics ? 'multipart_server' and not coalesce(new.diagnostics ? 'multipart_server',false) then
    new.diagnostics := coalesce(new.diagnostics,'{"version":1}'::jsonb) || jsonb_build_object('multipart_server',old.diagnostics->'multipart_server');
  end if;
$patch$);
  execute u;
  select oid::regprocedure into strict rpc from pg_proc where pronamespace='public'::regnamespace and proname='record_transfer_event';
  s := pg_get_functiondef(rpc);
  if strpos(s,'coalesce(p_diagnostics ? ''provider_failures'',false)')=0 or strpos(s,'transfers.diagnostics - ''provider_failures''')=0 then raise exception 'Unexpected transfer RPC'; end if;
  u := replace(s,'coalesce(p_diagnostics ? ''provider_failures'',false)','coalesce(p_diagnostics ?| array[''provider_failures'',''multipart_server''],false)');
  execute replace(u,'transfers.diagnostics - ''provider_failures''','transfers.diagnostics - ''provider_failures'' - ''multipart_server''');

  -- The original "attempt" remains the deployed, immutable two-sample ordinal; record the real per-part try separately.
  s := pg_get_functiondef('public.is_valid_client_transfer_diagnostics(jsonb,integer)'::regprocedure);
  rules := substring(s from $pat$summary_response_rules constant jsonb := '([^']+)'::jsonb$pat$);
  if rules is null then raise exception 'Unexpected response failure contract'; end if;
  execute replace(s,quote_literal(rules),quote_literal((rules::jsonb || '{"part_index":{"type":"number","max":16},"part_total":{"type":"number","min":2,"max":16},"request_attempt":{"type":"number","min":1,"max":2},"summary_phase":{"type":"string","values":["part","final"]}}'::jsonb)::text));
end;
$migration$;

create function public.record_multipart_checkpoint(p_event jsonb,p_context jsonb) returns void
language plpgsql security invoker set search_path = '' as $$
declare target public.transfers; entries jsonb; prev jsonb; pos integer; aid uuid;
begin
  if not public.is_valid_multipart_checkpoint(p_event) or jsonb_typeof(p_context) is distinct from 'object'
    or p_context->>'status' is distinct from 'started' or p_context->>'install_id' is null or p_context->>'attempt_id' is null
    or p_context ?| array['summary_proof','summary_confirmed_at','multipart_server','follow_up_count','rating'] then
    raise exception 'Invalid multipart checkpoint' using errcode='22023'; end if;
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
  entries := coalesce(target.diagnostics->'multipart_server','[]'::jsonb);
  select value,(ordinality-1)::integer into prev,pos from jsonb_array_elements(entries) with ordinality where value->>'request_id'=p_event->>'request_id';
  if prev is not null then
    if (prev - array['rank','elapsed_ms','outcome','status','openrouter_dispatched','primary_dispatched','backup_dispatched'])
      <> (p_event - array['rank','elapsed_ms','outcome','status','openrouter_dispatched','primary_dispatched','backup_dispatched']) then
      raise exception 'Request identity mismatch' using errcode='22023'; end if;
    if prev ? 'outcome' or (prev->>'rank')::numeric >= (p_event->>'rank')::numeric then return; end if;
    entries := jsonb_set(entries,array[pos::text],p_event);
  else
    if jsonb_array_length(entries)>=68 then return; end if;
    entries := entries || jsonb_build_array(p_event);
  end if;
  update public.transfers set diagnostics=coalesce(diagnostics,'{"version":1}'::jsonb) || jsonb_build_object('multipart_server',entries) where attempt_id=aid;
end;
$$;
revoke all on function public.record_multipart_checkpoint(jsonb,jsonb) from public,anon,authenticated;
grant execute on function public.record_multipart_checkpoint(jsonb,jsonb) to service_role;
commit;
