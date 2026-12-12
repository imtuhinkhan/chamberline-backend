#!/usr/bin/env bash
# Creates the local database and its three login roles. Run once as a Postgres superuser:
#   sudo -u postgres bash scripts/setup-local-db.sh
# Passwords match .env.example; change them for anything that is not your laptop.
set -euo pipefail
DB="${DB_NAME:-chamberline}"
psql -v ON_ERROR_STOP=1 <<SQL
DO \$\$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'chamberline_owner') THEN
    CREATE ROLE chamberline_owner LOGIN PASSWORD 'owner_pass' CREATEROLE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'chamberline_app') THEN
    CREATE ROLE chamberline_app LOGIN PASSWORD 'app_pass' NOBYPASSRLS;
  ELSE
    ALTER ROLE chamberline_app LOGIN PASSWORD 'app_pass';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'chamberline_system') THEN
    CREATE ROLE chamberline_system LOGIN PASSWORD 'system_pass' BYPASSRLS;
  ELSE
    ALTER ROLE chamberline_system LOGIN PASSWORD 'system_pass';
  END IF;
END
\$\$;
SQL
if ! psql -tAc "SELECT 1 FROM pg_database WHERE datname = '${DB}'" | grep -q 1; then
  psql -v ON_ERROR_STOP=1 -c "CREATE DATABASE ${DB} OWNER chamberline_owner"
fi
psql -v ON_ERROR_STOP=1 -d "${DB}" -c "CREATE EXTENSION IF NOT EXISTS pgcrypto"
echo "Database ${DB} is ready. Next: npm run db:migrate"
