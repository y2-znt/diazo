select id, canvas_id, frame_id, element_id, element_origin::text as element_origin, selector,
       snippet, page_id, x, y, from_name, from_user_id, text, at, for_agent,
       target_agent, claimed_by, claimed_at, failed_at, failure_reason,
       resolved_by, resolved_at, parent_id, time_start, time_end,
       ink::text as ink, intent, targets::text as targets, refs::text as refs, review_id
from comments
where canvas_id = $1
order by at desc, id
