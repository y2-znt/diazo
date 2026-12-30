update canvases
set workspace_id = $2
where id = $1
  and exists (
    select 1
    from workspaces w
    join workspace_members wm on wm.workspace_id = w.id and wm.user_id = $3
    where w.id = $2
      and (not $4::bool or w.status in ('active', 'trialing', 'past_due'))
  )
returning id
