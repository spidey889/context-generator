-- Read-only operator report. No new database object or change to stored outcomes.
-- Use existing copy evidence, never box display, a copy attempt, or a failed copy.
WITH outcomes AS (
  SELECT t.*,
    CASE
      WHEN status = 'failed'
        AND failure_reason IN ('user_cancelled', 'user_cancelled_manual_copy')
        AND diagnostics @> '{"recovery_events":[{"event":"copy_succeeded","surface":"handoff_copy","side":"source","method":"clipboard","stop_confirmed":true}]}'::jsonb
      THEN 'manual_copy'
      ELSE status
    END AS delivery_outcome,
    CASE WHEN
      diagnostics @> '{"recovery_events":[{"event":"copy_succeeded","method":"clipboard"}]}'::jsonb
      OR diagnostics @> '{"recovery_events":[{"event":"copy_succeeded","method":"native"}]}'::jsonb
      THEN true
    END AS copy_confirmed
  FROM public.transfers t
), days AS (
  SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date - i AS day
  FROM generate_series(0, 1) AS d(i)
)
-- Daily totals (replace just this SELECT for the drill-down queries in the docs).
SELECT day, count(t.attempt_id) AS attempts,
       count(*) FILTER (WHERE delivery_outcome = 'succeeded') AS succeeded,
       count(*) FILTER (WHERE delivery_outcome = 'failed') AS failed,
       count(*) FILTER (WHERE delivery_outcome = 'manual_copy') AS manual_copy,
       count(*) FILTER (WHERE delivery_outcome = 'started') AS started,
       count(*) FILTER (WHERE delivery_outcome = 'text_box') AS text_box,
       count(*) FILTER (WHERE copy_confirmed IS TRUE) AS copied
FROM days LEFT JOIN outcomes t
  ON t.attempted_at >= (day::timestamp AT TIME ZONE 'Asia/Kolkata')
 AND t.attempted_at < ((day + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')
GROUP BY day ORDER BY day DESC;
