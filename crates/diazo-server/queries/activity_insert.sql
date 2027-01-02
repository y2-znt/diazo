insert into activity (id, canvas_id, actor_name, actor_kind, actor_color, message, frame_id, at, run_id)
values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
on conflict (id) do nothing
