update automation_runs set status = 'failed', ended_at = $2, error = $3, lease_until = 0
where id = $1 and status = 'running'
