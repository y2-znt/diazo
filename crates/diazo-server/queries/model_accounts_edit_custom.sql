with data as (select $2::jsonb as j)
update model_accounts set
    custom = j->'custom',
    api_key = case when j ? 'apiKey' then j->>'apiKey' else api_key end,
    custom_headers = case when j ? 'customHeaders' then j->>'customHeaders' else custom_headers end,
    updated_at = $3
from data where user_id = $1 and kind = j->>'kind'
returning kind
