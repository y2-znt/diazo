with data as (select $2::jsonb as j)
update model_accounts set
    model = case when j ? 'model' then j->>'model' else model end,
    reasoning_effort = case when j ? 'reasoningEffort' then j->>'reasoningEffort' else reasoning_effort end,
    enabled = coalesce((j->>'enabled')::boolean, enabled),
    updated_at = $3
from data where user_id = $1 and kind = j->>'kind'
returning kind
