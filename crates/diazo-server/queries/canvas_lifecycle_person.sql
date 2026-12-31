select id, name, image
from "user"
where id = $1 and (banned is null or banned = false)
