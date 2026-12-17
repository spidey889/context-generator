begin;
set local lock_timeout = '5s';
set local statement_timeout = '15s';

-- Keep the installed client's reason and the RPC contract unchanged.
do $migration$
declare
  definition text := pg_get_constraintdef((select oid from pg_constraint
    where conrelid = 'public.transfers'::regclass and conname = 'transfers_failure_reason_check'));
begin
  if definition is null or strpos(definition, '''user_cancelled''::text') = 0
    or strpos(definition, '''user_cancelled_manual_copy''::text') <> 0 then
    raise exception 'Unexpected transfer failure-reason constraint';
  end if;
  alter table public.transfers drop constraint transfers_failure_reason_check;
  execute 'alter table public.transfers add constraint transfers_failure_reason_check ' ||
    replace(definition, '''user_cancelled''::text', '''user_cancelled''::text, ''user_cancelled_manual_copy''::text');
end;
$migration$;

alter table public.transfers add constraint transfers_manual_copy_evidence_check check (
  failure_reason is distinct from 'user_cancelled_manual_copy' or
    (status = 'failed' and coalesce(diagnostics @> '{
      "recovery_events": [{"event":"copy_succeeded","surface":"handoff_copy","side":"source","method":"clipboard","stop_confirmed":true}]
    }'::jsonb, false))
);

create function public.refine_manual_copy_cancellation() returns trigger
language plpgsql security invoker set search_path = '' as $function$
declare
  evidence constant jsonb := '{
    "recovery_events": [{"event":"copy_succeeded","surface":"handoff_copy","side":"source","method":"clipboard","stop_confirmed":true}]
  }'::jsonb;
begin
  if new.status = 'failed' and new.failure_reason = 'user_cancelled' and new.diagnostics @> evidence then
    -- A new insert, a first terminal write, or newly arrived recovery evidence
    -- may refine the reason. A retry must not change old confirmed rows.
    if tg_op = 'INSERT' or old.status = 'started' or not coalesce(old.diagnostics @> evidence, false) then
      new.failure_reason := 'user_cancelled_manual_copy';
    end if;
  end if;
  return new;
end;
$function$;
revoke all on function public.refine_manual_copy_cancellation() from public,anon,authenticated;
grant execute on function public.refine_manual_copy_cancellation() to service_role;

-- BEFORE triggers sort by name. Refine after diagnostic merging and after
-- transfers_preserve_invariants has rejected any direct terminal rewrite.
create trigger transfers_refine_manual_copy before insert or update on public.transfers
for each row execute function public.refine_manual_copy_cancellation();

comment on column public.transfers.failure_reason is
  'Safe final failure code. file_size_limit records text-file allowance rejection. user_cancelled_manual_copy records a successful Copy instead clipboard write and confirmed automatic delivery stop, not a paste.';
commit;
