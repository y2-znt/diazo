insert into automation_runs (id, automation_id, started_at, ended_at, status, summary, error, canvas_id, failure, state, lease_until)
values ($1, $2, $3, null, 'running', null, null, $4, null, $5::text::jsonb, 0)
returning id, automation_id, started_at, ended_at, status, summary, error, canvas_id, failure
