select account_name, accounts::text as accounts, connected_at, expires_at
from integrations
where user_id = $1 and provider = $2
