select id, schedule::text as schedule, steps::text as steps, trigger::text as trigger, next_run_at
from automations
where enabled = true and next_run_at is not null and next_run_at <= $1::bigint
