with
  notifications as (delete from notification_prefs where user_id = $1),
  local_agents as (delete from local_agent_preferences where user_id = $1),
  acp_agents as (delete from acp_agent_preferences where user_id = $1),
  defaults as (delete from agent_defaults where user_id = $1),
  keys as (delete from agent_keys where user_id = $1)
delete from agent_preferences where user_id = $1
