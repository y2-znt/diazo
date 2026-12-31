insert into feedback (id, task_id, canvas_id, agent_name, target_agent, from_name, from_user_id,
                      text, at, delivered_at, claimed_by, completed_at, failed_at, failure_reason, runner)
values ($1, $2, $3, $4, $5, $6, $7,
        $8, $9, $10, $11, $12, $13, $14, $15)
on conflict (id) do update set
  delivered_at = excluded.delivered_at,
  claimed_by = excluded.claimed_by,
  completed_at = excluded.completed_at,
  failed_at = excluded.failed_at,
  failure_reason = excluded.failure_reason
returning id
