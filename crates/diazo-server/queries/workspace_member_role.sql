update workspace_members set role = $3 where workspace_id = $1 and user_id = $2 returning user_id
