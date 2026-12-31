update automation_runs set lease_until = $2
where id = $1 and status = 'running' and lease_until <= $3
returning id, automation_id, started_at, ended_at, status, summary, error, canvas_id, failure, state::text as state, lease_until
