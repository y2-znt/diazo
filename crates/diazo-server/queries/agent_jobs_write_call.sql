update agent_jobs set last_call = $2::text::jsonb where id = $1 and ended_at is null
