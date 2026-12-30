insert into canvases (id, name, pages, owner_id, workspace_id, copy_count, created_at, updated_at)
values ($1, $2, $3::jsonb, $4, $5, 0, $6, $7)
