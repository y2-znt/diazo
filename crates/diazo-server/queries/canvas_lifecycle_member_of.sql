select canvas_id
from canvas_members
where user_id = $1
order by canvas_id
