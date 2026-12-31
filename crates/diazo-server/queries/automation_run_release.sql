update automation_runs set lease_until = 0 where id = $1 and lease_until = $2
