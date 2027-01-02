insert into design_tokens (canvas_id, name, type, value, themes, description, "order", updated_at, updated_by)
values ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9)
on conflict (canvas_id, name) do update set
  type = excluded.type,
  value = excluded.value,
  themes = excluded.themes,
  description = excluded.description,
  "order" = excluded."order",
  updated_at = excluded.updated_at,
  updated_by = excluded.updated_by
