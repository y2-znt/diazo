select id, canvas_id, page_id, kind, agent, owner_id, owner_name, state, title,
       frame_ids::text as frame_ids, model, effort, provider, attempt, tokens_in, tokens_out,
       cost_usd, error, created_at, started_at, ended_at, task_id, chat_message_id, thread_id,
       progress::text as progress, agent_run_id, route, route_agent, outcome
from runs
where canvas_id = $1 and state in ('failed', 'stopped') and created_at > $2::text::bigint
order by created_at desc
limit 50
