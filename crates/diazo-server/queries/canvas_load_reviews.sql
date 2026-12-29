select id, status
from reviews
where canvas_id = $1
order by created_at desc, id
