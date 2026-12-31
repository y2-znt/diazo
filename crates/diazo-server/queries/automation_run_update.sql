update automation_runs
set state = $2::text::jsonb, summary = $3, status = $4, error = $5, failure = $6, ended_at = $7, lease_until = $8
where id = $1 and status = 'running' and lease_until = $9
returning id
