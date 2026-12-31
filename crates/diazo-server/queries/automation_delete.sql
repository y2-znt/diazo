delete from automations where id = $1 and owner_id = $2 returning id
