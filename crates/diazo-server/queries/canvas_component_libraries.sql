select c.id as canvas_id, c.name as canvas_name,
       comp.id, comp.name as component_name, comp.description,
       comp.props::text as props, comp.slots::text as slots,
       comp.main_frame_id, comp.code::text as code, comp.source::text as source,
       origin.rev as origin_rev
from canvases c
join components comp on comp.canvas_id = c.id
left join components origin
  on origin.canvas_id = comp.source->>'canvasId'
 and origin.id = comp.source->>'componentId'
where c.id <> $2
  and (c.owner_id = $1
       or exists (select 1 from canvas_members m where m.canvas_id = c.id and m.user_id = $1)
       or (c.workspace_id is not null and exists (
             select 1 from workspace_members wm where wm.workspace_id = c.workspace_id and wm.user_id = $1)))
order by c.updated_at desc, c.created_at, c.id, comp.name, comp.id
