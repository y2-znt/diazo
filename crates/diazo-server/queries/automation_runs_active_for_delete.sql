update automation_runs set status = 'failed', ended_at = $2
where automation_id = $1 and status = 'running' returning state::text as state
