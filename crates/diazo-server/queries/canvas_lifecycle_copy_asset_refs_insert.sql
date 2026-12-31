insert into asset_refs (asset_id, frame_id)
select * from unnest($1::text[], $2::text[])
on conflict do nothing
