update canvases
set published_at = null, description = null, category = null
where id = $1
