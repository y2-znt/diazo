insert into local_agent_preferences (user_id, enabled, model, effort)
values ($1, $2, $3, $4)
on conflict (user_id) do update
set enabled = excluded.enabled, model = excluded.model, effort = excluded.effort
