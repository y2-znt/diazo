select id, canvas_id, page_id, name, x, y, width, height, created_at, updated_at, updated_by,
       demo, hidden, locked, z, rotation, approval::text as approval, lint::text as lint, checks::text as checks
from frames
where canvas_id = $1
order by created_at, id
