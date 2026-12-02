#!/bin/sh
set -eu
if [ "${1:-}" = "--check" ]; then
    # Use the Compose network so the probe checks the same password authentication
    # as the server and migrator. The temporary init server has no TCP listener.
    runtime=$(PGPASSWORD="$KZ_SERVER_DATABASE_PASSWORD" psql -X -w -h postgres \
        -U keyzori_server -d "$POSTGRES_DB" -At -v ON_ERROR_STOP=1 -c "
        SELECT has_schema_privilege('public', 'USAGE')
           AND has_schema_privilege('drizzle', 'USAGE')
           AND NOT has_schema_privilege('public', 'CREATE')
           AND NOT has_schema_privilege('drizzle', 'CREATE')")
    [ "$runtime" = t ]
    migrator=$(PGPASSWORD="$KZ_MIGRATION_DATABASE_PASSWORD" psql -X -w -h postgres \
        -U keyzori_migrator -d "$POSTGRES_DB" -At -v ON_ERROR_STOP=1 -c "
        WITH owned_schemas AS (
            SELECT oid AS schema_oid, nspname::text FROM pg_namespace
            WHERE nspname IN ('public', 'drizzle') AND nspowner = current_user::regrole
        ), runtime_grants AS (
            SELECT nspname, defaclobjtype::text AS kind, privilege_type
            FROM owned_schemas
            JOIN pg_default_acl ON defaclnamespace = schema_oid AND defaclrole = current_user::regrole
            CROSS JOIN LATERAL aclexplode(defaclacl)
            WHERE grantee = 'keyzori_server'::regrole
        )
        SELECT (SELECT count(*) = 2 FROM owned_schemas)
           AND NOT EXISTS (
               SELECT * FROM (VALUES
                   ('public', 'r', 'SELECT'), ('public', 'r', 'INSERT'),
                   ('public', 'r', 'UPDATE'), ('public', 'r', 'DELETE'),
                   ('public', 'S', 'USAGE'), ('public', 'S', 'SELECT'),
                   ('drizzle', 'r', 'SELECT')
               ) AS required
               EXCEPT SELECT * FROM runtime_grants
           )")
    [ "$migrator" = t ]
    exit
fi

: "${KZ_SERVER_DATABASE_PASSWORD:?}" "${KZ_MIGRATION_DATABASE_PASSWORD:?}"
psql -X --single-transaction --file=- --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --set ON_ERROR_STOP=1 <<'SQL'
\getenv server_password KZ_SERVER_DATABASE_PASSWORD
\getenv migration_password KZ_MIGRATION_DATABASE_PASSWORD
\getenv database_name POSTGRES_DB
SELECT format('CREATE ROLE %I', name)
FROM (VALUES ('keyzori_server'), ('keyzori_migrator')) AS required(name)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = name)
\gexec
ALTER ROLE keyzori_server LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD :'server_password';
ALTER ROLE keyzori_migrator LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD :'migration_password';
ALTER ROLE keyzori_server SET search_path = public, pg_catalog;
ALTER ROLE keyzori_migrator SET search_path = public, pg_catalog;
\set runtime_login keyzori_server
\set schema_owner keyzori_migrator
-- keyzori_server is the canonical runtime privilege grantee, and may also be a
-- NOLOGIN role inherited by a separate runtime login.
-- Database-local provisioning follows.
REVOKE ALL ON DATABASE :"database_name" FROM PUBLIC;
GRANT CONNECT ON DATABASE :"database_name" TO :"runtime_login", :"schema_owner";
ALTER SCHEMA public OWNER TO :"schema_owner";
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO keyzori_server;
CREATE SCHEMA IF NOT EXISTS drizzle AUTHORIZATION :"schema_owner";
ALTER SCHEMA drizzle OWNER TO :"schema_owner";
REVOKE ALL ON SCHEMA drizzle FROM PUBLIC;
GRANT USAGE ON SCHEMA drizzle TO keyzori_server;
ALTER DEFAULT PRIVILEGES FOR ROLE :"schema_owner" IN SCHEMA public REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE :"schema_owner" IN SCHEMA public REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE :"schema_owner" IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO keyzori_server;
ALTER DEFAULT PRIVILEGES FOR ROLE :"schema_owner" IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO keyzori_server;
ALTER DEFAULT PRIVILEGES FOR ROLE :"schema_owner" IN SCHEMA drizzle REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE :"schema_owner" IN SCHEMA drizzle REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE :"schema_owner" IN SCHEMA drizzle GRANT SELECT ON TABLES TO keyzori_server;
SQL
