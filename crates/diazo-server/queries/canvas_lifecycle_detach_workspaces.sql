update canvases
set workspace_id = null
where workspace_id = any(string_to_array($1, ','))
