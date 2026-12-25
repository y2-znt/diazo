insert into notification_prefs (user_id, comment_emails, updated_at)
values ($1, $2, $3)
on conflict (user_id) do update
set comment_emails = excluded.comment_emails, updated_at = excluded.updated_at
