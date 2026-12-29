select description, visibility, index_state::text as index_state, rules_version, describe_items, disabled_at
from libraries
where canvas_id = $1
