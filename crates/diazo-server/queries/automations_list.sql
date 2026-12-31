select a.id, a.name, a.enabled, a.trigger::text as trigger, a.schedule::text as schedule,
       a.steps::text as steps, a.next_run_at, a.created_at, a.updated_at,
       r.id as last_id, r.started_at as last_started_at, r.status as last_status,
       r.summary as last_summary, r.failure as last_failure
from automations a
left join lateral (
  select id, started_at, status, summary, failure
  from automation_runs
  where automation_id = a.id
  order by started_at desc
  limit 1
) r on true
where a.owner_id = $1
order by a.updated_at desc
