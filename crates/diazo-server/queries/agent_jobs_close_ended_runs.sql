update agent_jobs set ended_at = $1, state = null, last_call = null
where ended_at is null and run_id in (select id from runs where state not in ('queued', 'running'))
