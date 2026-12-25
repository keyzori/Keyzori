import { hkdfSync } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Database } from "./Database";
import { MigrationError } from "./MigrationService";

const rolePattern = /^[a-z_][a-z0-9_]{0,62}$/;

function quoteIdent(identifier: string) {
	return `"${identifier.replaceAll('"', '""')}"`;
}

function assertRoleName(role: string) {
	if (!rolePattern.test(role)) throw new Error("Invalid PostgreSQL role name");
}

function sqlState(error: unknown, depth = 0): string | undefined {
	if (depth > 5 || !error || typeof error !== "object") return;
	for (const key of ["errno", "code"] as const) {
		const value: unknown = Reflect.get(error, key);
		if (typeof value === "string" && /^[0-9A-Z]{5}$/.test(value)) return value;
	}
	return "cause" in error ? sqlState(error.cause, depth + 1) : undefined;
}

/** Deterministically derives independent 32-byte role passwords from the bootstrap secret. */
export function deriveRolePassword(
	secret: string,
	database: string,
	role: string,
) {
	if (!secret)
		throw new MigrationError(
			"MIGRATION_ROLE_REQUIRED",
			"A database password is required for automatic role provisioning",
		);
	if (!database)
		throw new MigrationError(
			"MIGRATION_ROLE_REQUIRED",
			"A database name is required for automatic role provisioning",
		);
	assertRoleName(role);
	return Buffer.from(
		hkdfSync(
			"sha256",
			Buffer.from(secret, "utf8"),
			Buffer.from(`keyzori:pg-role:v1:${database}`, "utf8"),
			Buffer.from(role, "utf8"),
			32,
		),
	).toString("hex");
}

export function roleConnectionUrl(
	bootstrapUrl: string,
	role: string,
	password: string,
) {
	assertRoleName(role);
	if (!/^[a-f0-9]{64}$/.test(password))
		throw new Error("Invalid derived PostgreSQL role password");
	const url = new URL(bootstrapUrl);
	url.username = role;
	url.password = password;
	return url.href;
}

/** Canonical database-local privilege contract for role-separated PostgreSQL deployments. */
export function localProvisionStatements(names: {
	database: string;
	runtimeLogin: string;
	schemaOwner: string;
	runtimeGrantee?: string;
}) {
	if (!names.database) throw new Error("Invalid PostgreSQL database name");
	const runtimeGrantee = names.runtimeGrantee ?? "keyzori_server";
	assertRoleName(names.runtimeLogin);
	assertRoleName(names.schemaOwner);
	assertRoleName(runtimeGrantee);
	const database = quoteIdent(names.database);
	const runtimeLogin = quoteIdent(names.runtimeLogin);
	const schemaOwner = quoteIdent(names.schemaOwner);
	const grantee = quoteIdent(runtimeGrantee);
	return [
		`REVOKE ALL ON DATABASE ${database} FROM PUBLIC`,
		`GRANT CONNECT ON DATABASE ${database} TO ${runtimeLogin}, ${schemaOwner}`,
		`ALTER SCHEMA public OWNER TO ${schemaOwner}`,
		`REVOKE ALL ON SCHEMA public FROM PUBLIC`,
		`GRANT USAGE ON SCHEMA public TO ${grantee}`,
		`CREATE SCHEMA IF NOT EXISTS drizzle AUTHORIZATION ${schemaOwner}`,
		`ALTER SCHEMA drizzle OWNER TO ${schemaOwner}`,
		`REVOKE ALL ON SCHEMA drizzle FROM PUBLIC`,
		`GRANT USAGE ON SCHEMA drizzle TO ${grantee}`,
		`ALTER DEFAULT PRIVILEGES FOR ROLE ${schemaOwner} IN SCHEMA public REVOKE ALL ON TABLES FROM PUBLIC`,
		`ALTER DEFAULT PRIVILEGES FOR ROLE ${schemaOwner} IN SCHEMA public REVOKE ALL ON SEQUENCES FROM PUBLIC`,
		`ALTER DEFAULT PRIVILEGES FOR ROLE ${schemaOwner} IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${grantee}`,
		`ALTER DEFAULT PRIVILEGES FOR ROLE ${schemaOwner} IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${grantee}`,
		`ALTER DEFAULT PRIVILEGES FOR ROLE ${schemaOwner} IN SCHEMA drizzle REVOKE ALL ON TABLES FROM PUBLIC`,
		`ALTER DEFAULT PRIVILEGES FOR ROLE ${schemaOwner} IN SCHEMA drizzle REVOKE ALL ON SEQUENCES FROM PUBLIC`,
		`ALTER DEFAULT PRIVILEGES FOR ROLE ${schemaOwner} IN SCHEMA drizzle GRANT SELECT ON TABLES TO ${grantee}`,
	];
}

/** Atomically provisions least-privilege runtime and migrator roles for one-click startups. */
export class RoleProvisioner {
	constructor(
		private readonly database: Database,
		private readonly roles = {
			runtime: "keyzori_server",
			migrator: "keyzori_migrator",
		},
	) {
		assertRoleName(roles.runtime);
		assertRoleName(roles.migrator);
		if (roles.runtime === roles.migrator)
			throw new Error("Runtime and migrator roles must be distinct");
	}

