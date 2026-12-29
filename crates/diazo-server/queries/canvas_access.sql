select c.owner_id,
       c.link_access,
       c.workspace_id,
       exists (
         select 1
         from canvas_members m
         where m.canvas_id = c.id and m.user_id = $2
       ) as member,
       exists (
         select 1
         from workspace_members wm
         join workspaces w on w.id = wm.workspace_id
         where wm.workspace_id = c.workspace_id
           and wm.user_id = $2
           and wm.role in ('owner', 'admin', 'member')
       ) as workspace_member,
       exists (
         select 1
         from workspace_members wm
         join workspaces w on w.id = wm.workspace_id
         where wm.workspace_id = c.workspace_id
           and wm.user_id = $2
           and wm.role in ('owner', 'admin')
       ) as workspace_admin
from canvases c
where c.id = $1
