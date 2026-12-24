#!/bin/sh
# Runs the database baseline tests (pgTAP, infra/db/tests).
#   sh scripts/db-test.sh             start a throwaway Supabase Postgres (the image below, the same
#                                     Postgres as staging), apply the migrations twice (the second
#                                     run must apply nothing; any warning fails), run the tests,
#                                     remove the container
#   sh scripts/db-test.sh --existing  run the tests against the database in the libpq variables
#                                     (PGHOST, PGUSER, ...), for staging after its migrations
# Each test file rolls back everything it does and touches only rows it created, so it can run on
# a database in use. pgTAP is installed for the run and, on an existing database, removed again
# if this run installed it. A test marked TODO is a known gap (docs/OPEN_ITEMS.md): on the
# throwaway database reported, not failed; on an existing one it fails the run, because a gap of the
# test image must not be one of ours (D-219). One that starts passing fails the run too, so the
# gap's entry and the TODO get removed. A database not on this machine needs a verified TLS connection (scripts/db-connection.sh).
set -eu

# Supabase's Postgres image, pinned by digest (D-056; 17.12.0.002 is what heydovo-staging
# reports; its supautils is newer there than in this image, D-219).
IMAGE="supabase/postgres:17.12.0.002@sha256:0b64586fb84124b9070525a6528616594a1aa84a75d84cd4c3d43acc8de3ba92"

root="$(cd "$(dirname "$0")/.." && pwd)"
. "$root/scripts/db-connection.sh"
mode="${1:-throwaway}"
container=""
had_pgtap=""
selftest=""

psql_run() {
  psql -X -q -At -v ON_ERROR_STOP=1 "$@"
}

cleanup() {
  if [ "$mode" = "--existing" ] && [ "$had_pgtap" = "0" ]; then
    psql_run -c "drop extension if exists pgtap" > /dev/null 2>&1 || true
  fi
  if [ -n "$selftest" ]; then
    rm -rf "$selftest"
  fi
  if [ -n "$container" ]; then
    docker rm -f "$container" > /dev/null 2>&1 || true
  fi
}
trap cleanup EXIT
trap 'exit 130' HUP INT TERM

if [ "$mode" = "throwaway" ]; then
  # Only the container below: nothing inherited may point the tests somewhere else.
  unset PGSERVICE PGSERVICEFILE PGHOSTADDR PGSSLROOTCERT PGSSLCERT PGSSLKEY PGOPTIONS \
    PGTARGETSESSIONATTRS PGPASSFILE
  container="heydovo-db-test-$$"
  # Random, never printed, and passed through the environment, not the command line.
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
    if psql_run -c "select 1" > /dev/null 2>&1; then
      ready=$((ready + 1))
      [ "$ready" -ge 3 ] && break
    else
      ready=0
    fi
    sleep 2
  done
  if [ "$ready" -lt 3 ]; then
    echo "The test database did not start" >&2
    docker logs "$container" 2>&1 | tail -n 20 >&2
    exit 1
  fi

  # A migration warning (for example "no privileges were granted") is a bug: fail on it here,
  # before the same migration reaches staging.
  if ! first="$(sh "$root/scripts/db-migrate.sh" "$root/infra/db/migrations" 2>&1)"; then
    printf '%s\n' "$first" >&2
    echo "The migrations failed" >&2
    exit 1
  fi
  printf '%s\n' "$first"
  if printf '%s\n' "$first" | grep -q 'WARNING:'; then
    echo "A migration raised a warning; fix it before it reaches staging" >&2
    exit 1
  fi
  if ! second="$(sh "$root/scripts/db-migrate.sh" "$root/infra/db/migrations" 2>&1)"; then
    printf '%s\n' "$second" >&2
    exit 1
  fi
  case "$second" in
    "Migrations: 0 applied,"*) ;;
    *) echo "A second migration run applied something: $second" >&2; exit 1 ;;
  esac
elif [ "$mode" = "--existing" ]; then
  require_safe_connection
else
  echo "usage: sh scripts/db-test.sh [--existing]" >&2
  exit 2
fi

had_pgtap="$(psql_run -c "select count(*) from pg_extension where extname = 'pgtap'")"
psql_run -c "create extension if not exists pgtap with schema extensions" > /dev/null

