insert into reviews (id, canvas_id, page_id, status, author_name, author_user_id, created_at, sent_at, done_at)
values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
on conflict (id) do update set
  status = excluded.status,
  sent_at = excluded.sent_at,
  done_at = excluded.done_at
returning id
