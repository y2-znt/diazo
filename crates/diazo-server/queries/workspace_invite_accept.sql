with invite as (
  delete from workspace_invites where id = $1 and workspace_id = $2
  returning role, invited_by
)
insert into workspace_members (workspace_id, user_id, role, added_by, added_at)
select $2, $3, case when invite.role in ('owner', 'admin', 'member') then invite.role else 'member' end, invite.invited_by, $4 from invite
on conflict (workspace_id, user_id) do nothing
returning user_id, role
