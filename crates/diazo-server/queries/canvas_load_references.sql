select id, frame_id, title, html, width, height, pinned_by, pinned_at
from memory_references
where canvas_id = $1
order by pinned_at desc, id
