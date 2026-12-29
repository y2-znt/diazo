insert into canvases (id, name, pages, guides, token_themes, owner_id, link_access, published_at,
                      description, category, copy_count, workspace_id, thumbnail_frame_id,
                      created_at, updated_at)
values ($1, $2, $3::jsonb, $4::jsonb, $5::jsonb, $6, null, null, null, null, 0, $7, $8, $9, $10)
