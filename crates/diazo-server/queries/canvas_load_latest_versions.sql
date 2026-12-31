select distinct on (frame_id) frame_id, id, saved_at, html, width, height, run_id
from frame_versions
where canvas_id = $1 or frame_id in (select id from frames where canvas_id = $1)
order by frame_id, saved_at desc, id
