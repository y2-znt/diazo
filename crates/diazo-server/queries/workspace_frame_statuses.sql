update workspaces set frame_statuses = $2::jsonb, updated_at = $3 where id = $1 returning id
