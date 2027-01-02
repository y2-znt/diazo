select id, name, start, created_at, last_used_at from agent_keys where user_id = $1 order by created_at desc
