insert into agent_preferences (user_id, last_pick, updated_at)
values ($1, $2::jsonb, $3)
on conflict (user_id) do update
set last_pick = excluded.last_pick, updated_at = excluded.updated_at
returning favorites::text as favorites, last_pick::text as last_pick
