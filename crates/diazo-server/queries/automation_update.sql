update automations
set name = $3, enabled = $4, schedule = $5::text::jsonb, steps = $6::text::jsonb, trigger = $7::text::jsonb,
    approval_since = $8, next_run_at = $9, updated_at = $10
where id = $1 and owner_id = $2 and xmin::text = $11
returning id
