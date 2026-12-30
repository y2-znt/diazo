delete from composition_versions
where composition_id in (select id from compositions where canvas_id = $1 and page_id = $2)
