select id, frame_id, canvas_id, width, height, saved_at, saved_by, saved_by_kind, run_id,
       length(html)::bigint as html_bytes
from frame_versions
where frame_id = $1
order by saved_at desc, id
