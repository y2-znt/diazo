select j.owner, j.token_hash, j.ended_at, r.lease_owner, r.lease_until
from agent_jobs j
inner join runs r on r.id = j.run_id
where j.id = $1
