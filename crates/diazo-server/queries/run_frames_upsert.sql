insert into run_frames (run_id, frame_id, canvas_id, name, created, before_version_id, after_version_id,
                        executions, decision, decided_by, decided_by_name, decided_at, removed, touched_at)
values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13::jsonb, $14)
on conflict (run_id, frame_id) do update set
  canvas_id = excluded.canvas_id,
  name = excluded.name,
  created = excluded.created,
  before_version_id = excluded.before_version_id,
  after_version_id = excluded.after_version_id,
  executions = excluded.executions,
  decision = excluded.decision,
  decided_by = excluded.decided_by,
  decided_by_name = excluded.decided_by_name,
  decided_at = excluded.decided_at,
  removed = excluded.removed,
  touched_at = excluded.touched_at
