select id, name, description, template, css, raw_css,
       head::text as head, props::text as props, slots::text as slots,
       rev, main_frame_id, code::text as code, source::text as source, history::text as history,
       created_at, updated_at, updated_by
from components
where canvas_id = $1
order by name, id
