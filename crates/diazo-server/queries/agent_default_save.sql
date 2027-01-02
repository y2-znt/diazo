insert into agent_defaults (user_id, provider, updated_at)
values ($1, $2, $3)
on conflict (user_id) do update
set provider = excluded.provider, updated_at = excluded.updated_at
