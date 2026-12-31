insert into agent_keys (user_id, id, secret_hash, name, start, created_at)
select $1, $2, $3, $4, $5, $6
where (select count(*) from agent_keys where user_id = $1) < 25
returning id
