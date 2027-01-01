select id, canvas_id, name
from frames
where id = $1
limit 1
