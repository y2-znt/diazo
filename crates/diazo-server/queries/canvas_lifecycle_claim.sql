update canvases
set owner_id = $2
where id = $1 and (owner_id is null or owner_id = '')
returning id
