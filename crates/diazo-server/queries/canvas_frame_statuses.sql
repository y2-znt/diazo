select w.frame_statuses::text as frame_statuses
from canvases c
left join workspaces w on w.id = c.workspace_id
where c.id = $1
