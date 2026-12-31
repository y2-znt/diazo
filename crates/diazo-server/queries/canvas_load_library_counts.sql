select count(*) filter (where parent_id is null)::bigint as items,
       count(*) filter (where parent_id is not null)::bigint as variants
from library_items
where canvas_id = $1
