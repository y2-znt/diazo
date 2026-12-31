select name, markdown, title, updated_at, updated_by, x, y
from guidelines
where canvas_id = $1
order by name
