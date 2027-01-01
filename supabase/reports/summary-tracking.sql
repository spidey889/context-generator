-- Read only. One row per observed route. Unattributed includes pre-generation
-- failures and older clients. Only successful remote summaries enter retention.
with attempts as (
  select attempt_id, install_id, received_at, status, follow_up_count,
    coalesce(diagnostics->>'summary_prompt_version', 'unattributed') as prompt,
    diagnostics->>'summary_path' as path,
    diagnostics->>'summary_classification' as category,
    diagnostics->>'summary_route_reason' as route_reason,
    (diagnostics->>'summary_confidence_bps')::numeric / 100 as confidence_pct,
    (diagnostics->>'summary_classification_ms')::int as classification_ms,
    (diagnostics->>'summary_ai_chars')::int as ai_chars,
    (diagnostics->>'summary_chars')::int as carry_chars,
    (diagnostics->>'summary_ms')::int as summary_ms,
    diagnostics->>'summary_finish_reason' as finish_reason,
    status = 'succeeded' and diagnostics->>'summary_mode' = 'remote' as delivered
  from public.transfers
  where character_count between 1000000 and 4000000
), first_success as (
  select distinct on (install_id) attempt_id, install_id, received_at
  from attempts where delivered
  order by install_id, received_at, attempt_id
), mature as (
  select f.attempt_id, exists (
    select 1 from public.transfers t
    where t.install_id = f.install_id and t.received_at >= f.received_at + interval '1 day'
      and t.received_at < f.received_at + interval '8 days'
  ) as returned
  from first_success f where f.received_at <= now() - interval '8 days'
)
select prompt, path, category, route_reason,
  count(*) as attempts, count(*) filter (where status = 'failed') as failures,
  count(*) filter (where delivered) as remote_successes,
  round(avg(confidence_pct), 2) as mean_confidence_pct,
  percentile_disc(0.5) within group (order by classification_ms) as median_classification_ms,
  percentile_disc(0.5) within group (order by summary_ms) filter (where delivered) as median_summary_ms,
  percentile_disc(0.5) within group (order by ai_chars) filter (where delivered) as median_ai_chars,
  percentile_disc(0.5) within group (order by carry_chars) filter (where delivered) as median_carry_chars,
  count(*) filter (where finish_reason = 'length') as token_limits,
  count(*) filter (where delivered and follow_up_count is null) as unknown_followups,
  count(*) filter (where delivered and follow_up_count = 0) as zero_followups,
  count(*) filter (where delivered and follow_up_count >= 1) as continued,
  count(*) filter (where delivered and follow_up_count >= 5) as five_plus,
  count(*) filter (where delivered and follow_up_count >= 10) as ten_plus,
  count(m.returned) as eligible_installs, count(*) filter (where m.returned) as returned_days_1_7
from attempts left join mature m using (attempt_id)
group by prompt, path, category, route_reason
order by prompt, path, category, route_reason;
