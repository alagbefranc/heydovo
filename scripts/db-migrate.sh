#!/bin/sh
# Applies a folder of SQL migrations in name order with psql (D-054: plain SQL, no Supabase CLI).
#   sh scripts/db-migrate.sh infra/db/migrations
# Connection: the standard libpq variables (PGHOST, PGPORT, PGUSER, PGDATABASE, PGSSLMODE; the
# password from PGPASSWORD or PGPASSFILE), never an argument. A database that is not on this
# machine needs PGSSLMODE=verify-full or verify-ca (with PGSSLROOTCERT).
# Each file goes to the server as plain SQL text (psql -c: no psql meta-commands, no variable
# substitution), in one transaction together with its row in migrations.applied, so it is applied
# completely or not at all. The row is written as pending before the file runs and a deferred
# check refuses to commit while it is pending, so a file that tries to end the transaction itself
# (COMMIT, END, ROLLBACK) fails; the text check refuses the usual spellings before anything runs,
# and the database check catches the rest, keeping nothing in the cases the self-tests in
# scripts/db-test.sh cover. (A file written on purpose to slip two such statements past both checks
# could still keep part of itself: migrations are reviewed code, not untrusted input.) (SET CONSTRAINTS ALL IMMEDIATE fails the same way, since it runs the
# deferred check early: set the constraints you need by name.) A file already applied is skipped. The
# run stops if an applied file has changed or is missing, or if a new file sorts before one already
# applied: add a new migration instead. Files
# are named NNNN_lower_snake.sql, hold no BEGIN/COMMIT of their own, and stay under about 100 KB
# (one psql argument). The ledger names each file by its path from the repository root, so the
# folder must be inside the repository and must not be moved.
set -eu

dir="${1:?usage: sh scripts/db-migrate.sh <migrations folder>}"
root="$(cd "$(dirname "$0")/.." && pwd -P)"
dir="$(cd "$dir" && pwd -P)"
. "$root/scripts/db-connection.sh"
case "$dir" in
  "$root"/*) prefix="${dir#"$root"/}" ;;
  *) echo "The migrations folder must be inside the repository" >&2; exit 1 ;;
esac
case "$prefix" in
  *[!A-Za-z0-9_./-]*) echo "Use a migrations folder whose path has no spaces or quotes" >&2; exit 1 ;;
esac
require_safe_connection

psql_run() {
  psql -X -q -At -v ON_ERROR_STOP=1 "$@"
}

# Check every file before touching the database.
found=0
for file in "$dir"/*.sql; do
  [ -e "$file" ] || break
  found=1
  base="$(basename "$file")"
  case "$base" in
    [0-9][0-9][0-9][0-9]_*.sql) ;;
    *) echo "Migration names look like 0001_name.sql: $base" >&2; exit 1 ;;
  esac
  case "$base" in
    *[!a-z0-9_.]*) echo "Migration names use lower case, digits and underscores: $base" >&2; exit 1 ;;
  esac
  # psql runs a -c string as a psql command if it starts with a backslash.
  if [ "$(head -c 1 "$file")" = "\\" ] || grep -q '^[[:space:]]*\\' "$file"; then
    echo "$base: psql meta-commands are not allowed in a migration" >&2
    exit 1
  fi
  # Comments on one line are dropped first, so a comment in front cannot hide a COMMIT.
  if sed -e 's:/\*[^*]*\*/::g' -e 's/--.*$//' "$file" \
    | grep -Eiq '(^|;)[[:space:]]*((begin|start[[:space:]]+transaction)([[:space:]]+(work|transaction))?[[:space:]]*;|(commit|rollback|abort)([^a-z_]|$))'; then
    echo "$base: remove BEGIN/COMMIT; the runner wraps each file in its own transaction" >&2
    exit 1
  fi
  if [ "$(wc -c < "$file")" -gt 100000 ]; then
    echo "$base: over 100 KB (psql passes it as one argument); split it into several migrations" >&2
    exit 1
  fi
done
[ "$found" -eq 1 ] || { echo "No migrations in $dir" >&2; exit 1; }

