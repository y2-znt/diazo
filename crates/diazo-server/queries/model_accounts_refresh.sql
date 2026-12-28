with data as (select $2::jsonb as j)
update model_accounts set
    access_token = j->>'accessToken', refresh_token = j->>'refreshToken',
    expires_at = (j->>'expiresAt')::bigint,
    account_id = coalesce(j->>'accountId', account_id),
    plan = coalesce(j->>'plan', plan), updated_at = $3
from data where user_id = $1 and kind = 'chatgpt' and refresh_token = $4
returning kind
