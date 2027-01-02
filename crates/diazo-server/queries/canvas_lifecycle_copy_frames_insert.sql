insert into frames (id, canvas_id, page_id, name, x, y, width, height, html, created_at,
                    updated_at, updated_by, demo, hidden, locked, z, rotation, approval, lint, checks)
select id, canvas_id, page_id, name, x, y, width, height, html, created_at,
       updated_at, updated_by, demo, hidden, locked, z, rotation, null::jsonb,
       lint::jsonb, checks::jsonb
from unnest(
    $1::text[], $2::text[], $3::text[], $4::text[], $5::float8[], $6::float8[],
    $7::float8[], $8::float8[], $9::text[], $10::int8[], $11::int8[], $12::text[],
    $13::bool[], $14::bool[], $15::bool[], $16::float8[], $17::float8[],
    $18::text[], $19::text[]
) as f(id, canvas_id, page_id, name, x, y, width, height, html, created_at,
       updated_at, updated_by, demo, hidden, locked, z, rotation, lint, checks)
