update workspaces set stripe_customer_id = $2 where id = $1 returning id
