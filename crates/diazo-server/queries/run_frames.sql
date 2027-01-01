select run_id, frame_id, canvas_id, name, created, before_version_id, after_version_id,
       executions::text as executions, decision, decided_by, decided_by_name, decided_at, touched_at
from run_frames
where run_id = $1
