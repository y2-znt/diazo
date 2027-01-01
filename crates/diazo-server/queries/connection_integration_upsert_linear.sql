insert into integrations (id, user_id, provider, access_token, expires_at, account_name, accounts, connected_at, updated_at)
values ($1, $2, 'linear', $3, null, $4, '[]'::jsonb, $5, $5)
on conflict (user_id, provider) do update set
    access_token = excluded.access_token,
    expires_at = excluded.expires_at,
    account_name = excluded.account_name,
    accounts = excluded.accounts,
    connected_at = excluded.connected_at,
    updated_at = excluded.updated_at
