update automations set next_run_at = $2
where id = $1 and xmin::text = $3
