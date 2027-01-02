select canvas_id, name, type, value, themes::text as themes, description, "order", updated_at, updated_by
from design_tokens
where canvas_id = $1
order by "order", name
