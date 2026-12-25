alter table public.transfers add column follow_up_count integer
  check (follow_up_count >= 0);
comment on column public.transfers.follow_up_count is
  'Highest observed user follow-ups in 24h after send. NULL = unknown, 0 = send observed. Partial observations possible.';

-- A count cannot create a transfer, claim a receipt or change an outcome.
create function public.record_follow_up_count(p_attempt_id uuid, p_install_id text,
  p_destination_platform text, p_count integer)
returns void language plpgsql security invoker set search_path = '' as $$
begin
  if p_count is null or p_count < 0 then
    raise exception using errcode = '23514', message = 'Invalid follow-up count';
  end if;
  update public.transfers set follow_up_count = p_count
    where attempt_id = p_attempt_id and install_id = p_install_id
      and destination_platform = p_destination_platform and status = 'succeeded'
      and (follow_up_count is null or follow_up_count < p_count);
end;
$$;
revoke all on function public.record_follow_up_count(uuid,text,text,integer) from public, anon, authenticated;
grant execute on function public.record_follow_up_count(uuid,text,text,integer) to service_role;
