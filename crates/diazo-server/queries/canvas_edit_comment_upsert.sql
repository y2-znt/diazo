insert into comments (id, canvas_id, frame_id, element_id, element_origin, selector, snippet, page_id,
                      x, y, from_name, from_user_id, text, at, for_agent, target_agent,
                      claimed_by, claimed_at, failed_at, failure_reason, resolved_by, resolved_at,
                      parent_id, time_start, time_end, ink, intent, targets, refs, review_id)
values ($1, $2, $3, $4, $5::jsonb, $6, $7, $8,
        $9, $10, $11, $12, $13, $14, $15, $16,
        $17, $18, $19, $20, $21, $22,
        $23, $24, $25, $26::jsonb, $27, $28::jsonb, $29::jsonb, $30)
on conflict (id) do update set
  frame_id = excluded.frame_id,
  element_id = excluded.element_id,
  element_origin = excluded.element_origin,
  selector = excluded.selector,
  snippet = excluded.snippet,
  page_id = excluded.page_id,
  x = excluded.x,
  y = excluded.y,
  for_agent = excluded.for_agent,
  claimed_by = excluded.claimed_by,
  claimed_at = excluded.claimed_at,
  failed_at = excluded.failed_at,
  failure_reason = excluded.failure_reason,
  resolved_by = excluded.resolved_by,
  resolved_at = excluded.resolved_at,
  time_start = excluded.time_start,
  time_end = excluded.time_end,
  text = excluded.text,
  ink = excluded.ink,
  intent = excluded.intent,
  targets = excluded.targets,
  refs = excluded.refs,
  review_id = excluded.review_id
where comments.canvas_id = excluded.canvas_id
returning id
