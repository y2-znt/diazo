with
  owned as (
    select w.id
    from workspaces w
    join workspace_members m on m.workspace_id = w.id
    where w.owner_id = $1 and m.user_id = $1
  ),
  successors as (
    select distinct on (m.workspace_id) m.workspace_id, m.user_id
    from workspace_members m
    join "user" u on u.id = m.user_id
    join owned o on o.id = m.workspace_id
    where m.user_id <> $1 and m.role in ('owner', 'admin', 'member')
    order by m.workspace_id, case m.role when 'owner' then 0 when 'admin' then 1 else 2 end, m.added_at asc, m.user_id asc
  ),
  doomed as (
    select id from owned where id not in (select workspace_id from successors)
  ),
  transferred as (
    update workspaces w set owner_id = s.user_id
    from successors s
    where w.id = s.workspace_id
    returning w.id
  ),
  promoted as (
    update workspace_members m set role = 'owner'
    from successors s
    where m.workspace_id = s.workspace_id and m.user_id = s.user_id
    returning m.workspace_id
  ),
  deleted_invites as (
    delete from workspace_invites where workspace_id in (select id from doomed)
    returning id
  ),
  deleted_members as (
    delete from workspace_members where workspace_id in (select id from doomed)
    returning workspace_id
  ),
  kept as (
    select id from jsonb_array_elements_text($4::jsonb) as kept(id)
  ),
  deleted_workspaces as (
    delete from workspaces where id in (select id from doomed where id not in (select id from kept))
    returning id
  ),
  pending as (
    insert into workspace_purges (user_id, subscriptions, created_at)
    values ($1, $2::jsonb, $3)
    on conflict (user_id) do update set subscriptions = excluded.subscriptions, created_at = excluded.created_at
    returning user_id
  ),
  attached as (
    update workspaces set purge_id = $1
    from jsonb_array_elements_text($4::jsonb) as lost(id)
    where workspaces.id = lost.id and workspaces.purge_id is null
    returning workspaces.id
  ),
  leaving_members as (
    delete from workspace_members
    where user_id = $1 and workspace_id not in (select id from doomed)
    returning workspace_id
  ),
  notifications as (delete from notification_prefs where user_id = $1),
  local_agents as (delete from local_agent_preferences where user_id = $1),
  acp_agents as (delete from acp_agent_preferences where user_id = $1),
  defaults as (delete from agent_defaults where user_id = $1),
  keys as (delete from agent_keys where user_id = $1)
delete from agent_preferences where user_id = $1
