select run_id, seq, at, type, payload::text as payload
from run_events
where run_id = $1 and seq > $2::text::bigint and seq < 2147483647
order by seq asc
limit $3::text::int
