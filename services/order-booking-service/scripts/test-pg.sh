#!/bin/sh
# The tests that need a real database (test/pg, test/bindings): starts a throwaway Supabase Postgres
# (the image scripts/db-test.sh pins), applies the repository's migrations, gives the services'
# runtime roles (svc_orders_app and the peers' svc_delivery_app, svc_auth_app, svc_vendor_app,
# svc_user_app, svc_catalogue_app, svc_wallet_app) a
# random password for this run only, seeds the peers' data the flows read (test/bindings/seed.sql),
# builds the peers' Workers, runs
#   vitest.pg.config.ts        the Postgres store as svc_orders_app (RLS, constraints, locks) and the
#                              crash tests (rule 9 across a crash)
#   vitest.bindings.config.ts  this Worker with Hyperdrive and the real delivery-service,
#                              auth-security-service, vendor-service, user-service,
#                              catalogue-quotes-service and wallet-payments-service Workers,
#                              and the flows
# and removes the container. Needs Docker and psql (on a Mac without psql, a psql wrapper that runs
# the image's own psql in Docker, as for scripts/db-test.sh). Uber Direct: only with the Test app's
# TEST_UBER_DIRECT_CUSTOMER_ID / _CLIENT_ID / _CLIENT_SECRET (the Test app's keys) and
# TEST_UBER_DIRECT_EXPECTED_CUSTOMER_ID / _CLIENT_ID (the Test app's ids, which both ids must equal,
# D-127) in this process's environment (locally from the Test app's file, in CI from the
# `test-providers` environment); without any of them the Uber tests are skipped and say so; keys given
# only in part, or without the expected ids or with other ids, fail the run. Stripe: only with a test
# secret key, TEST_STRIPE_SECRET_KEY or TEST_STRIPE_KEY_FILE (test/bindings/stripe-gate.ts); without
# it the Stripe tests are skipped and say so.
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
pw() { head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
orders_pw="$(pw)"
delivery_pw="$(pw)"
auth_pw="$(pw)"
vendor_pw="$(pw)"
user_pw="$(pw)"
catalogue_pw="$(pw)"
wallet_pw="$(pw)"
psql -X -q -v ON_ERROR_STOP=1 -v o="$orders_pw" -v d="$delivery_pw" -v a="$auth_pw" \
  -v v="$vendor_pw" -v u="$user_pw" -v c="$catalogue_pw" -v w="$wallet_pw" > /dev/null <<'SQL'
alter role svc_orders_app password :'o';
alter role svc_delivery_app password :'d';
alter role svc_auth_app password :'a';
alter role svc_vendor_app password :'v';
alter role svc_user_app password :'u';
alter role svc_catalogue_app password :'c';
alter role svc_wallet_app password :'w';
SQL
# The peers' rows, as their services would have written them (the image's superuser, this database
# only; the services' own roles stay under RLS).
PGUSER=supabase_admin psql -X -q -v ON_ERROR_STOP=1 -f "$here/test/bindings/seed.sql" > /dev/null
# The staging seed (scripts/staging-seed.py, D-139), written as the services' own runtime roles;
# test/bindings/staging-seed.test.ts reads it through the real Workers.
python3 "$root/scripts/check-staging-seed.py"
url() { echo "postgres://$1:$2@127.0.0.1:$PGPORT/postgres"; }
ORDERS_TEST_DATABASE_URL="$(url svc_orders_app "$orders_pw")"
DELIVERY_TEST_DATABASE_URL="$(url svc_delivery_app "$delivery_pw")"
AUTH_TEST_DATABASE_URL="$(url svc_auth_app "$auth_pw")"
VENDOR_TEST_DATABASE_URL="$(url svc_vendor_app "$vendor_pw")"
USER_TEST_DATABASE_URL="$(url svc_user_app "$user_pw")"
CATALOGUE_TEST_DATABASE_URL="$(url svc_catalogue_app "$catalogue_pw")"
WALLET_TEST_DATABASE_URL="$(url svc_wallet_app "$wallet_pw")"
export ORDERS_TEST_DATABASE_URL DELIVERY_TEST_DATABASE_URL AUTH_TEST_DATABASE_URL
export VENDOR_TEST_DATABASE_URL USER_TEST_DATABASE_URL CATALOGUE_TEST_DATABASE_URL
export WALLET_TEST_DATABASE_URL

# The peers' Workers as they deploy (local bundles in their gitignored dist/; nothing deployed).
# This Worker's own bundle too: the flows reach its doors (AgentApi, McpApi) through it.
for peer in delivery-service auth-security-service vendor-service user-service \
  catalogue-quotes-service wallet-payments-service order-booking-service; do
  cd "$root/services/$peer"
  npx wrangler build > /dev/null
done

cd "$here"
npx vitest run --config vitest.pg.config.ts
npx vitest run --config vitest.bindings.config.ts
