select name, connected_at
from slack_installations
where user_id = $1
