insert into integrations (id, user_id, provider, access_token, expires_at, account_name, accounts, connected_at, updated_at)
values ($1, $2, 'meta', $3, $4, $5, $6::jsonb, $7, $8)
on conflict (user_id, provider) do update set
    access_token = excluded.access_token,
    expires_at = excluded.expires_at,
    account_name = excluded.account_name,
    accounts = excluded.accounts,
    updated_at = excluded.updated_at
