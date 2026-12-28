with data as (select $2::jsonb as j)
insert into model_accounts (
    user_id, kind, account_id, email, plan, access_token, refresh_token, expires_at,
    api_key, model, reasoning_effort, enabled, connected_at, updated_at
)
select $1, j->>'kind', j->>'accountId', j->>'email', j->>'plan', j->>'accessToken',
    j->>'refreshToken', (j->>'expiresAt')::bigint, j->>'apiKey', j->>'model',
    j->>'reasoningEffort', true, $3, $3
from data where exists (select 1 from "user" where id = $1)
on conflict (user_id, kind) do update set
    account_id = excluded.account_id, email = excluded.email, plan = excluded.plan,
    access_token = excluded.access_token, refresh_token = excluded.refresh_token,
    expires_at = excluded.expires_at, api_key = excluded.api_key,
    model = case when excluded.kind = 'chatgpt' then excluded.model else coalesce(model_accounts.model, excluded.model) end,
    reasoning_effort = case when excluded.kind = 'chatgpt' then excluded.reasoning_effort else model_accounts.reasoning_effort end,
    enabled = true, updated_at = excluded.updated_at
returning kind
