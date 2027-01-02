select id, automation_id, started_at, ended_at, status, summary, error, canvas_id, failure
from automation_runs
where automation_id = $1 and started_at <= $2::text::double precision - 1
order by started_at desc
limit 20
