delete from agent_jobs where ended_at < $1 or created_at < $2
