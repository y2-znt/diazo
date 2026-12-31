insert into scene_media (id, canvas_id, page_id, asset_id, kind, trim_in, trim_out, cuts,
                         beats, transcript, generation, created_at, updated_at)
values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10::jsonb, $11::jsonb, $12, $13)
on conflict (page_id, asset_id) do update set
  kind = excluded.kind,
  trim_in = excluded.trim_in,
  trim_out = excluded.trim_out,
  cuts = excluded.cuts,
  beats = excluded.beats,
  transcript = excluded.transcript,
  generation = excluded.generation,
  updated_at = excluded.updated_at
where scene_media.canvas_id = excluded.canvas_id
returning id, created_at
