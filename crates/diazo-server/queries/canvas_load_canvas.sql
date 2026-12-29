select id, name, pages::text as pages, guides::text as guides, token_themes::text as token_themes,
       owner_id, link_access, published_at, description, category, copy_count,
       workspace_id, thumbnail_frame_id, created_at, updated_at,
       (select w.frame_statuses::text from workspaces w where w.id = canvases.workspace_id) as workspace_frame_statuses
from canvases
where id = $1
