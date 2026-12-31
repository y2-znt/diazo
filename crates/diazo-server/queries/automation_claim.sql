update automations set next_run_at = $3
where id = $1 and next_run_at = $2
returning xmin::text as version
