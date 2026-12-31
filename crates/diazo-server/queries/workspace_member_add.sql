insert into workspace_members (workspace_id, user_id, role, added_by, added_at)
values ($1, $2, $3, $4, $5)
on conflict (workspace_id, user_id) do nothing
returning user_id
