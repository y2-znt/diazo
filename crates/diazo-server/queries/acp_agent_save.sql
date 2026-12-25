insert into acp_agent_preferences (user_id, agent, enabled, model, effort)
values ($1, $2, $3, $4, $5)
on conflict (user_id, agent) do update
set enabled = excluded.enabled, model = excluded.model, effort = excluded.effort
