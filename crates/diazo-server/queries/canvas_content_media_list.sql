select id, canvas_id, page_id, asset_id, kind, trim_in, trim_out, cuts::text as cuts,
       beats::text as beats, transcript::text as transcript, generation::text as generation,
       created_at, updated_at
from scene_media
where canvas_id = $1 and page_id = $2
