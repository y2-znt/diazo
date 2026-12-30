select 'page' as kind,
       value->>'id' as id,
       value->>'name' as name,
       null::text as page_id,
       null::bigint as updated_at,
       (at - 1)::bigint as position
from canvases,
     jsonb_array_elements(coalesce(canvases.pages, '[]'::jsonb)) with ordinality as items(value, at)
where canvases.id = $1
union all
select 'frame',
       id,
       null::text,
       page_id,
       updated_at,
       null::bigint
from frames
where canvas_id = $1
