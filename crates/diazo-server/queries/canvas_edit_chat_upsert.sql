insert into chat_messages (id, canvas_id, thread_id, from_name, from_user_id, agent, text,
                            context, design, plan, runner, at, for_agent, target_agent,
                            claimed_by, claimed_at, answered_at, failed_at, failure_reason)
values ($1, $2, $3, $4, $5, $6, $7,
        $8::jsonb, $9::jsonb, $10::jsonb, $11, $12, $13, $14,
        $15, $16, $17, $18, $19)
on conflict (id) do update set
  thread_id = excluded.thread_id,
  from_name = excluded.from_name,
  from_user_id = excluded.from_user_id,
  agent = excluded.agent,
  text = excluded.text,
  context = excluded.context,
  design = excluded.design,
  plan = excluded.plan,
  runner = excluded.runner,
  at = excluded.at,
  for_agent = excluded.for_agent,
  target_agent = excluded.target_agent,
  claimed_by = excluded.claimed_by,
  claimed_at = excluded.claimed_at,
  answered_at = excluded.answered_at,
  failed_at = excluded.failed_at,
  failure_reason = excluded.failure_reason
where chat_messages.canvas_id = excluded.canvas_id
returning id
