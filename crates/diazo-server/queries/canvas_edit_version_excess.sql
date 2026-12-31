select id, saved_at
from frame_versions
where frame_id = $1
order by saved_at desc, id
