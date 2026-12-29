insert into frames (id, canvas_id, page_id, name, x, y, width, height, html, created_at, updated_at, updated_by,
                    demo, hidden, locked, z, rotation, approval, lint, checks)
values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
        $13, $14, $15, $16, $17, $18::jsonb, $19::jsonb, $20::jsonb)
