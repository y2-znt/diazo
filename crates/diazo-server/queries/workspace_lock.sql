select pg_advisory_xact_lock(hashtext('workspaces:' || $1))
