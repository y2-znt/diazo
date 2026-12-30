select count(*)::int as n
from frames
where canvas_id = $1 and demo is not true
