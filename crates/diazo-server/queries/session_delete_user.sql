with removed as (delete from session where user_id = $1 returning 1)
select count(*)::text as body from removed
