update canvases
set published_at = $2, description = $3, category = $4
where id = $1
