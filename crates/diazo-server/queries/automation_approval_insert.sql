insert into automation_approvals (automation_id, frame_id, approved_at)
values ($1, $2, $3) on conflict do nothing returning frame_id
