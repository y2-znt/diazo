select distinct automation_id as id from automation_runs where status = 'running'
union
select id from automations where enabled = true and trigger->>'type' = 'approval'
