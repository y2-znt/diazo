update canvases set pages = $2::jsonb, guides = $3::jsonb, updated_at = $4 where id = $1
