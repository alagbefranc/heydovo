#!/bin/sh
# The tests that need a real database (test/pg, test/bindings): starts a throwaway Supabase Postgres
# (the image scripts/db-test.sh pins), applies the repository's migrations, gives the services'
# runtime roles (svc_orders_app, svc_delivery_app) a random password for this run only, runs
#   vitest.pg.config.ts        the Postgres store as svc_orders_app (RLS, constraints, locks)
#   vitest.bindings.config.ts  this Worker with Hyperdrive and the real delivery-service Worker
# and removes the container. Needs Docker and psql (on a Mac without psql, a psql wrapper that runs
# the image's own psql in Docker, as for scripts/db-test.sh). Uber Direct: only with UBER_DIRECT_*
# sandbox keys in the environment; without them its live test is skipped and says so.
#   sh scripts/test-pg.sh
set -eu

here="$(cd "$(dirname "$0")/.." && pwd)"
root="$(cd "$here/../.." && pwd)"
IMAGE="$(sed -n 's/^IMAGE="\(.*\)"$/\1/p' "$root/scripts/db-test.sh")"
container="heydovo-orders-pg-$$"
cleanup() { docker rm -f "$container" > /dev/null 2>&1 || true; }
trap cleanup EXIT
trap 'exit 130' HUP INT TERM

unset PGSERVICE PGSERVICEFILE PGHOSTADDR PGSSLROOTCERT PGSSLCERT PGSSLKEY PGOPTIONS PGPASSFILE
POSTGRES_PASSWORD="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
export POSTGRES_PASSWORD
docker run -d --name "$container" -e POSTGRES_PASSWORD -p 127.0.0.1::5432 "$IMAGE" > /dev/null
PGHOST=127.0.0.1
PGPORT="$(docker port "$container" 5432/tcp | head -n 1 | sed 's/.*://')"
PGUSER=postgres
PGDATABASE=postgres
PGPASSWORD="$POSTGRES_PASSWORD"
PGSSLMODE=disable
export PGHOST PGPORT PGUSER PGDATABASE PGPASSWORD PGSSLMODE

# The image restarts Postgres once after its first-run setup; wait until it stays up.
ready=0
for _ in $(seq 1 90); do
  if psql -X -q -At -c "select 1" > /dev/null 2>&1; then
    ready=$((ready + 1))
    [ "$ready" -ge 3 ] && break
  else
    ready=0
  fi
  sleep 2
done
[ "$ready" -ge 3 ] || { echo "The test database did not start" >&2; exit 1; }

sh "$root/scripts/db-migrate.sh" "$root/infra/db/migrations" > /dev/null

# Random, never printed; the roles keep their rights (NOBYPASSRLS, their own schema only).
orders_pw="$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
delivery_pw="$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
psql -X -q -v ON_ERROR_STOP=1 -v o="$orders_pw" -v d="$delivery_pw" > /dev/null <<'SQL'
alter role svc_orders_app password :'o';
alter role svc_delivery_app password :'d';
SQL
ORDERS_TEST_DATABASE_URL="postgres://svc_orders_app:$orders_pw@127.0.0.1:$PGPORT/postgres"
DELIVERY_TEST_DATABASE_URL="postgres://svc_delivery_app:$delivery_pw@127.0.0.1:$PGPORT/postgres"
export ORDERS_TEST_DATABASE_URL DELIVERY_TEST_DATABASE_URL

# delivery-service's Worker as it deploys (a local bundle in its gitignored dist/; nothing deployed).
cd "$root/services/delivery-service"
npx wrangler build > /dev/null

cd "$here"
npx vitest run --config vitest.pg.config.ts
npx vitest run --config vitest.bindings.config.ts
