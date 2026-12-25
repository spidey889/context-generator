-- Counts can arrive before terminal telemetry after a worker restart.
-- A retryable SQL error keeps the existing Edge handler from acknowledging
-- a missing write. Equal or higher stored totals are idempotent successes.
create or replace function public.record_follow_up_count(p_attempt_id uuid, p_install_id text,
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
  if not found and not exists (
    select 1 from public.transfers
    where attempt_id = p_attempt_id and install_id = p_install_id
      and destination_platform = p_destination_platform and status = 'succeeded'
      and follow_up_count >= p_count
  ) then
    raise exception using errcode = 'PT503', message = 'Follow-up count not committed';
  end if;
end;
$$;

comment on column public.transfers.follow_up_count is
  'Unverified client-reported maximum. NULL = unknown, 0 = reported send. Not proof of engagement or timing.';
