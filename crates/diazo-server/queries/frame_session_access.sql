select s.user_id,
       u.name as user_name,
       u.image as user_image,
       (extract(epoch from s.expires_at) * 1000)::bigint as expires_at_ms,
       s.impersonated_by is not null as impersonated,
       f.canvas_id,
       c.id is not null as exists,
       c.owner_id,
       c.link_access,
       c.workspace_id,
       exists (
         select 1
         from canvas_members m
         where m.canvas_id = c.id and m.user_id = s.user_id
       ) as member,
       exists (
         select 1
         from workspace_members wm
         join workspaces w on w.id = wm.workspace_id
         where wm.workspace_id = c.workspace_id
           and wm.user_id = s.user_id
           and wm.role in ('owner', 'admin', 'member')
       ) as workspace_member,
       exists (
         select 1
         from workspace_members wm
         join workspaces w on w.id = wm.workspace_id
         where wm.workspace_id = c.workspace_id
           and wm.user_id = s.user_id
           and wm.role in ('owner', 'admin')
       ) as workspace_admin
from "session" s
join "user" u on u.id = s.user_id
left join frames f on f.id = $2
left join canvases c on c.id = f.canvas_id
where s.token = $1
