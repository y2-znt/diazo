update workspaces set purge_id = null where purge_id = $1 returning id
