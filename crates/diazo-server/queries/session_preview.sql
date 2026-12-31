select floor(extract(epoch from s.expires_at) * 1000)::bigint as expires_at_ms,
       row_to_json(response)::text as body
from "session" s
join "user" u on u.id = s.user_id
cross join lateral (
  select
    (
      select row_to_json(fields)
      from (
        select to_char(s.expires_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "expiresAt",
               s.token,
               to_char(s.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "createdAt",
               to_char(s.updated_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "updatedAt",
               s.ip_address as "ipAddress",
               s.user_agent as "userAgent",
               s.user_id as "userId",
               s.impersonated_by as "impersonatedBy",
               s.id
      ) fields
    ) as session,
    (
      select row_to_json(fields)
      from (
        select u.name,
               u.email,
               u.email_verified as "emailVerified",
               u.image,
               to_char(u.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "createdAt",
               to_char(u.updated_at, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "updatedAt",
               u.role,
               u.banned,
               u.ban_reason as "banReason",
               to_char(u.ban_expires, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "banExpires",
               u.id
      ) fields
    ) as "user"
) response
where s.token = $1
