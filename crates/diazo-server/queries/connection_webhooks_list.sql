select w.id, w.url, w.events::text as events, w.enabled, w.created_at,
       w.last_status, w.last_at, w.last_error, w.failures,
       w.canvas_id, w.created_by_agent, c.name as canvas_name
from webhooks w
left join canvases c on c.id = w.canvas_id
where w.user_id = $1
order by w.created_at desc
