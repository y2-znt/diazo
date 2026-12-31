with data as (select $2::jsonb as j)
insert into model_accounts (
    user_id, kind, api_key, custom, custom_headers, model, enabled, connected_at, updated_at
)
select $1, j->>'kind', j->>'apiKey', j->'custom', j->>'customHeaders', j->>'model', true, $3, $3
from data
where exists (select 1 from "user" where id = $1)
  and (select count(*) from model_accounts where user_id = $1 and kind like 'custom:%') < $4
returning kind
