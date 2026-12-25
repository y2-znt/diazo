select favorites::text as favorites, last_pick::text as last_pick
from agent_preferences
where user_id = $1
