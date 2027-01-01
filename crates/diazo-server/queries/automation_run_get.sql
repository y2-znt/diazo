select id, automation_id, started_at, ended_at, status, summary, error, canvas_id, failure, state::text as state, lease_until
from automation_runs where id = $1
