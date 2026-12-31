select name, connected_at
from linear_installations
where user_id = $1
