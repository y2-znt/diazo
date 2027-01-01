select id, canvas_id, kind, agent, label, provider, models::text as models,
       input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
       cost_usd, cost_estimated, outcome, started_at, ended_at
from agent_runs
where canvas_id = $1
order by started_at desc
limit 200
