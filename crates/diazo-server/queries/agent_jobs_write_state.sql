update agent_jobs set state = $2::text::jsonb where id = $1 and ended_at is null
