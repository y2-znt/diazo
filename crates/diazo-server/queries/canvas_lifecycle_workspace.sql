select w.id, w.name, w.status,
       exists (
         select 1 from workspace_members wm where wm.workspace_id = w.id and wm.user_id = $2
       ) as member
from workspaces w
where w.id = $1
