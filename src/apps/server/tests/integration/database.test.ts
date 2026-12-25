import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { Config } from "../../core/config/Config";
import { Database } from "../../core/database/Database";
import {
	MigrationError,
	MigrationService,
} from "../../core/database/MigrationService";
import { RoleProvisioner } from "../../core/database/RoleProvisioner";
import { KeyGenerator } from "../../core/security/KeyGenerator";
import { ServerServices } from "../../core/ServerServices";
import { TcpProxy } from "../fixtures/TcpProxy";
import { TestDatabase } from "../fixtures/TestDatabase";

describe("PostgreSQL runtime role privilege isolation, RoleProvisioner, and connection deadlines", () => {
	test("keyzori_server runtime role has zero DDL/journal/SET ROLE privileges and append-only audit & usage history", async () => {
		const fixture = new TestDatabase();
		const { runtimeUrl, migrationUrl } = await fixture.startWithRoles();
		const migrator = new Database(migrationUrl, 2);
		const runtime = new Database(runtimeUrl, 2);

		try {
			await new MigrationService(migrator).run();
			await new MigrationService(runtime).verifyRuntime();

			// Privileged admin/owner credentials must be refused by verifyRuntime().
			await expect(
				new MigrationService(fixture.database).verifyRuntime(),
			).rejects.toMatchObject({
				name: "MigrationError",
				code: "RUNTIME_ROLE_REQUIRED",
			} satisfies Partial<MigrationError>);

			// Even if the login role defaults search_path to pg_catalog, Database resets it to public, pg_temp.
			const runtimeRole = new URL(runtimeUrl).username;
			await fixture.database.client.unsafe(
				`alter role "${runtimeRole}" set search_path = pg_catalog`,
			);
			const freshRuntime = new Database(runtimeUrl, 1);
			try {
				const path = await freshRuntime.transaction(async (tx) => {
					const [row] = await tx.execute<{ search_path: string }>(
						sql`show search_path`,
					);
					return row?.search_path ?? "";
				});
				expect(path).toContain("public");
			} finally {
				await freshRuntime.close();
			}

			// Runtime role can append to audit_logs and usage_operations.
			const auditId = Bun.randomUUIDv7();
			const usageId = Bun.randomUUIDv7();
			const licId = Bun.randomUUIDv7();
			await runtime.client`
				insert into audit_logs (id, action, actor, target_type, request_id)
				values (${auditId}, 'test.append', '{"kind":"system","id":"t","name":"T"}'::jsonb, 'system', 'req-1')
			`;
			await runtime.client`
				insert into usage_operations (id, license_id, principal_id, idempotency_key, fingerprint, request_id, entries)
				values (${usageId}, ${licId}, 'root', 'idem-1', 'fp-1', 'req-1', '[]'::jsonb)
			`;

			// Runtime role must fail with 42501 on every DDL, temp table, role escalation, journal write, or append-only mutation.
			for (const forbiddenSql of [
				"create table illegal_runtime_table (id int)",
				"create temp table illegal_temp (id int)",
				"drop table licenses",
				"alter table licenses add column pwn text",
				`set role "${new URL(migrationUrl).username}"`,
				"set role keyzori_server",
				"insert into drizzle.__drizzle_migrations (hash, created_at, name) values ('h', 1, 'n')",
				"update drizzle.__drizzle_migrations set name = 'tampered'",
				"delete from drizzle.__drizzle_migrations",
				"select nextval('drizzle.__drizzle_migrations_id_seq')",
				`update audit_logs set action = 'tampered' where id = '${auditId}'`,
				`delete from audit_logs where id = '${auditId}'`,
				"truncate audit_logs",
				`update usage_operations set fingerprint = 'tampered' where id = '${usageId}'`,
				`delete from usage_operations where id = '${usageId}'`,
				"truncate usage_operations",
			]) {
				await expect(runtime.client.unsafe(forbiddenSql)).rejects.toMatchObject(
					{ errno: "42501" },
				);
			}

			// Over-granting UPDATE or DELETE on append-only tables causes verifyRuntime() to fail closed!
			await migrator.client.unsafe(
				"grant delete on public.audit_logs to keyzori_server",
			);
			await expect(
				new MigrationService(runtime).verifyRuntime(),
			).rejects.toMatchObject({
				code: "RUNTIME_ROLE_REQUIRED",
			});

			await migrator.client.unsafe(
				"revoke delete on public.audit_logs from keyzori_server",
			);
			await new MigrationService(runtime).verifyRuntime();
		} finally {
			await Promise.allSettled([
				runtime.close(),
				migrator.close(),
				fixture.stop(),
			]);
		}
	});

	test("RoleProvisioner atomically provisions least-privilege roles and refuses unversioned nonempty databases", async () => {
		const suffix = Bun.randomUUIDv7().replaceAll("-", "").slice(0, 16);
		const roles = {
			runtime: `kz_prov_rt_${suffix}`,
			migrator: `kz_prov_mg_${suffix}`,
		};
		const fixture = new TestDatabase();
		await fixture.start(false);

		let provisionedMigrator: Database | undefined;
		let provisionedRuntime: Database | undefined;
		try {
			// Unversioned nonempty database is refused before creating roles or altering grants.
			await fixture.database.client`create table preexisting_data (id int)`;
			await expect(
				new RoleProvisioner(fixture.database, roles).provision(fixture.url),
			).rejects.toMatchObject({ code: "SCHEMA_INCOMPATIBLE" });
			await fixture.database.client`drop table preexisting_data`;

			// Passwordless bootstrap URL is refused.
			const passwordless = new URL(fixture.url);
			passwordless.password = "";
			await expect(
				new RoleProvisioner(fixture.database, roles).provision(
					passwordless.href,
				),
			).rejects.toMatchObject({ code: "MIGRATION_ROLE_REQUIRED" });

			// Clean bootstrap provisions distinct migrator + runtime credentials with deterministic HKDF passwords.
			const urls = await new RoleProvisioner(fixture.database, roles).provision(
				fixture.url,
			);
			expect(new URL(urls.migrationUrl).username).toBe(roles.migrator);
			expect(new URL(urls.runtimeUrl).username).toBe(roles.runtime);
			expect(new URL(urls.migrationUrl).password).not.toBe(
				new URL(urls.runtimeUrl).password,
			);

			provisionedMigrator = new Database(urls.migrationUrl, 1);
			provisionedRuntime = new Database(urls.runtimeUrl, 1);
			await new MigrationService(provisionedMigrator).run();
			expect(await provisionedRuntime.ping()).toBe(true);

			// Provisioned runtime login lacks superuser, createdb, createrole, and public CREATE.
			const [attrs] = await provisionedRuntime.client<
				{
					rolsuper: boolean;
					rolcreatedb: boolean;
					rolcreaterole: boolean;
					can_create: boolean;
				}[]
			>`
				select r.rolsuper, r.rolcreatedb, r.rolcreaterole,
					has_schema_privilege(current_user, 'public', 'CREATE') as can_create
				from pg_roles r where r.rolname = current_user
			`;
			expect(attrs).toEqual({
				rolsuper: false,
				rolcreatedb: false,
				rolcreaterole: false,
				can_create: false,
			});
		} finally {
			await Promise.allSettled([
				provisionedRuntime?.close(),
				provisionedMigrator?.close(),
			]);
			await fixture.stop();
			const admin = new Database(Bun.env.KZ_TEST_DATABASE_URL!, 1);
			try {
				await admin.client
					.unsafe(`drop role if exists "${roles.runtime}", "${roles.migrator}"`)
					.catch(() => undefined);
			} finally {
				await admin.close();
			}
		}
	});

	test("enforces transaction/pool deadlines, survives TcpProxy blackholes, and isolates background publication pool", async () => {
		const fixture = new TestDatabase();
		await fixture.start(true);
		const proxy = new TcpProxy(new URL(fixture.url));
		const proxiedUrl = await proxy.start();
		const singlePool = new Database(fixture.url, 1);
		const proxiedDb = new Database(proxiedUrl, 2);
		const services = new ServerServices(
			new Config({
				KZ_DATABASE_URL: fixture.url,
				KZ_REDIS_URL: Bun.env.KZ_TEST_REDIS_URL ?? "redis://127.0.0.1:6379",
				KZ_MASTER_KEY: new KeyGenerator().master(),
				KZ_API_HOST: "127.0.0.1",
				KZ_LOG_LEVEL: "error",
			}),
			undefined,
			{ isolatePublication: true, poolSize: 2 },
		);

		try {
			// 1. Slow SQL query and JS callback overrun both abort with TIMEOUT and roll back writes.
			const groupId = Bun.randomUUIDv7();
			await expect(
				singlePool.transaction(
					async (tx) => {
						await tx.execute(
							sql`insert into groups (id, name, created_by, updated_by) values (${groupId}, 'RollBackMe', 'root', 'root')`,
						);
						await tx.execute(sql`select pg_sleep(1)`);
					},
					"none",
					Date.now() + 80,
				),
			).rejects.toMatchObject({ diagnosticCause: "TIMEOUT" });

			const [persisted] = await singlePool.client`
				select id from groups where id = ${groupId}
			`;
			expect(persisted).toBeUndefined();

			// 2. TcpProxy mid-transaction response blackhole aborts within deadline without hanging.
			expect(await proxiedDb.ping()).toBe(true);
			const blackholeStarted = performance.now();
			await expect(
				proxiedDb.transaction(
					async (tx) => {
						await tx.execute(sql`select 1`);
						proxy.dropResponses = true;
						await tx.execute(sql`select 1`);
					},
					"none",
					Date.now() + 150,
				),
			).rejects.toMatchObject({ diagnosticCause: "TIMEOUT" });
			expect(performance.now() - blackholeStarted).toBeLessThan(1500);

			// 3. Foreground pool saturation does not block background outbox publication on publicationDatabase.
			const holdFg = Promise.withResolvers<void>();
			const fgEntered = Promise.withResolvers<void>();
			await services.licenses.create(
				{},
				{
					principal: { kind: "root", id: "root", name: "Root", scopes: [] },
					clientIp: "127.0.0.1",
					requestId: Bun.randomUUIDv7(),
					idempotencyKey: Bun.randomUUIDv7(),
				},
			);

			// services has poolSize=2 with isolatePublication=true -> 1 foreground connection, 1 publication connection.
			const heldTx = services.database.transaction(async (tx) => {
				await tx.execute(sql`select 1`);
				fgEntered.resolve();
				await holdFg.promise;
			}, "none");
			await fgEntered.promise;

			const published = await services.activity.publish();
			expect(published).toBeGreaterThanOrEqual(1);
			holdFg.resolve();
			await heldTx;
		} finally {
			services.redis.close();
			await Promise.allSettled([
				services.database.close(),
				services.publicationDatabase?.close(),
				proxiedDb.close(),
				singlePool.close(),
				proxy.stop(),
				fixture.stop(),
			]);
		}
	});
});
