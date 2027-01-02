insert into design_tokens (canvas_id, name, type, value, themes, description, "order", updated_at, updated_by)
values ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9)
