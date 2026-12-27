insert into agent_preferences (user_id, favorites, updated_at)
values ($1, $2::jsonb, $3)
on conflict (user_id) do update
set favorites = excluded.favorites, updated_at = excluded.updated_at
returning favorites::text as favorites, last_pick::text as last_pick
