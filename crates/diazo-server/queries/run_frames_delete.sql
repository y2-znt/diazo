delete from run_frames where run_id = $1 and frame_id = any($2)
