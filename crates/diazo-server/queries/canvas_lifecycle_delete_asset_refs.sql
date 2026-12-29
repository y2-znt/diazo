delete from asset_refs
where frame_id in (select id from frames where canvas_id = $1)
