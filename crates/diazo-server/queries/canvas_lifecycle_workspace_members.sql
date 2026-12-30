select user_id
from workspace_members
where workspace_id = $1
order by added_at, user_id
