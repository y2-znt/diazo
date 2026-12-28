insert into session (id, token, user_id, expires_at, created_at, updated_at, ip_address, user_agent, impersonated_by)
select data.id, data.token, data.user_id, data.expires_at, data.created_at, data.updated_at,
       data.ip_address, data.user_agent, data.impersonated_by
from jsonb_to_record($1::text::jsonb) as data(
    id text, token text, user_id text, expires_at timestamp, created_at timestamp, updated_at timestamp,
    ip_address text, user_agent text, impersonated_by text)
returning row_to_json(session)::text as body
