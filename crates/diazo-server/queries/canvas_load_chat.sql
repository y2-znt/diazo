select c.id, c.canvas_id, c.thread_id, c.from_name, c.from_user_id, c.agent, c.text,
       c.context::text as context, c.design::text as design, c.plan::text as plan,
       c.runner, c.at, c.for_agent, c.target_agent,
       c.claimed_by, c.claimed_at, c.answered_at, c.failed_at, c.failure_reason
from chat_messages c
where c.canvas_id = $1
  and (
    c.id in (
      select r.chat_message_id from runs r
      where r.canvas_id = $1 and r.state in ('queued', 'running', 'needs_input')
        and r.chat_message_id is not null
      union
      select coalesce(p.thread_id, p.id) from chat_messages p
      where p.canvas_id = $1 and p.id in (
        select r.chat_message_id from runs r
        where r.canvas_id = $1 and r.state in ('queued', 'running', 'needs_input')
          and r.chat_message_id is not null
      )
    )
    or (
      select count(*) from chat_messages newer
      where newer.canvas_id = $1 and newer.at > c.at
    ) < 200
  )
order by c.at desc
