select distinct frame_id, canvas_id
from frame_versions
where run_id = $1
