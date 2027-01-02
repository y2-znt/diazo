update agent_jobs set ended_at = $2, state = null, last_call = null where run_id = $1 and ended_at is null
