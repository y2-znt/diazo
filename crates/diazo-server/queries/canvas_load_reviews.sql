select id, status, json_strip_nulls(json_build_object(
 'id', id, 'canvasId', canvas_id, 'pageId', page_id, 'status', status,
 'authorName', author_name, 'authorUserId', author_user_id, 'createdAt', created_at,
 'sentAt', sent_at, 'doneAt', done_at
))::text as room_review
from reviews
where canvas_id = $1
order by created_at desc, id
