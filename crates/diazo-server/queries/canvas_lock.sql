select pg_advisory_xact_lock(hashtextextended('canvas:' || $1, 0))
