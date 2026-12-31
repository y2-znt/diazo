select id, canvas_id, agent_name, owner, color, status, started_at, ended_at, auto,
       queued_by, claimed_at, failed_at, failure_reason, pipeline, stage, attachments,
       queued_by_user_id, kind, payload, scope, "references", frame_ids, runner, route,
       route_agent, held_task
from tasks
where canvas_id = $1
order by started_at desc
