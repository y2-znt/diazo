select c.id
from canvases c
where c.owner_id = $1
  and c.workspace_id is null
  and not exists (
    select 1 from canvas_members m where m.canvas_id = c.id and m.user_id <> $1
  )
order by c.id
