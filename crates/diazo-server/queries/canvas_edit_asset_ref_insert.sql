insert into asset_refs (asset_id, frame_id) values ($1, $2) on conflict do nothing
