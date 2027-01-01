select rf.run_id, rf.frame_id, rf.created, rf.decision
from run_frames rf
join runs r on r.id = rf.run_id
where rf.canvas_id = $1 and rf.decision = 'pending'
  and r.state <> 'done'
  and (r.created_at > $2::text::bigint or r.state in ('queued', 'running', 'needs_input'))
