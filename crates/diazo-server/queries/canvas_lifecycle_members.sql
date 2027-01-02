select user_id
from canvas_members
where canvas_id = $1
order by added_at, user_id
