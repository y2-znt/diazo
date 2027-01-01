select state,
       (count(*) filter (where
          (nullif($2::text, '') is null or agent = $2::text) and
          (nullif($3::text, '') is null or kind = $3::text) and
          (nullif($4::text, '') is null or thread_id = $4::text)))::int as listed,
       (count(*) filter (where
          nullif($5::text, '') is not null and created_at >= nullif($5::text, '')::bigint))::int as recent,
       sum(cost_usd) filter (where
          nullif($5::text, '') is not null and created_at >= nullif($5::text, '')::bigint) as cost
from runs
where canvas_id = $1
group by state
