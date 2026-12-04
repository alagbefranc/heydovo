#!/bin/sh
# The real-dependency tests (test/integration): this Worker against a throwaway Supabase Postgres
# with every migration applied, connecting as its own role (svc_notify_app), and vendor-service and
# user-service running as real Workers (their own bundles, their own roles) behind real service
# bindings. Nothing leaves the machine: Email Service runs in its local mode, other fetches are
# blocked. Needs Docker; no psql on the host (psql runs inside the database container).
#   sh services/notification-service/scripts/integration.sh
set -eu

here="$(cd "$(dirname "$0")/.." && pwd -P)"
root="$(cd "$here/../.." && pwd -P)"
# The image scripts/db-test.sh pins (D-056).
IMAGE="$(sed -n 's/^IMAGE="\(.*\)"$/\1/p' "$root/scripts/db-test.sh")"
container="heydovo-notify-int-$$"
# Inside the package (gitignored .wrangler/): workerd may not read the system temp folders.
work="$here/.wrangler/integration"
lock="$here/.wrangler/integration.lock"
mkdir -p "$here/.wrangler"
if ! mkdir "$lock" 2> /dev/null; then
  echo "Another integration run is using $work (remove $lock if none is): NOT run" >&2
  exit 1
fi
rm -rf "$work"
mkdir -p "$work"

cleanup() {
  docker rm -f "$container" > /dev/null 2>&1 || true
  rm -rf "$work"
  rmdir "$lock" 2> /dev/null || true
}
trap cleanup EXIT
trap 'exit 130' HUP INT TERM

if ! docker info > /dev/null 2>&1; then
  echo "Docker is not running: the integration tests did NOT run" >&2
  exit 1
fi

unset PGSERVICE PGSERVICEFILE PGHOSTADDR PGSSLROOTCERT PGSSLCERT PGSSLKEY PGOPTIONS PGPASSFILE
rand() { head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
POSTGRES_PASSWORD="$(rand)"
export POSTGRES_PASSWORD
# Nothing of the repository is mounted: scripts/db-migrate.sh sends each file as SQL text.
docker run -d --name "$container" -e POSTGRES_PASSWORD -p 127.0.0.1::5432 "$IMAGE" > /dev/null
PGHOST=127.0.0.1
PGPORT="$(docker port "$container" 5432/tcp | head -n 1 | sed 's/.*://')"
PGUSER=postgres
PGDATABASE=postgres
PGPASSWORD="$POSTGRES_PASSWORD"
PGSSLMODE=disable
export PGHOST PGPORT PGUSER PGDATABASE PGPASSWORD PGSSLMODE

# psql for scripts/db-migrate.sh: the container's own, on its own loopback (no files read).
mkdir -p "$work/bin"
cat > "$work/bin/psql" <<WRAP
#!/bin/sh
exec docker exec -i -e PGHOST=127.0.0.1 -e PGPORT=5432 -e PGUSER -e PGDATABASE -e PGPASSWORD \
  -e PGSSLMODE "$container" psql "\$@"
WRAP
chmod +x "$work/bin/psql"
PATH="$work/bin:$PATH"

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
if [ "$ready" -lt 3 ]; then
  echo "The test database did not start: the integration tests did NOT run" >&2
  exit 1
fi

(cd "$root" && sh scripts/db-migrate.sh infra/db/migrations > /dev/null)

# A random password per service role, for this run only (never printed).
NOTIFY_PW="$(rand)"
VENDOR_PW="$(rand)"
USER_PW="$(rand)"
# On stdin, not the command line (never in `ps`).
psql -X -q -At -v ON_ERROR_STOP=1 > /dev/null <<SQL
alter role svc_notify_app password '$NOTIFY_PW';
alter role svc_vendor_app password '$VENDOR_PW';
alter role svc_user_app password '$USER_PW';
SQL

# vendor-service and user-service from their own bundles. --dry-run is load-bearing: it builds and
# deploys nothing (the top level is their local configuration; never drop it). Fixed paths, with no
# shell variable, so scripts/check-bindings.mjs can read the commands.
cd "$root/services/vendor-service"
npx wrangler deploy --dry-run --env="" --outdir ../notification-service/.wrangler/integration/vendor-service > /dev/null
cd "$root/services/user-service"
npx wrangler deploy --dry-run --env="" --outdir ../notification-service/.wrangler/integration/user-service > /dev/null
cd "$here"

url() { printf 'postgres://%s:%s@127.0.0.1:%s/postgres' "$1" "$2" "$PGPORT"; }
# The seed and the checks run as the image's superuser (supabase_admin, the same password).
NOTIFY_DB_URL="$(url svc_notify_app "$NOTIFY_PW")" \
VENDOR_DB_URL="$(url svc_vendor_app "$VENDOR_PW")" \
USER_DB_URL="$(url svc_user_app "$USER_PW")" \
ADMIN_DB_URL="$(url supabase_admin "$POSTGRES_PASSWORD")" \
VENDOR_BUNDLE="$work/vendor-service/index.js" \
USER_BUNDLE="$work/user-service/index.js" \
  sh -c "cd '$here' && npx vitest run --config vitest.integration.config.ts"
