select c.id, c.name, c.owner_id, c.workspace_id, c.created_at, c.updated_at,
       (select count(*)::int from frames f where f.canvas_id = c.id) as frame_count,
       case
         when c.thumbnail_frame_id is not null
              and exists (select 1 from frames t where t.id = c.thumbnail_frame_id and t.canvas_id = c.id)
           then c.thumbnail_frame_id
         else (
           select f.id from frames f where f.canvas_id = c.id
           order by f.updated_at desc, coalesce(f.z, f.created_at) asc, f.created_at asc, f.id asc
           limit 1
         )
       end as preview_frame_id
from canvases c
where c.owner_id = $1
   or exists (select 1 from canvas_members m where m.canvas_id = c.id and m.user_id = $1)
   or (c.workspace_id is not null and exists (
         select 1 from workspace_members wm where wm.workspace_id = c.workspace_id and wm.user_id = $1
       ))
order by c.updated_at desc, c.id
