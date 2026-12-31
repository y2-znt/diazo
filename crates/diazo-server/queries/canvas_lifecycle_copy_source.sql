select id, name, pages::text as pages, guides::text as guides, token_themes::text as token_themes,
       thumbnail_frame_id, created_at, updated_at
from canvases
where id = $1