	async provision(bootstrapUrl: string, deadlineAt?: number) {
		const parsed = new URL(bootstrapUrl);
		const secret = decodeURIComponent(parsed.password);
		if (!secret)
			throw new MigrationError(
				"MIGRATION_ROLE_REQUIRED",
				"A database password is required for automatic role provisioning",
			);
		try {
			return await this.database.schemaTransaction(
				"migrate",
				async (tx) => {
					await tx.execute(sql`select pg_advisory_xact_lock(6284, 0)`);
					const [version] = await tx.execute<{ supported: boolean }>(
						sql`select current_setting('server_version_num')::integer >= 170000 as supported`,
					);
					if (!version?.supported)
						throw new MigrationError(
							"UNSUPPORTED_DATABASE_VERSION",
							"PostgreSQL 17 or later is required",
						);
					const [info] = await tx.execute<{
						database: string;
						canProvision: boolean;
					}>(sql`
						select current_database() as database,
							current_user <> ${this.roles.runtime}
							and exists (
								select 1 from pg_roles
								where rolname = current_user and (rolsuper or rolcreaterole)
							) as "canProvision"
					`);
					if (!info?.canProvision)
						throw new MigrationError(
							"MIGRATION_ROLE_REQUIRED",
							"Automatic role provisioning requires CREATEROLE or superuser authority, or supply KZ_MIGRATION_DATABASE_URL explicitly",
						);
					const [journal] = await tx.execute<{ present: boolean }>(
						sql`select to_regclass('drizzle.__drizzle_migrations') is not null as present`,
					);
					if (!journal?.present) {
						const objects = await tx.execute(sql`
							select c.relname as name from pg_class c
							join pg_namespace n on n.oid = c.relnamespace
							where n.nspname not in ('pg_catalog', 'information_schema')
							and n.nspname not like 'pg_toast%' and n.nspname not like 'pg_temp%'
							and not (n.nspname = 'drizzle' and c.relname in ('__drizzle_migrations', '__drizzle_migrations_id_seq', '__drizzle_migrations_pkey'))
							union all select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
							where n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg_temp%'
							union all select t.typname from pg_type t join pg_namespace n on n.oid = t.typnamespace
							where t.typtype in ('e', 'd') and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg_temp%'
							limit 1`);
						if (objects.length)
							throw new MigrationError(
								"SCHEMA_INCOMPATIBLE",
								"A fresh database is required when migration history is missing or empty. Existing data was not changed.",
							);
					}
					const runtimePassword = deriveRolePassword(
						secret,
						info.database,
						this.roles.runtime,
					);
					const migratorPassword = deriveRolePassword(
						secret,
						info.database,
						this.roles.migrator,
					);
					const runtimeIdent = quoteIdent(this.roles.runtime);
					const migratorIdent = quoteIdent(this.roles.migrator);
					await tx.execute(sql`
						select set_config('keyzori.runtime_password', ${runtimePassword}, true),
							set_config('keyzori.migrator_password', ${migratorPassword}, true)
					`);
					await tx.execute(
						sql.raw(`
							do $$ begin
								if not exists (select 1 from pg_roles where rolname = '${this.roles.runtime}') then
									create role ${runtimeIdent};
								end if;
								if not exists (select 1 from pg_roles where rolname = '${this.roles.migrator}') then
									create role ${migratorIdent};
								end if;
								execute format(
									'alter role ${runtimeIdent} login noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls password %L',
									current_setting('keyzori.runtime_password')
								);
								execute format(
									'alter role ${migratorIdent} login noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls password %L',
									current_setting('keyzori.migrator_password')
								);
								perform set_config('keyzori.runtime_password', '', true);
								perform set_config('keyzori.migrator_password', '', true);
							end $$
						`),
					);
					await tx.execute(
						sql.raw(
							`alter role ${runtimeIdent} set search_path = public, pg_catalog`,
						),
					);
					await tx.execute(
						sql.raw(
							`alter role ${migratorIdent} set search_path = public, pg_catalog`,
						),
					);
					for (const statement of localProvisionStatements({
						database: info.database,
						runtimeLogin: this.roles.runtime,
						schemaOwner: this.roles.migrator,
						runtimeGrantee: this.roles.runtime,
					}))
						await tx.execute(sql.raw(statement));
					return {
						runtimeUrl: roleConnectionUrl(
							bootstrapUrl,
							this.roles.runtime,
							runtimePassword,
						),
						migrationUrl: roleConnectionUrl(
							bootstrapUrl,
							this.roles.migrator,
							migratorPassword,
						),
					};
				},
				deadlineAt,
			);
		} catch (error) {
			if (sqlState(error) === "42501")
				throw new MigrationError(
					"MIGRATION_ROLE_REQUIRED",
					"Automatic role provisioning lacks required PostgreSQL privileges",
				);
			throw error;
		}
	}
}
