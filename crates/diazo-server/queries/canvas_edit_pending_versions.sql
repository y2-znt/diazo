select before_version_id
from run_frames
where frame_id = $1 and decision = 'pending'
