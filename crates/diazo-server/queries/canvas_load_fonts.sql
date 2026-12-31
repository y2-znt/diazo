select f.id, f.workspace_id, f.owner_id, f.family, f.weight, f.style, f.format, f.asset_id, f.ext,
       f.file_name, f.size, f.uploaded_by, f.created_at
from fonts f
join canvases c on c.id = $1
where (c.workspace_id is not null and c.workspace_id <> '' and f.workspace_id = c.workspace_id)
   or ((c.workspace_id is null or c.workspace_id = '')
       and c.owner_id is not null and c.owner_id <> ''
       and f.workspace_id is null and f.owner_id = c.owner_id)
order by f.created_at, f.id
