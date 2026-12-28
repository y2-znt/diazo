select pg_advisory_xact_lock(hashtext('model-accounts:' || $1))