failed=0
for test in "$root"/infra/db/tests/*.sql; do
  echo "# $(basename "$test")"
  if ! out="$(psql -X -q -At -v ON_ERROR_STOP=1 -f "$test" 2>&1)"; then
    failed=1
  fi
  printf '%s\n' "$out"
  if printf '%s\n' "$out" | grep -v '# TODO' | grep -Eq '^not ok|^# Looks like|ERROR:'; then
    failed=1
  fi
  if [ "$mode" = "--existing" ] && printf '%s\n' "$out" | grep -Eq '^not ok .*# TODO'; then
    echo "This database has a gap that only the test image may have (docs/OPEN_ITEMS.md)" >&2
    failed=1
  fi
  if printf '%s\n' "$out" | grep -Eq '^ok .*# TODO'; then
    echo "A known gap now passes: remove its TODO and its entry in docs/OPEN_ITEMS.md" >&2
    failed=1
  fi
done

# withActor's settings are transaction-local (docs/RLS_POLICIES.md): set in one transaction, gone
# in the next one on the same connection, so a pooled connection never carries an actor over.
echo "# context does not outlive its transaction"
carried="$(psql_run -c "select set_config('app.actor_kind', 'system', true)" \
  -c "select coalesce(ctx.actor_kind(), 'none')" | tail -n 1)"
if [ "$carried" = "none" ]; then
  echo "ok - an actor set in one transaction is not seen by the next"
else
  echo "not ok - an actor set in one transaction was seen by the next"
  failed=1
fi

# The role-password job (scripts/db-roles.py, D-054), on the throwaway database only.
if [ "$mode" = "throwaway" ]; then
  echo "# role passwords"
  if ! python3 "$root/scripts/check-db-roles.py"; then
    failed=1
  fi
  # The staff-records job (scripts/staff-roles.py, D-084 item 4): plan and apply against real
  # tables and policies, made-up people only.
  echo "# staff records"
  if ! python3 "$root/scripts/check-staff-roles.py"; then
    failed=1
  fi
  # The staging seed (scripts/staging-seed.py, D-139): as the services' runtime roles, twice.
  echo "# staging seed"
  if ! python3 "$root/scripts/check-staging-seed.py"; then
    failed=1
  fi
fi

# The migration runner's own safeguards, on the throwaway database only: a migration that ends its
# own transaction (spellings the text check lets through) or holds a psql meta-command must fail
# and leave nothing behind, neither tables nor a ledger row. The cases live in a folder inside the
# repository (the runner refuses others), removed on exit.
if [ "$mode" = "throwaway" ]; then
  echo "# migration runner safeguards"
  selftest="$root/infra/db/.runner-selftest-$$"
  case_no=0
  # Each case: the migration, then the reason it must be refused for. The first three get past
  # the text check and are caught in the database; the last two are refused before it.
  for entry in \
    'ERROR:  migration|create table heydovo_selftest_a(); end; create table heydovo_selftest_b();' \
    'ERROR:  migration|create table heydovo_selftest_a(); /*
*/ commit; create table heydovo_selftest_b();' \
    'ERROR:  migration|create table heydovo_selftest_a(); /*
*/ rollback; create table heydovo_selftest_b();' \
    'remove BEGIN/COMMIT|create table heydovo_selftest_a(); /* x */ rollback; create table heydovo_selftest_b(); /* y */ commit and chain;' \
    'meta-commands are not allowed|select 1;
\! echo selftest'; do
    expected="${entry%%|*}"
    body="${entry#*|}"
    case_no=$((case_no + 1))
    rm -rf "$selftest"
    mkdir -p "$selftest"
    printf '%s\n' "$body" > "$selftest/0001_selftest.sql"
    if why="$(sh "$root/scripts/db-migrate.sh" "$selftest" 2>&1 > /dev/null)"; then
      echo "not ok - runner case $case_no was applied"
      failed=1
      continue
    fi
    case "$why" in
      *"$expected"*) ;;
      *)
        echo "not ok - runner case $case_no failed for another reason: $why"
        failed=1
        continue
        ;;
    esac
    left="$(psql_run -c "select (select count(*) from pg_class where relname like 'heydovo_selftest_%') + (select count(*) from migrations.applied where name like '%runner-selftest%')")"
    if [ "$left" = "0" ]; then
      echo "ok - runner case $case_no refused, nothing kept"
    else
      echo "not ok - runner case $case_no left something behind"
      failed=1
    fi
  done
  rm -rf "$selftest"
  selftest=""
fi

if [ "$failed" -ne 0 ]; then
  echo "Database tests failed" >&2
  exit 1
fi
echo "Database tests passed"
