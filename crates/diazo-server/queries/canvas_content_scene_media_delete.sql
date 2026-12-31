delete from scene_media
where canvas_id = $1 and id = $2 and page_id = $3
returning id
