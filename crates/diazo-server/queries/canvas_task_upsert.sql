insert into tasks (id, canvas_id, agent_name, owner, color, status, started_at, ended_at, auto,
                   queued_by, claimed_at, failed_at, failure_reason, pipeline, stage, attachments,
                   queued_by_user_id, kind, payload, scope, "references", frame_ids, runner, route,
                   route_agent, held_task)
values ($1, $2, $3, $4, $5, $6, $7, $8, $9,
        $10, $11, $12, $13, $14, $15, $16,
        $17, $18, $19, $20, $21, $22, $23, $24,
        $25, $26)
on conflict (id) do update set
  ended_at = excluded.ended_at,
  status = excluded.status,
  agent_name = excluded.agent_name,
  color = excluded.color,
  claimed_at = excluded.claimed_at,
  failed_at = excluded.failed_at,
  failure_reason = excluded.failure_reason,
  pipeline = excluded.pipeline,
  stage = excluded.stage,
  frame_ids = excluded.frame_ids,
  route = excluded.route,
  route_agent = excluded.route_agent,
  held_task = excluded.held_task
returning id
