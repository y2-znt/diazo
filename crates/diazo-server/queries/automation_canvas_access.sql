select exists (
  select 1
  from canvases c
  where c.id = $2
    and c.owner_id is not null and c.owner_id <> ''
    and (
      c.owner_id = $1
      or exists (select 1 from canvas_members m where m.canvas_id = c.id and m.user_id = $1)
      or (
        c.workspace_id is not null and c.workspace_id <> ''
        and exists (
          select 1
          from workspace_members wm
          join workspaces w on w.id = wm.workspace_id
          where wm.workspace_id = c.workspace_id and wm.user_id = $1 and wm.role in ('owner', 'admin', 'member')
        )
      )
    )
) as allowed
