select id, page_id, z, created_at, x, width
from frames
where canvas_id = $1
