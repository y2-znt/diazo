insert into canvas_members (canvas_id, user_id, added_by, added_at)
values ($1, $2, $3, $4)
on conflict (canvas_id, user_id) do nothing
returning user_id
