select m.user_id, m.role, m.added_at, u.name, u.email, u.image from workspace_members m left join "user" u on u.id = m.user_id where m.workspace_id = $1 and m.role in ('owner', 'admin', 'member')
