insert into components (canvas_id, id, name, description, template, css, raw_css, head, props, slots,
                        rev, main_frame_id, code, source, history, created_at, updated_at, updated_by)
values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10::jsonb,
        $11, $12, $13::jsonb, $14::jsonb, $15::jsonb, $16, $17, $18)
on conflict (canvas_id, id) do update set
  name = excluded.name,
  description = excluded.description,
  template = excluded.template,
  css = excluded.css,
  raw_css = excluded.raw_css,
  head = excluded.head,
  props = excluded.props,
  slots = excluded.slots,
  rev = excluded.rev,
  main_frame_id = excluded.main_frame_id,
  code = excluded.code,
  source = excluded.source,
  history = excluded.history,
  updated_at = excluded.updated_at,
  updated_by = excluded.updated_by
