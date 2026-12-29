begin;
set local lock_timeout = '5s';
set local statement_timeout = '15s';

-- Match browser UTF-16 length limits without accepting blank choices.
create function public.feedback_options_valid(p_options text[])
returns boolean language sql immutable security invoker set search_path = '' as $$
  select coalesce(pg_catalog.array_ndims(p_options), 1) = 1
    and coalesce(pg_catalog.array_lower(p_options, 1), 1) = 1
    and pg_catalog.cardinality(p_options) between 0 and 6
    and not exists (
      select from pg_catalog.unnest(p_options) as choice(value)
      where value is null or value !~ '[^[:space:]]'
        or char_length(regexp_replace(value, U&'[\+010000-\+10FFFF]', 'xx', 'g')) > 500
    );
$$;

create table public.feedback_questions (
  id uuid primary key default gen_random_uuid(),
  question text not null check (
    char_length(regexp_replace(question, U&'[\+010000-\+10FFFF]', 'xx', 'g')) between 1 and 1000
    and question ~ '[^[:space:]]'
  ),
  options text[] not null default '{}'
    check (public.feedback_options_valid(options)),
  allow_text boolean not null default false,
  created_at timestamptz not null default now(),
  check (allow_text or cardinality(options) > 0)
);

-- Options are indexed in replies, so editing them after assignment could
-- change what an answer means. Make a new question instead.
create function public.keep_feedback_question_immutable()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  if new is distinct from old then
    raise exception using errcode = '23514', message = 'Create a new feedback question instead';
  end if;
  return new;
end;
$$;
create trigger feedback_question_immutable before update on public.feedback_questions
  for each row execute function public.keep_feedback_question_immutable();

-- An operator inserts one pending assignment for each existing installation
-- number. It doubles as the durable delivery queue; the browser never inserts.
create table public.feedback_replies (
  question_id uuid not null references public.feedback_questions(id) on delete cascade,
  user_no bigint not null references public.users(user_no) on delete cascade,
  assigned_at timestamptz not null default now(),
  state text not null default 'pending' check (state in ('pending','answered','skipped')),
  option_index integer check (option_index between 0 and 5),
  answer_text text check (
    char_length(regexp_replace(answer_text, U&'[\+010000-\+10FFFF]', 'xx', 'g')) between 1 and 1000
    and answer_text ~ '[^[:space:]]'
  ),
  responded_at timestamptz,
  primary key (question_id, user_no),
  check (
    (state = 'pending' and responded_at is null and option_index is null and answer_text is null)
    or (state = 'skipped' and responded_at is not null and option_index is null and answer_text is null)
    or (state = 'answered' and responded_at is not null and (option_index is not null or answer_text is not null))
  )
);

create index feedback_replies_user_idx on public.feedback_replies (user_no);
create index feedback_replies_pending_idx on public.feedback_replies (user_no, assigned_at, question_id)
  where state = 'pending';

alter table public.feedback_questions enable row level security;
alter table public.feedback_replies enable row level security;
revoke all on public.feedback_questions, public.feedback_replies from public, anon, authenticated, service_role;
grant select on public.feedback_questions, public.feedback_replies to service_role;
grant update (state, option_index, answer_text, responded_at) on public.feedback_replies to service_role;

create function public.get_pending_feedback(p_install_id text)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select pg_catalog.jsonb_build_object('id', q.id, 'question', q.question, 'options', q.options, 'allow_text', q.allow_text)
    from public.users u
    join public.feedback_replies r using (user_no)
    join public.feedback_questions q on q.id = r.question_id
    where u.install_id = p_install_id and r.state = 'pending'
    order by r.assigned_at, r.question_id
    limit 1;
$$;

create function public.save_user_feedback(
  p_install_id text, p_question_id uuid, p_event text, p_option_index integer, p_text text
)
returns text language plpgsql security invoker set search_path = '' as $$
declare
  assignment record;
  next_state text;
begin
  if p_event is null or p_event not in ('skip','submit') then return 'invalid'; end if;
  select r.*, cardinality(q.options) as choice_count, q.allow_text as typing_allowed into assignment
    from public.users u
    join public.feedback_replies r using (user_no)
    join public.feedback_questions q on q.id = r.question_id
    where u.install_id = p_install_id and q.id = p_question_id
    for update of r;
  if not found then return 'not_assigned'; end if;

  if p_event = 'skip' then
    if p_option_index is not null or p_text is not null then return 'invalid'; end if;
    next_state := 'skipped';
  else
    if (p_option_index is null and p_text is null)
      or (p_option_index is not null and (p_option_index < 0 or p_option_index >= assignment.choice_count))
      or (p_text is not null and (not assignment.typing_allowed or p_text !~ '[^[:space:]]'
        or char_length(regexp_replace(p_text, U&'[\+010000-\+10FFFF]', 'xx','g')) > 1000))
      then return 'invalid'; end if;
    next_state := 'answered';
  end if;

  if assignment.state <> 'pending' then
    -- The first explicit response wins, including when its HTTP reply was lost.
    if assignment.state = next_state and assignment.option_index is not distinct from p_option_index
      and assignment.answer_text is not distinct from p_text then return 'saved'; end if;
    return 'conflict';
  end if;
  update public.feedback_replies set state = next_state, option_index = p_option_index,
    answer_text = p_text, responded_at = now()
    where question_id = p_question_id and user_no = assignment.user_no;
  return 'saved';
end;
$$;

revoke all on function public.feedback_options_valid(text[]),
  public.keep_feedback_question_immutable(),
  public.get_pending_feedback(text),
  public.save_user_feedback(text,uuid,text,integer,text)
  from public, anon, authenticated, service_role;
grant execute on function public.get_pending_feedback(text),
  public.save_user_feedback(text,uuid,text,integer,text) to service_role;

comment on table public.feedback_questions is 'Operator-created immutable questions with optional text input; no automatic targeting.';
comment on table public.feedback_replies is 'Private per-installation assignment and explicit answer/skip. Pending rows survive offline/reload.';

commit;
