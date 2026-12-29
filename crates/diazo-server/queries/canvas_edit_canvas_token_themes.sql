update canvases set token_themes = $2::jsonb, updated_at = $3 where id = $1
