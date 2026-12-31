select id from automation_runs where automation_id = $1 and status = 'running' limit 1
