insert into automations (id, owner_id, name, enabled, schedule, steps, trigger, approval_since, next_run_at, created_at, updated_at)
values ($1, $2, $3, $4, $5::text::jsonb, $6::text::jsonb, $7::text::jsonb, $8, $9, $10, $11)
