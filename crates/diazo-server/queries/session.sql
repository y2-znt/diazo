select s.user_id, u.name as user_name, u.image as user_image, (extract(epoch from s.expires_at) * 1000)::bigint as expires_at_ms,
       s.impersonated_by is not null as impersonated
from "session" s
join "user" u on u.id = s.user_id
where s.token = $1
