create table public.summary_feedback (
  user_no bigint primary key references public.users(user_no) on delete cascade,
  attempt_id uuid not null references public.transfers(attempt_id) on delete cascade,
  rating smallint not null check (rating between 1 and 5)
);
alter table public.summary_feedback enable row level security;
revoke all on public.summary_feedback from public, anon, authenticated, service_role;
grant insert, select on public.summary_feedback to service_role;

-- Only ask on the first recorded success, including for installations predating this release.
create function public.can_rate_summary(p_attempt_id uuid, p_install_id text)
returns boolean language sql stable security invoker set search_path = '' as $$
  select exists (
    select from public.transfers t join public.users u using (install_id, user_no)
    where t.attempt_id = p_attempt_id and t.install_id = p_install_id and t.status = 'succeeded'
      and not exists (select from public.transfers other where other.install_id = p_install_id
        and other.status = 'succeeded' and other.attempt_id <> p_attempt_id)
      and not exists (select from public.summary_feedback f where f.user_no = u.user_no)
  );
$$;

-- Later transfers can finish between display and click. Bind to the original success.
create function public.record_summary_feedback(p_attempt_id uuid, p_install_id text, p_rating integer)
returns void language plpgsql security invoker set search_path = '' as $$
declare owner_no bigint;
begin
  select u.user_no into owner_no from public.transfers t join public.users u using (install_id, user_no)
    where t.attempt_id = p_attempt_id and t.install_id = p_install_id and t.status = 'succeeded';
  if owner_no is null then
    raise exception using errcode = '22023', message = 'Transfer identity mismatch';
  end if;
  insert into public.summary_feedback values (owner_no, p_attempt_id, p_rating)
    on conflict (user_no) do nothing;
end;
$$;
revoke all on function public.can_rate_summary(uuid,text), public.record_summary_feedback(uuid,text,integer)
  from public, anon, authenticated;
grant execute on function public.can_rate_summary(uuid,text), public.record_summary_feedback(uuid,text,integer)
  to service_role;
