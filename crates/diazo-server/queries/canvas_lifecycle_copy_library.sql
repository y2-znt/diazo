select description, rules_version, describe_items
from libraries
where canvas_id = $1 and disabled_at is null
