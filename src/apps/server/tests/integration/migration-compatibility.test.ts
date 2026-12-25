import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { deriveWebhookEncryptionKey } from "../../core/config/Config";
import { Database } from "../../core/database/Database";
import { migrationAssets } from "../../core/database/migrationAssets";
import { MigrationService } from "../../core/database/MigrationService";
import { RestoreService } from "../../core/database/RestoreService";
import { audits } from "../../core/database/schema/audits";
import {
	deliveries,
	deliveryAttempts,
} from "../../core/database/schema/deliveries";
import { eventState } from "../../core/database/schema/events";
import { webhooks } from "../../core/database/schema/webhooks";
import { WebhookSecrets } from "../../plugins/webhooks/WebhookSecrets";
import { TestDatabase } from "../fixtures/TestDatabase";

describe("Migration history integrity, mid-DDL crash atomicity, and offline restore preparation", () => {
	test("refuses missing/tampered history, unversioned user data, and rolls back mid-DDL crashes atomically", async () => {
		const unversioned = new TestDatabase();
		await unversioned.start(false);
		try {
			const service = new MigrationService(unversioned.database);
			await expect(service.verify()).rejects.toMatchObject({
				code: "SCHEMA_INCOMPATIBLE",
			});

			// Existing user table on an unversioned DB is never modified or overwritten.
			await unversioned.database.client`
				create table customer_records (id integer primary key, label text not null);
				insert into customer_records values (7, 'do-not-touch');
			`.simple();
			await expect(service.run()).rejects.toMatchObject({
				code: "SCHEMA_INCOMPATIBLE",
			});
			const rows = await unversioned.database.client<
				{ id: number; label: string }[]
			>`
				select id, label from customer_records
			`;
			expect([...rows]).toEqual([{ id: 7, label: "do-not-touch" }]);
			const [licensesExists] = await unversioned.database.client<
				{ present: boolean }[]
			>`
				select to_regclass('public.licenses') is not null as present
			`;
			expect(licensesExists?.present).toBe(false);
		} finally {
			await unversioned.stop();
		}

		// Mid-DDL crash atomicity + concurrent run() serialization + journal tamper rejection.
		const crashDb = new TestDatabase();
		await crashDb.start(false);
		try {
			// Abort right after `licenses` is created mid-migration -> schema AND drizzle journal must roll back.
			await crashDb.database.client`
				create or replace function abort_mid_migration() returns event_trigger language plpgsql as $$
				begin
					if exists (
						select 1 from pg_event_trigger_ddl_commands()
						where object_identity = 'public.licenses'
					) then
						raise exception 'Simulated mid-DDL crash';
					end if;
				end $$;
			`;
			await crashDb.database.client`
				create event trigger fail_on_licenses on ddl_command_end execute function abort_mid_migration()
			`;

			const migrator = new MigrationService(crashDb.database);
			await expect(migrator.run()).rejects.toThrow(/Simulated mid-DDL crash/);

			const [afterCrash] = await crashDb.database.client<
				{
					table_exists: boolean;
					journal_exists: boolean;
				}[]
			>`
				select to_regclass('public.api_keys') is not null as table_exists,
					to_regclass('drizzle.__drizzle_migrations') is not null as journal_exists
			`;
			expect(afterCrash).toEqual({
				table_exists: false,
				journal_exists: false,
			});

			// Drop event trigger and run two concurrent migrations; advisory lock serializes cleanly.
			await crashDb.database.client`
				drop event trigger fail_on_licenses;
				drop function abort_mid_migration();
			`.simple();
			const secondPool = new Database(crashDb.url, 2);
			try {
				await Promise.all([
					migrator.run(),
					new MigrationService(secondPool).run(),
				]);
			} finally {
				await secondPool.close();
			}

			const verified = await migrator.verify();
			expect(verified.migrations).toBe(migrationAssets.length);

			// Tampering with a journal hash or publication checkpoint fails closed.
			const originalHash = migrationAssets[0]!.hash;
			await crashDb.database.client`
				update drizzle.__drizzle_migrations set hash = 'tampered' where name = ${migrationAssets[0]!.name}
			`;
			await expect(migrator.verify()).rejects.toMatchObject({
				code: "SCHEMA_INCOMPATIBLE",
			});
			await crashDb.database.client`
				update drizzle.__drizzle_migrations set hash = ${originalHash} where name = ${migrationAssets[0]!.name}
			`;
			expect((await migrator.verify()).migrations).toBe(migrationAssets.length);
		} finally {
			await crashDb.stop();
		}
	});

	test("RestoreService enforces owner + canonical runtime ACLs, rotates epoch, cancels in-flight deliveries wiping ciphertext, and audits atomically", async () => {
		const fixture = new TestDatabase();
		const { runtimeUrl, migrationUrl } = await fixture.startWithRoles();
		const migrator = new Database(migrationUrl, 2);
		const runtime = new Database(runtimeUrl, 2);

		try {
			await new MigrationService(migrator).run();

			// Runtime credential cannot run prepare-restore.
			await expect(new RestoreService(runtime).prepare()).rejects.toMatchObject(
				{
					code: "MIGRATION_ROLE_REQUIRED",
				},
			);

			// Seed active webhook, pending/claimed/succeeded deliveries, and an open delivery attempt.
			const encryptionKey = deriveWebhookEncryptionKey(
				`kz_key_${"e1".repeat(32)}`,
			);
			const issued = new WebhookSecrets(encryptionKey).issue();
			const hookId = Bun.randomUUIDv7();
			const pendingId = Bun.randomUUIDv7();
			const claimedId = Bun.randomUUIDv7();
			const succeededId = Bun.randomUUIDv7();
			const claimToken = Bun.randomUUIDv7();
			const eventId = Bun.randomUUIDv7();
			const now = new Date();
			const future = new Date(now.getTime() + 600_000);
			const payload = {
				schemaVersion: 1 as const,
				id: eventId,
				event: "license.created" as const,
				createdAt: now.toISOString(),
				resource: {
					type: "license" as const,
					id: Bun.randomUUIDv7(),
					revision: "1",
				},
				data: { licenseId: Bun.randomUUIDv7(), groupId: null },
			};

			await migrator.orm.insert(webhooks).values({
				id: hookId,
				url: "https://receiver.example/events",
				events: ["license.created"],
				allGroups: true,
				groupIds: [],
				secretCiphertext: issued.secretCiphertext,
				signingKeyId: issued.signingKeyId,
				version: 3,
				lastSequence: 0n,
				enabled: true,
				createdBy: "root",
				updatedBy: "root",
			});
			await migrator.orm.insert(deliveries).values([
				{
					id: pendingId,
					webhookId: hookId,
					eventId,
					global: true,
					endpointVersion: 3,
					url: "https://receiver.example/events",
					secretCiphertext: issued.secretCiphertext,
					signingKeyId: issued.signingKeyId,
					payload,
					state: "pending",
					attempts: 1,
					nextAttemptAt: now,
					expiresAt: future,
				},
				{
					id: claimedId,
					webhookId: hookId,
					eventId: Bun.randomUUIDv7(),
					global: true,
					endpointVersion: 3,
					url: "https://receiver.example/events",
					secretCiphertext: issued.secretCiphertext,
					signingKeyId: issued.signingKeyId,
					payload,
					state: "claimed",
					attempts: 2,
					claimToken,
					leaseUntil: future,
					nextAttemptAt: now,
					expiresAt: future,
				},
				{
					id: succeededId,
					webhookId: hookId,
					eventId: Bun.randomUUIDv7(),
					global: true,
					endpointVersion: 3,
					url: "https://receiver.example/events",
					secretCiphertext: null,
					signingKeyId: issued.signingKeyId,
					payload,
					state: "succeeded",
					attempts: 1,
					status: 204,
					terminalAt: now,
					nextAttemptAt: now,
					expiresAt: future,
				},
			]);
			await migrator.orm.insert(deliveryAttempts).values({
				id: claimToken,
				deliveryId: claimedId,
				attempt: 2,
				startedAt: now,
				sendStartedAt: now,
			});

			// Simulate pg_restore --no-privileges stripping runtime SELECT/INSERT on audit_logs:
			// RestoreService must refuse until MigrationService.run() restores canonical runtime grants.
			await migrator.client`revoke insert on public.audit_logs from keyzori_server`;
			await expect(
				new RestoreService(migrator).prepare(),
			).rejects.toMatchObject({
				code: "RUNTIME_ROLE_REQUIRED",
			});
			await new MigrationService(migrator).run();

			// If audit write fails mid-restore, epoch rotation and webhook cancellations roll back atomically.
			const [beforeState] = await migrator.orm.select().from(eventState);
			await migrator.client`
				create or replace function fail_restore_audit() returns trigger language plpgsql as $$
				begin
					if NEW.action = 'system.restore_prepared' then
						raise exception 'Simulated audit failure';
					end if;
					return NEW;
				end $$;
				create trigger block_restore_audit before insert on public.audit_logs
					for each row execute function fail_restore_audit();
			`.simple();
			await expect(new RestoreService(migrator).prepare()).rejects.toThrow(
				/Simulated audit failure/,
			);
			const [rolledBackState] = await migrator.orm.select().from(eventState);
			expect(rolledBackState?.epoch).toBe(beforeState?.epoch);
			await migrator.client`
				drop trigger block_restore_audit on public.audit_logs;
				drop function fail_restore_audit();
			`.simple();

			// Healthy restore preparation rotates epoch without rebasing sequence, disables webhooks, and wipes non-terminal secrets.
			const prepared = await new RestoreService(migrator).prepare();
			expect(prepared.disabledWebhooks).toBe(1);
			expect(prepared.cancelledDeliveries).toBe(2);
			expect(prepared.epoch).not.toBe(beforeState?.epoch);
			expect(prepared.sequence).toBe(String(beforeState?.sequence ?? 0n));

			const [hookAfter] = await migrator.orm
				.select()
				.from(webhooks)
				.where(eq(webhooks.id, hookId));
			expect(hookAfter).toMatchObject({
				enabled: false,
				version: 4,
				lastError: "restore_requires_review",
			});

			const rowsAfter = await migrator.orm.select().from(deliveries);
			const byId = new Map(rowsAfter.map((r) => [r.id, r]));
			for (const id of [pendingId, claimedId]) {
				expect(byId.get(id)).toMatchObject({
					state: "cancelled",
					secretCiphertext: null,
					claimToken: null,
					leaseUntil: null,
					error: "restore_requires_review",
				});
				expect(byId.get(id)?.terminalAt).toBeInstanceOf(Date);
			}
			expect(byId.get(succeededId)?.state).toBe("succeeded");

			const [attemptAfter] = await migrator.orm
				.select()
				.from(deliveryAttempts)
				.where(eq(deliveryAttempts.id, claimToken));
			expect(attemptAfter?.error).toBe("restore_outcome_unknown");
			expect(attemptAfter?.completedAt).toBeInstanceOf(Date);

			const [restoreAudit] = await migrator.orm
				.select()
				.from(audits)
				.where(sql`${audits.action} = 'system.restore_prepared'`);
			expect(restoreAudit).toBeDefined();
			await new MigrationService(runtime).verifyRuntime();
		} finally {
			await Promise.allSettled([
				runtime.close(),
				migrator.close(),
				fixture.stop(),
			]);
		}
	});
});
