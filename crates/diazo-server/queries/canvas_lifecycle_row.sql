select c.id, c.name, c.pages::text as pages, c.guides::text as guides, c.token_themes::text as token_themes,
       c.owner_id, c.link_access, c.published_at, c.description, c.category, c.copy_count,
       c.workspace_id, c.thumbnail_frame_id, c.created_at, c.updated_at,
       exists (
         select 1 from canvas_members m where m.canvas_id = c.id and m.user_id = $2
       ) as member,
       exists (
         select 1 from workspace_members wm
         where wm.workspace_id = c.workspace_id and wm.user_id = $2
           and wm.role in ('owner', 'admin', 'member')
       ) as workspace_member,
       exists (
         select 1 from workspace_members wm
         where wm.workspace_id = c.workspace_id and wm.user_id = $2
           and wm.role in ('owner', 'admin')
       ) as workspace_admin
from canvases c
where c.id = $1
