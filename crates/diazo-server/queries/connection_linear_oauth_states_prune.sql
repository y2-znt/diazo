delete from linear_oauth_states
where expires_at < $1
