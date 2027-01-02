select id, text, summary, source, frame_id, from_name, agent_name, at, distilled_at
from decisions
where canvas_id = $1
order by at desc
limit 100
