delete from agent_keys where user_id = $1 and id = $2
returning id
