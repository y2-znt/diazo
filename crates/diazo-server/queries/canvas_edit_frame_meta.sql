update frames set
  page_id = $3,
  name = $4,
  x = $5,
  y = $6,
  width = $7,
  height = $8,
  updated_at = $9,
  updated_by = $10,
  demo = $11,
  hidden = $12,
  locked = $13,
  z = $14,
  rotation = $15,
  approval = $16::jsonb,
  lint = $17::jsonb,
  checks = $18::jsonb
where id = $1 and canvas_id = $2
