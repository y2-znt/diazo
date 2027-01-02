update agent_jobs set progress = $2 where id = $1 and ended_at is null
