select name, description, markdown, updated_at, updated_by
from canvas_skills
where canvas_id = $1
order by name
