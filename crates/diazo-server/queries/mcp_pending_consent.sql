select app.name
from (
    select case
        when floor(extract(epoch from expires_at) * 1000)::bigint > $3::text::bigint
        then value::jsonb
    end as payload
    from verification
    where identifier = $1
    limit 2
) pending
left join oauth_application app
    on pending.payload->'userId' = to_jsonb($2::text)
    and pending.payload->'requireConsent' = 'true'::jsonb
    and jsonb_typeof(pending.payload->'clientId') = 'string'
    and app.client_id = pending.payload->>'clientId'
    and app.disabled is not true
