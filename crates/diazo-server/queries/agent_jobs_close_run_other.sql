update agent_jobs set ended_at = $3, state = null, last_call = null where run_id = $1 and id <> $2 and ended_at is null
