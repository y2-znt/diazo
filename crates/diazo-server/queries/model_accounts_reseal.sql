with data as (select $3::jsonb as j, $4::jsonb as original)
update model_accounts set
    access_token = j->>'access_token', refresh_token = j->>'refresh_token',
    api_key = j->>'api_key', custom_headers = j->>'custom_headers'
from data where user_id = $1 and kind = $2
    and jsonb_build_array(access_token, refresh_token, api_key, custom_headers) = original
returning kind
