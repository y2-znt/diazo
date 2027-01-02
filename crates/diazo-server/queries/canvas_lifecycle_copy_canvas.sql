insert into canvases (id, name, pages, guides, token_themes, owner_id, link_access, published_at,
                      description, category, copy_count, workspace_id, thumbnail_frame_id,
                      created_at, updated_at)
values ($1, $2, $3::jsonb, $4::jsonb, $5::jsonb, $6, null, null, null, null, 0,
        (select w.id
         from workspaces w
         join workspace_members wm on wm.workspace_id = w.id and wm.user_id = $6
         where w.id = $7
           and (not $11::bool or w.status in ('active', 'trialing', 'past_due'))),
        $8, $9, $10)
returning workspace_id
