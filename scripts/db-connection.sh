# Sourced by scripts/db-migrate.sh and scripts/db-test.sh (not run on its own).
# require_safe_connection: a database that is not on this machine must be reached with a verified
# TLS connection, because these scripts connect as an administrator. The connection comes only
# from PGHOST (and PGPORT, PGUSER, ...): a service file or a host address could point elsewhere
# without this check seeing it, so they are refused.
require_safe_connection() {
  if [ -n "${PGSERVICE:-}" ] || [ -n "${PGSERVICEFILE:-}" ] || [ -n "${PGHOSTADDR:-}" ]; then
    echo "Unset PGSERVICE, PGSERVICEFILE and PGHOSTADDR; name the database with PGHOST" >&2
    return 1
  fi
  case "${PGHOST:-}" in
    *,*) echo "Name one database host in PGHOST, not a list" >&2; return 1 ;;
    "" | 127.0.0.1 | localhost | ::1 | /*) return 0 ;;
  esac
  case "${PGSSLMODE:-}" in
    verify-full | verify-ca) return 0 ;;
  esac
  echo "PGHOST is not this machine: set PGSSLMODE=verify-full and PGSSLROOTCERT" >&2
  return 1
}

# sha256_of FILE: the file's SHA-256 in hex (sha256sum on Linux, shasum on macOS).
sha256_of() {
  if command -v sha256sum > /dev/null 2>&1; then
    sha256sum "$1" | cut -d ' ' -f 1
  else
    shasum -a 256 "$1" | cut -d ' ' -f 1
  fi
}
