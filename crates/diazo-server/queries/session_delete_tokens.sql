with removed as (
    delete from session where token in (select jsonb_array_elements_text($1::text::jsonb))
    returning 1
)
select count(*)::text as body from removed