psql_run > /dev/null <<'SQL'
set client_min_messages = warning;
set lock_timeout = '2min';
select pg_catalog.pg_advisory_lock(pg_catalog.hashtext('heydovo-migrations'));
create schema if not exists migrations;
revoke all on schema migrations from public;
create table if not exists migrations.applied (
  name text primary key,
  sha256 text not null,
  applied_at timestamptz not null default now(),
  pending boolean not null default false
);
alter table migrations.applied add column if not exists pending boolean not null default false;
revoke all on migrations.applied from public;
-- Checked at COMMIT: a row still pending means the file has not finished, so the commit fails
-- and the whole transaction, the file's work included, is rolled back.
create or replace function migrations.refuse_pending() returns trigger
language plpgsql set search_path = '' as $$
begin
  if exists (select 1 from migrations.applied a where a.name = new.name and a.pending) then
    raise exception 'migration % ended its own transaction (COMMIT or END) or ran SET CONSTRAINTS ALL IMMEDIATE: remove that', new.name;
  end if;
  return null;
end
$$;
revoke all on function migrations.refuse_pending() from public;
do $$
begin
  if not exists (select 1 from pg_trigger where tgname = 'applied_not_pending'
                 and tgrelid = 'migrations.applied'::regclass) then
    create constraint trigger applied_not_pending after insert on migrations.applied
      deferrable initially deferred for each row execute function migrations.refuse_pending();
  end if;
end
$$;
select pg_catalog.pg_advisory_unlock(pg_catalog.hashtext('heydovo-migrations'));
SQL

# What this folder already applied: each must still be here, unchanged.
applied_rows="$(printf '%s\n' "select name || ' ' || sha256 from migrations.applied where starts_with(name, :'prefix' || '/') order by name;" \
  | psql_run -v prefix="$prefix")"
last_applied=""
if [ -n "$applied_rows" ]; then
  while read -r name sum; do
    file="$root/$name"
    if [ ! -f "$file" ]; then
      echo "$name was applied but is no longer in $prefix. Do not delete an applied migration." >&2
      exit 1
    fi
    if [ "$(sha256_of "$file")" != "$sum" ]; then
      echo "$name was applied before and has changed since. Do not edit an applied migration; add a new one." >&2
      exit 1
    fi
    last_applied="$(basename "$name")"
  done <<EOF
$applied_rows
EOF
fi

applied=0
skipped=0
for file in "$dir"/*.sql; do
  base="$(basename "$file")"
  name="$prefix/$base"
  if printf '%s\n' "$applied_rows" | cut -d ' ' -f 1 | grep -qxF "$name"; then
    skipped=$((skipped + 1))
    continue
  fi
  if [ -n "$last_applied" ] && [ "$(printf '%s\n%s\n' "$base" "$last_applied" | LC_ALL=C sort | head -n 1)" = "$base" ]; then
    echo "$name is new but sorts before $last_applied, which is already applied. Give it a later number." >&2
    exit 1
  fi
  sum="$(sha256_of "$file")"

  echo "Applying $name"
  # The lock makes concurrent runs wait for each other; the ledger's primary key makes sure a
  # file is applied once even so. lock_timeout stops a run stuck behind someone else's lock. The
  # ledger row goes in first, pending (an early COMMIT in the file fails on it), and is marked
  # done by a check sent in the same string as the file: if a ROLLBACK in the file removed the
  # row, the check fails, and the statements after the ROLLBACK, which run in that same implicit
  # transaction, are rolled back with it.
  done_check="do \$\$ begin update migrations.applied set pending = false where name = '$name' and pending; if not found then raise exception 'migration $name ended its own transaction (ROLLBACK): remove that'; end if; end \$\$"
  psql_run -1 \
    -c "set local lock_timeout = '2min'" \
    -c "select pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('heydovo-migrations'))" \
    -c "do \$\$ begin if exists (select 1 from migrations.applied where name = '$name') then raise exception 'migration $name was applied by another run at the same time; run again to check'; end if; insert into migrations.applied (name, sha256, pending) values ('$name', '$sum', true); end \$\$" \
    -c "$(cat "$file")
;
$done_check" > /dev/null
  applied=$((applied + 1))
  last_applied="$base"
done

echo "Migrations: $applied applied, $skipped already in place."
