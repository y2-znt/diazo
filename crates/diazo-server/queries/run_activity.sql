select id, canvas_id, actor_name, actor_kind, actor_color, message, frame_id, at, run_id
from activity
where run_id = $1
order by at
