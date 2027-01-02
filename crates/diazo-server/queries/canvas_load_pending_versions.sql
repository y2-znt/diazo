select frame_id, before_version_id
from run_frames
where decision = 'pending' and before_version_id is not null
  and (canvas_id = $1 or frame_id in (select id from frames where canvas_id = $1))
