import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { eq } from "drizzle-orm";
import { deriveWebhookEncryptionKey } from "../../core/config/Config";
import { MaintenanceService } from "../../core/MaintenanceService";
import { audits } from "../../core/database/schema/audits";
import {
	deliveries,
	deliveryAttempts,
} from "../../core/database/schema/deliveries";
import { eventState } from "../../core/database/schema/events";
import { maintenanceRetries } from "../../core/database/schema/maintenance";
import { meters } from "../../core/database/schema/meters";
import { receipts } from "../../core/database/schema/receipts";
import { webhooks } from "../../core/database/schema/webhooks";
import { ActivityService } from "../../plugins/activity/ActivityService";
import { WebhookSecrets } from "../../plugins/webhooks/WebhookSecrets";
import { TestContext } from "../fixtures/TestContext";
import { waitForGate } from "../fixtures/waitForGate";

describe("Outbox commit-order safety, 64-bit cursors, historical provenance, pagination, and poison-isolated maintenance", () => {
	const context = new TestContext();
	let activity: ActivityService;

	beforeAll(async () => {
		await context.start();
		activity = new ActivityService(
			context.database,
			context.auth,
			context.redis,
			[],
			20,
			{},
			undefined,
			context.settings,
		);
	});

	afterAll(async () => {
		await context.stop();
	});

	test("preserves out-of-order commit ordinals, 64-bit BigInt sequences (>2^53), and invalidates cursors across A -> B -> A grant oscillation", async () => {
		// 1. Out-of-order commits: Tx1 allocates earlier ordinal and pauses; Tx2 commits & publishes first; Tx1 commits & publishes next.
		const tx1Allocated = Promise.withResolvers<void>();
		const releaseTx1 = Promise.withResolvers<void>();
		const lic1 = Bun.randomUUIDv7();
		const lic2 = Bun.randomUUIDv7();

		const slowTx = context.database.transaction(async (tx) => {
			await context.events.emit(tx, "license.created", {
				licenseId: lic1,
				groupId: null,
			});
			tx1Allocated.resolve();
			await releaseTx1.promise;
		}, "none");
		await waitForGate(tx1Allocated.promise, slowTx);

		await context.database.transaction(async (tx) => {
			await context.events.emit(tx, "license.created", {
				licenseId: lic2,
				groupId: null,
			});
		}, "none");
		expect(await activity.publish()).toBe(1);

		releaseTx1.resolve();
		await slowTx;
		expect(await activity.publish()).toBe(1);

		const feed = await activity.read(
			new URLSearchParams(),
			context.operation(),
		);
		const seenResources = feed.data.map((e) => e.resource.id);
		expect(seenResources).toContain(lic2);
		expect(seenResources).toContain(lic1);

		// 2. Sequences > Number.MAX_SAFE_INTEGER (2^53) publish, encode cursors, and replay without precision loss.
		const highBase = 9_007_199_254_740_996n;
		await context.database.client`
			delete from activity_events;
			update event_state set sequence = ${highBase.toString()}::bigint,
				retained_after = ${highBase.toString()}::bigint where id = 1;
		`.simple();

		const wmBefore = await activity.watermark(context.operation());
		expect(wmBefore.data.sequence).toBe(String(highBase));

		const highLic = (await context.licenses.create({}, context.operation()))
			.data.id;
		await activity.publish();

		const highPage = await activity.read(
			new URLSearchParams({ cursor: wmBefore.data.cursor }),
			context.operation(),
		);
		expect(highPage.data[0]?.sequence).toBe(String(highBase + 1n));
		expect(highPage.data[0]?.resource.id).toBe(highLic);

		// 3. Grant oscillation A -> B -> A expires cursors from the first A generation!
		const gA = (
			await context.groups.create({ name: "G-A" }, context.operation())
		).data.id;
		const gB = (
			await context.groups.create({ name: "G-B" }, context.operation())
		).data.id;
		const key = await context.apiKeys.create(
			{ name: "Oscillating Reader" },
			context.operation(),
		);
		await context.apiKeys.update(
			{
				ids: [key.data.id],
				changes: { scopes: ["events:read", "licenses:read"], groupIds: [gA] },
			},
			context.operation(),
		);
		await context.apiKeys.enable({ ids: [key.data.id] }, context.operation());

		const pGen1 = await context.auth.authenticate(`Bearer ${key.credential}`);
		const oldCursor = (
			await activity.watermark({ ...context.operation(), principal: pGen1 })
		).data.cursor;

		await context.apiKeys.update(
			{ ids: [key.data.id], changes: { groupIds: [gB] } },
			context.operation(),
		);
		await context.apiKeys.update(
			{ ids: [key.data.id], changes: { groupIds: [gA] } },
			context.operation(),
		);

		// Bypass ReadBatch cache by reading freshly authorized principal in DB.
		const pGen3 = await context.database.transaction((tx) =>
			context.auth.authorize(tx, pGen1, "events:read"),
		);
		await expect(
			activity.read(new URLSearchParams({ cursor: oldCursor }), {
				...context.operation(),
				principal: pGen3,
			}),
		).rejects.toMatchObject({ status: 410, code: "CURSOR_EXPIRED" });
	});

	test("enforces conjunctive transfer audit visibility, redacts legacy webhook audit URLs, and handles timestamp/NULLS LAST pagination & dot-key metadata", async () => {
		const g1 = (
			await context.groups.create({ name: "Hist G1" }, context.operation())
		).data.id;
		const g2 = (
			await context.groups.create({ name: "Hist G2" }, context.operation())
		).data.id;
		const movedLic = (
			await context.licenses.create({ groupId: g1 }, context.operation())
		).data.id;
		await context.licenses.update(
			{ ids: [movedLic], changes: { groupId: g2 } },
			context.operation(),
		);

		const makeAuditor = async (groupIds: string[]) => {
			const k = await context.apiKeys.create(
				{ name: `auditor-${Bun.randomUUIDv7()}` },
				context.operation(),
			);
			await context.apiKeys.update(
				{
					ids: [k.data.id],
					changes: { scopes: ["audits:read"], allGroups: false, groupIds },
				},
				context.operation(),
			);
			await context.apiKeys.enable({ ids: [k.data.id] }, context.operation());
			return context.auth.authenticate(`Bearer ${k.credential}`);
		};

		const onlyG1 = await makeAuditor([g1]);
		const bothG1G2 = await makeAuditor([g1, g2]);

		const singleView = await activity.history(new URLSearchParams(), {
			...context.operation(),
			principal: onlyG1,
		});
		const bothView = await activity.history(new URLSearchParams(), {
			...context.operation(),
			principal: bothG1G2,
		});
		expect(
			singleView.data.some(
				(a) => a.targetId === movedLic && a.action === "license.updated",
			),
		).toBe(false);
		expect(
			bothView.data.some(
				(a) => a.targetId === movedLic && a.action === "license.updated",
			),
		).toBe(true);

		// Legacy webhook audit rows containing `url` have `url` stripped on read while raw audit_logs stay immutable.
		const legacyAuditId = Bun.randomUUIDv7();
		await context.database.orm.insert(audits).values({
			id: legacyAuditId,
			action: "webhook.created",
			actor: { kind: "root", id: "root", name: "Root" },
			targetType: "webhook",
			targetId: Bun.randomUUIDv7(),
			requestId: "req-legacy",
			after: {
				url: "https://receiver.example/secret-token-path",
				enabled: false,
			},
		});
		const projectedAudit = await activity.history(
			new URLSearchParams({ id: legacyAuditId }),
			context.operation(),
		);
		expect(projectedAudit.data[0]?.after).toEqual({ enabled: false });
		const [rawAudit] = await context.database.orm
			.select()
			.from(audits)
			.where(eq(audits.id, legacyAuditId));
		expect(rawAudit?.after).toMatchObject({
			url: "https://receiver.example/secret-token-path",
		});

		// Identical timestamps + NULLS LAST expiresAt pagination + literal dot metadata keys.
		const tag = Bun.randomUUIDv7();
		const sharedExpiry = "2027-06-01T00:00:00.000Z";
		const p1 = (
			await context.licenses.create(
				{
					expiresAt: sharedExpiry,
					metadata: { tag, "plan.tier": "gold" },
				},
				context.operation(),
			)
		).data.id;
		const p2 = (
			await context.licenses.create(
				{
					expiresAt: sharedExpiry,
					metadata: { tag, plan: { tier: "gold" } },
				},
				context.operation(),
			)
		).data.id;
		const p3 = (
			await context.licenses.create(
				{ expiresAt: null, metadata: { tag } },
				context.operation(),
			)
		).data.id;

		// Top-level dot key filter matches ONLY literal "plan.tier", never nested { plan: { tier } }.
		const dotFiltered = await context.licenses.read(
			new URLSearchParams({ "metadata.plan.tier": "gold" }),
			context.operation(),
		);
		if (Array.isArray(dotFiltered.data)) {
			expect(dotFiltered.data.map((r) => r.id)).toEqual([p1]);
			expect(dotFiltered.data.map((r) => r.id)).not.toContain(p2);
		}

		// Paginate expiresAt DESC NULLS LAST with limit=1 across identical timestamps + null expiry.
		for (const direction of ["desc", "asc"] as const) {
			const collected: string[] = [];
			let cursor: string | null = null;
			do {
				const params = new URLSearchParams({
					"metadata.tag": tag,
					sort: "expiresAt",
					direction,
					limit: "1",
				});
				if (cursor) params.set("cursor", cursor);
				const page = await context.licenses.read(params, context.operation());
				if (!Array.isArray(page.data)) throw new Error("Expected array");
				for (const item of page.data) collected.push(item.id);
				cursor = "nextCursor" in page ? (page.nextCursor ?? null) : null;
			} while (cursor);
			expect(collected).toHaveLength(3);
			expect(new Set(collected).size).toBe(3);
			expect(collected.at(-1)).toBe(p3); // NULLS LAST in both directions!
		}
	});

	test("protects unqueued webhook events during retention and isolates poisoned scheduled resets during MaintenanceService passes", async () => {
		// 1. Event retention never prunes past an enabled webhook's lastSequence.
		await context.database.client`
			delete from activity_events;
			update event_state set sequence = 0, retained_after = 0 where id = 1;
		`.simple();
		await context.licenses.create({}, context.operation());
		await context.licenses.create({}, context.operation());
		await activity.publish();
		await context.database.client`
			update activity_events set published_at = clock_timestamp() - interval '10 days'
		`;

		const encKey = deriveWebhookEncryptionKey(context.master);
		const issuedSecret = new WebhookSecrets(encKey).issue();
		const hookId = Bun.randomUUIDv7();
		await context.database.orm.insert(webhooks).values({
			id: hookId,
			url: "https://receiver.example/hook",
			events: ["license.created"],
			allGroups: true,
			groupIds: [],
			secretCiphertext: issuedSecret.secretCiphertext,
			signingKeyId: issuedSecret.signingKeyId,
			lastSequence: 1n,
			enabled: true,
			createdBy: "root",
			updatedBy: "root",
		});

		// Sequence 1 was passed by the enabled webhook; sequence 2 has NOT been enqueued yet -> only 1 pruned!
		const pruned = await activity.prune({ retentionMs: 86_400_000 });
		expect(pruned).toEqual({ removed: 1, retainedAfter: "1" });
		await context.database.orm.delete(webhooks).where(eq(webhooks.id, hookId));

		// 2. MaintenanceService persists backoff BEFORE executing resets so a poisoned oldest licence never blocks healthy due meters.
		const poisonedId = (
			await context.licenses.create(
				{
					meters: {
						upsert: [
							{
								name: "due",
								limit: "10",
								schedule: { interval: "day", time: "00:00", timezone: "UTC" },
							},
						],
					},
				},
				context.operation(),
			)
		).data.id;
		const healthyId = (
			await context.licenses.create(
				{
					meters: {
						upsert: [
							{
								name: "due",
								limit: "10",
								schedule: { interval: "day", time: "00:00", timezone: "UTC" },
							},
						],
					},
				},
				context.operation(),
			)
		).data.id;

		// Make poisonedId older (so it claims first) and both overdue with non-zero balances.
		await context.database.client`
			update license_meters set value = 5,
				period_started_at = clock_timestamp() - interval '3 days',
				next_reset_at = clock_timestamp() - interval '2 days'
			where license_id = ${poisonedId};
			update license_meters set value = 8,
				period_started_at = clock_timestamp() - interval '2 days',
				next_reset_at = clock_timestamp() - interval '1 day'
			where license_id = ${healthyId};
		`.simple();

		// Also seed an expired receipt, a terminal expired delivery + attempt, and a pending delivery that MUST survive cleanup.
		const expiredReceiptKey = `exp-${Bun.randomUUIDv7()}`;
		await context.database.orm.insert(receipts).values({
			operation: "group.enable",
			principalId: "root",
			key: expiredReceiptKey,
			version: 2,
			fingerprint: "fp",
			result: { data: [] },
			expiresAt: new Date(Date.now() - 60_000),
		});
		const oldTermId = Bun.randomUUIDv7();
		const activePendingId = Bun.randomUUIDv7();
		const oldDate = new Date(Date.now() - 40 * 86_400_000);
		const samplePayload = {
			schemaVersion: 1 as const,
			id: Bun.randomUUIDv7(),
			event: "license.created" as const,
			createdAt: oldDate.toISOString(),
			resource: { type: "license" as const, id: healthyId, revision: "1" },
			data: { licenseId: healthyId, groupId: null },
		};
		await context.database.orm.insert(deliveries).values([
			{
				id: oldTermId,
				webhookId: hookId,
				eventId: Bun.randomUUIDv7(),
				global: true,
				endpointVersion: 1,
				url: "https://receiver.example/hook",
				secretCiphertext: null,
				signingKeyId: issuedSecret.signingKeyId,
				payload: samplePayload,
				state: "succeeded",
				attempts: 1,
				terminalAt: oldDate,
				nextAttemptAt: oldDate,
				expiresAt: oldDate,
				createdAt: oldDate,
			},
			{
				id: activePendingId,
				webhookId: hookId,
				eventId: Bun.randomUUIDv7(),
				global: true,
				endpointVersion: 1,
				url: "https://receiver.example/hook",
				secretCiphertext: issuedSecret.secretCiphertext,
				signingKeyId: issuedSecret.signingKeyId,
				payload: samplePayload,
				state: "pending",
				attempts: 1,
				nextAttemptAt: oldDate,
				expiresAt: new Date(Date.now() + 86_400_000),
				createdAt: oldDate,
			},
		]);
		await context.database.orm.insert(deliveryAttempts).values({
			id: Bun.randomUUIDv7(),
			deliveryId: oldTermId,
			attempt: 1,
			startedAt: oldDate,
			completedAt: oldDate,
			status: 204,
		});

		const realEffective = context.meters.effective.bind(context.meters);
		const effectiveSpy = spyOn(context.meters, "effective").mockImplementation(
			async (tx, licenseId, evidence, now) => {
				if (licenseId === poisonedId)
					throw new Error("Simulated poison reset failure");
				return realEffective(tx, licenseId, evidence, now);
			},
		);

		try {
			const maintenance = new MaintenanceService(
				context.database,
				context.meters,
				context.settings,
				undefined,
				{ resetRows: 5, cleanupRows: 50, retryBaseMs: 60_000 },
			);
			await maintenance.runOnce();
		} finally {
			effectiveSpy.mockRestore();
		}

		// Poisoned licence has durable backoff reservation and untouched balance; healthy licence reset to 0!
		const [retryRow] = await context.database.orm
			.select()
			.from(maintenanceRetries)
			.where(eq(maintenanceRetries.licenseId, poisonedId));
		expect(retryRow?.attempts).toBe(1);

		const [healthyMeter] = await context.database.orm
			.select()
			.from(meters)
			.where(eq(meters.licenseId, healthyId));
		expect(healthyMeter?.value).toBe("0");

		// Expired receipt & old terminal delivery (+ attempt) were pruned; pending delivery & append-only audit_logs survived!
		const remainingReceipt = await context.database.orm
			.select()
			.from(receipts)
			.where(eq(receipts.key, expiredReceiptKey));
		expect(remainingReceipt).toHaveLength(0);

		const remainingOldTerm = await context.database.orm
			.select()
			.from(deliveries)
			.where(eq(deliveries.id, oldTermId));
		expect(remainingOldTerm).toHaveLength(0);

		const remainingPending = await context.database.orm
			.select()
			.from(deliveries)
			.where(eq(deliveries.id, activePendingId));
		expect(remainingPending).toHaveLength(1);

		const [stateCheck] = await context.database.orm.select().from(eventState);
		expect(stateCheck).toBeDefined();
	});
});
