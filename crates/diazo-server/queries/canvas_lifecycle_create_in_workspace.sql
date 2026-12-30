insert into canvases (id, name, pages, owner_id, workspace_id, copy_count, created_at, updated_at)
select $1, $2, $3::jsonb, $4, $5, 0, $6, $7
where exists (
  select 1
  from workspaces w
  join workspace_members wm on wm.workspace_id = w.id and wm.user_id = $4
  where w.id = $5
    and (not $8::bool or w.status in ('active', 'trialing', 'past_due'))
)
returning id
