select t.client_id,
       coalesce(a.name, 'Unknown client') as name,
       min(floor(extract(epoch from t.created_at) * 1000))::bigint as connected_at,
       max(floor(extract(epoch from greatest(t.created_at, t.updated_at)) * 1000))::bigint as last_used_at
from oauth_access_token t
left join oauth_application a on a.client_id = t.client_id
where t.user_id = $1
group by t.client_id, a.name
having max(floor(extract(epoch from greatest(t.access_token_expires_at, t.refresh_token_expires_at)) * 1000)) > $2::bigint
order by last_used_at desc
