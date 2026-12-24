#!/bin/sh
# Run a backend benchmark in the Docker image, on Linux, with a Postgres of its
# own that is removed afterwards. Needs Docker. For example:
#
#   scripts/bench-linux.sh benchmarks/run.ts --quick
#   scripts/bench-linux.sh benchmarks/run.ts --quick --bin /usr/local/bin/diazo-server
#
# CPUS (4) is for the server, the load and nothing else. IMAGE skips the build.
set -eu
cd "$(dirname "$0")/.."
name="diazo-bench-$$"
if [ -z "${IMAGE:-}" ]; then
  IMAGE=diazo-bench
  docker build --quiet --build-arg DOOP_BUILD_SHA="$(git rev-parse HEAD)" --tag "$IMAGE" . >/dev/null
fi
trap 'docker rm --force --volumes "$name" "$name-db" >/dev/null 2>&1' EXIT
trap 'exit 130' INT TERM
docker run --detach --name "$name-db" --env POSTGRES_PASSWORD=bench postgres:16-alpine >/dev/null
# over TCP: while it creates its files, Postgres answers on its socket only
tries=0
until docker exec "$name-db" pg_isready --quiet --host 127.0.0.1; do
  tries=$((tries + 1))
  [ "$tries" -lt 120 ] || { echo 'Postgres did not start' >&2; exit 1; }
  sleep 0.5
done

mkdir -p benchmarks/results
# the image runs as a user of its own
chmod a+w benchmarks/results
# in the background: the shell only acts on a signal at once while it waits
docker run --name "$name" --init --cpus "${CPUS:-4}" --network "container:$name-db" \
  --volume "$PWD/benchmarks:/app/benchmarks:ro" --volume "$PWD/benchmarks/results:/app/benchmarks/results" \
  --volume "$PWD/tests:/app/tests:ro" \
  "$IMAGE" node_modules/.bin/tsx "$@" --database postgres://postgres:bench@localhost:5432/postgres &
wait $!
