delete from canvas_members
where canvas_id = $1 and user_id = $2
returning user_id
