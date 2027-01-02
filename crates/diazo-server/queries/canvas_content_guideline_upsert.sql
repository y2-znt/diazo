insert into guidelines (canvas_id, name, markdown, title, updated_at, updated_by, x, y)
values ($1, $2, $3, $4, $5, $6, $7, $8)
on conflict (canvas_id, name) do update set
  markdown = excluded.markdown,
  title = excluded.title,
  updated_at = excluded.updated_at,
  updated_by = excluded.updated_by,
  x = excluded.x,
  y = excluded.y
