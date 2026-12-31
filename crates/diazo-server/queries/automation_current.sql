select id, owner_id, name, enabled, schedule::text as schedule, steps::text as steps, trigger::text as trigger,
       approval_since, xmin::text as version
from automations
where id = $1 and owner_id = $2
