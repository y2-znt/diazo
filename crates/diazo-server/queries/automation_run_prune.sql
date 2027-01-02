delete from automation_runs where id in (
  select id from automation_runs where automation_id = $1 and status <> 'running'
  order by started_at desc offset 100
)
