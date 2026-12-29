select id, pages::text as pages, guides::text as guides, token_themes::text as token_themes, updated_at
from canvases
where id = $1
