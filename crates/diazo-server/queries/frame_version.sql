select canvas_id, html, width, height, saved_at, saved_by, saved_by_kind, run_id
from frame_versions
where id = $1 and frame_id = $2
