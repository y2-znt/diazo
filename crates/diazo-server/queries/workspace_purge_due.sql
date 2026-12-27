select w.id, w.purge_id as purge_id, w.name, w.stripe_customer_id, w.stripe_subscription_id, p.user_id as user_id
from workspaces w
left join workspace_purges p on p.user_id = w.purge_id
where w.purge_id is not null
order by w.id
