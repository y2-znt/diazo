delete from guideline_versions
where canvas_id = $1 and name = $2
  and id in (
    select id from guideline_versions
    where canvas_id = $1 and name = $2
    order by saved_at desc
    offset 50
  )
