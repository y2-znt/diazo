select id, owner_id, name, enabled, trigger::text as trigger, steps::text as steps, approval_since
from automations where id = $1 for update
