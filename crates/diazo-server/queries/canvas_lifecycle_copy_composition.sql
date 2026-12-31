insert into compositions (id, canvas_id, page_id, duration, fps, width, height, poster_time, tracks,
                          direction, motion_blur, revision, created_at, updated_at, updated_by)
values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11::jsonb, $12, $13, $14, $15)
