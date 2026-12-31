insert into components (canvas_id, id, name, description, template, css, raw_css, head, props, slots,
                        rev, main_frame_id, code, source, history, created_at, updated_at, updated_by)
values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10::jsonb, $11, $12, $13::jsonb,
        $14::jsonb, $15::jsonb, $16, $17, $18)
