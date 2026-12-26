alter table public.summary_feedback add column reasons text[]
  check (reasons is null or (rating between 1 and 3 and cardinality(reasons) between 1 and 5
    and array_ndims(reasons) = 1 and array_position(reasons, null) is null
    and reasons <@ array['missing_details','incorrect','instructions','progress','other']));
grant update (reasons) on public.summary_feedback to service_role;

-- A queued rating can be enriched before its first successful delivery.
-- Reuse the original ownership/eligibility and first-rating-wins checks.
create function public.record_summary_reasons(p_attempt_id uuid, p_install_id text, p_rating integer, p_reasons text[])
returns void language plpgsql security invoker set search_path = '' as $$
declare choices text[];
begin
  if p_rating not between 1 and 3 or p_reasons is null or cardinality(p_reasons) not between 1 and 5
      or array_ndims(p_reasons) <> 1 then
    raise exception using errcode = '23514', message = 'Invalid feedback choices';
  end if;
  select array_agg(distinct code order by code) into choices from unnest(p_reasons) as code;
  if cardinality(choices) <> cardinality(p_reasons) then
    raise exception using errcode = '23514', message = 'Duplicate feedback choices';
  end if;
  perform public.record_summary_feedback(p_attempt_id, p_install_id, p_rating);
  update public.summary_feedback set reasons = choices
    where attempt_id = p_attempt_id and rating = p_rating and reasons is null;
  if not found and not exists (select from public.summary_feedback
      where attempt_id = p_attempt_id and rating = p_rating and reasons = choices) then
    raise exception using errcode = '23514', message = 'Conflicting feedback choices';
  end if;
end;
$$;
revoke all on function public.record_summary_reasons(uuid,text,integer,text[]) from public, anon, authenticated;
grant execute on function public.record_summary_reasons(uuid,text,integer,text[]) to service_role;
