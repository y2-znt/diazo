select coalesce((select banned from "user" where id = $1), true) as banned
