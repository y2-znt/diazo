select html, width, height, run_id
from frame_versions
where frame_id = $1
order by saved_at desc
limit 1
