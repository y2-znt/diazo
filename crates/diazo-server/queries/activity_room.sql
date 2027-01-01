select id, actor_name, actor_kind, actor_color, message, frame_id, at, run_id
from activity
where canvas_id = $1
order by at desc
limit 100
