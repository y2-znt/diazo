select id, task_id, canvas_id, agent_name, target_agent, from_name, from_user_id,
       text, at, delivered_at, claimed_by, completed_at, failed_at, failure_reason, runner
from feedback
where canvas_id = $1
order by at desc
