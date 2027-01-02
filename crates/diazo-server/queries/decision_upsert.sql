insert into decisions (id, canvas_id, text, summary, source, frame_id, from_name, agent_name, at, distilled_at)
values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
on conflict (id) do update set summary = excluded.summary, distilled_at = excluded.distilled_at
