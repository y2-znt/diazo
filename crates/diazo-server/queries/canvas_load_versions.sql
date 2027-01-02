select id, frame_id, canvas_id, saved_at, saved_by, saved_by_kind, run_id
from frame_versions
where canvas_id = $1 or frame_id in (select id from frames where canvas_id = $1)
order by frame_id, saved_at desc, id
