update session
set expires_at = coalesce($2::text::timestamp, expires_at), updated_at = $3::text::timestamp
where token = $1
returning row_to_json(session)::text as body
