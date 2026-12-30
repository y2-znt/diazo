update canvases set pages = $2::jsonb, updated_at = $3 where id = $1
