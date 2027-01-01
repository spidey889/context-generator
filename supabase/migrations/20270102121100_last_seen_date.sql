-- The existing consent-gated notice lookup records one date per known installation.
-- A missing date is unknown, not evidence of an uninstall.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '15s';
alter table public.users add column last_seen_on date;
comment on column public.users.last_seen_on is 'Latest IST date of an existing consent-gated notice lookup; never backfilled, not an uninstall status.';

create function public.lookup_user_notice(p_install_id text, p_include_message boolean)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  number bigint;
  notice_message text;
  seen_on date := (now() at time zone 'Asia/Kolkata')::date;
begin
  select u.user_no into number from public.users u where u.install_id = p_install_id;
  if not p_include_message then return jsonb_build_object('userNumber', number); end if;
  if number is not null then
    -- Best effort: do not make a notice wait on a concurrent transfer's user row.
    -- Only write once per date, never assign an identity or change counters.
    begin
      update public.users u set last_seen_on = seen_on
      where u.user_no = (select candidate.user_no from public.users candidate
        where candidate.user_no = number
          and (candidate.last_seen_on is null or candidate.last_seen_on < seen_on)
        for update skip locked);
    exception when others then
      raise warning 'CapContext last_seen update failed';
    end;
    select n.message into notice_message from public.user_notices n where n.user_no = number;
  end if;
  return jsonb_build_object('userNumber', number, 'message', notice_message);
end;
$$;
revoke all on function public.lookup_user_notice(text,boolean) from public, anon, authenticated, service_role;
grant execute on function public.lookup_user_notice(text,boolean) to service_role;
commit;
