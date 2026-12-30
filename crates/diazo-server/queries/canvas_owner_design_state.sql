select 'page' as kind,
       value->>'id' as id,
       case when jsonb_typeof(value->'name') = 'string' then value->>'name' else '' end as name,
       null::text as page_id,
       null::bigint as updated_at,
       (at - 1)::bigint as position
from canvases,
     jsonb_array_elements(
       case
         when jsonb_typeof(canvases.pages) = 'array' and jsonb_array_length(canvases.pages) > 0
           then canvases.pages
         else jsonb_build_array(jsonb_build_object('id', canvases.id || ':page1', 'name', 'Page 1'))
       end
     ) with ordinality as items(value, at)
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
union all
select 'canvas',
       id,
       null::text,
       null::text,
       updated_at,
       null::bigint
from canvases
where id = $1
