alter table public.transfers add column summary_rating_eligible boolean not null default false;
comment on column public.transfers.summary_rating_eligible is
  'The private eligibility check approved this success. Does not indicate display or a star click.';

-- Keep any already recorded choices replayable. Never infer past approval from
-- client timestamps or transfer start order, which can differ from success order.
update public.transfers t set summary_rating_eligible = true
from public.summary_feedback f where f.attempt_id = t.attempt_id and f.user_no = t.user_no;

create or replace function public.can_rate_summary(p_attempt_id uuid, p_install_id text)
returns boolean language sql volatile security invoker set search_path = '' as $$
  with approved as (
    update public.transfers t set summary_rating_eligible = true
    from public.users u
    where t.attempt_id = p_attempt_id and t.install_id = p_install_id and t.status = 'succeeded'
      and u.install_id = t.install_id and u.user_no = t.user_no
      and not exists (select from public.transfers other where other.install_id = p_install_id
        and other.status = 'succeeded' and other.attempt_id <> p_attempt_id)
      and not exists (select from public.summary_feedback f where f.user_no = u.user_no)
    returning t.attempt_id
  )
  select exists (select from approved);
$$;

create or replace function public.record_summary_feedback(p_attempt_id uuid, p_install_id text, p_rating integer)
returns void language plpgsql security invoker set search_path = '' as $$
declare owner_no bigint;
begin
  -- A later transfer must neither take the slot nor invalidate a delayed click.
  select u.user_no into owner_no from public.transfers t join public.users u using (install_id, user_no)
    where t.attempt_id = p_attempt_id and t.install_id = p_install_id
      and t.status = 'succeeded' and t.summary_rating_eligible;
  if owner_no is null then
    raise exception using errcode = '22023', message = 'Transfer not approved for feedback';
  end if;
  insert into public.summary_feedback (user_no, attempt_id, rating) values (owner_no, p_attempt_id, p_rating)
    on conflict (user_no) do nothing;
  -- The unique key arbitrates concurrent submissions. Only an exact retry
  -- should receive the same success acknowledgement as the original insert.
  if not found and not exists (
    select from public.summary_feedback f where f.user_no = owner_no
      and f.attempt_id = p_attempt_id and f.rating = p_rating
  ) then
    raise exception using errcode = '23514', message = 'Conflicting summary feedback';
  end if;
end;
$$;
