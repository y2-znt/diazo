update workspaces set seats = $2::int where id = $1 returning id
