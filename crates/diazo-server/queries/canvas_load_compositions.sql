select id, canvas_id, page_id, duration, fps, width, height, poster_time,
       tracks::text as tracks, direction::text as direction, motion_blur::text as motion_blur,
       revision, created_at, updated_at, updated_by
from compositions
where canvas_id = $1
order by id
