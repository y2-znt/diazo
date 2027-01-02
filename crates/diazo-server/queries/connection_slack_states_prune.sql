delete from slack_oauth_states
where expires_at < $1
