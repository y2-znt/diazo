select id, canvas_id, page_id, kind, agent, owner_id, owner_name, state, title,
       frame_ids::text as frame_ids, model, effort, provider, attempt, tokens_in, tokens_out,
       cost_usd, error, created_at, started_at, ended_at, task_id, chat_message_id, thread_id,
       progress::text as progress, agent_run_id, route, route_agent, outcome
from runs
where canvas_id = $1
  and (nullif($2::text, '') is null or
       ($2::text = 'needs_me' and state in ('needs_input', 'needs_review')) or
       ($2::text = 'working' and state in ('queued', 'running')) or
       ($2::text = 'settled' and state in ('done', 'failed', 'stopped')))
  and (nullif($3::text, '') is null or agent = $3::text)
  and (nullif($4::text, '') is null or kind = $4::text)
  and (nullif($5::text, '') is null or thread_id = $5::text)
  and (nullif($6::text, '') is null or
       created_at < nullif($6::text, '')::bigint or
       (created_at = nullif($6::text, '')::bigint and id collate "C" < $7::text))
order by created_at desc, id collate "C" desc
limit $8::text::int
