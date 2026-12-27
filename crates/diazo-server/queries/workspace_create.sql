insert into workspaces (id, name, owner_id, status, plan, interval, seats, stripe_customer_id, stripe_subscription_id, current_period_end, cancel_at_period_end, billing_event_at, frame_statuses, purge_id, created_at, updated_at)
values ($1, $2, $3, 'inactive', null, null, 0, null, null, null, false, null, null,
  (select user_id from workspace_purges where user_id = $3), $4, $4)
