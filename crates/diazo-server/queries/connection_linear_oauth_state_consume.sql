delete from linear_oauth_states
where hash = $1 and user_id = $2 and expires_at > $3
returning verifier
