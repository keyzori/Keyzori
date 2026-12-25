import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { connect, createServer, type Socket } from "node:net";
import { eq, sql } from "drizzle-orm";
import { Database } from "../../core/database/Database";
import { audits } from "../../core/database/schema/audits";
import { activityEvents } from "../../core/database/schema/events";
import { meters } from "../../core/database/schema/meters";
import { usageOperations } from "../../core/database/schema/usageOperations";
import { Eligibility } from "../../plugins/validate/Eligibility";
import { LicenseContext } from "../../plugins/licenses/LicenseContext";
import { LicenseService } from "../../plugins/licenses/LicenseService";
import { LicenseUsage } from "../../plugins/licenses/LicenseUsage";
import { MeterSchedule } from "../../plugins/licenses/MeterSchedule";
import { UsageHistory } from "../../plugins/licenses/UsageHistory";
import { TestContext } from "../fixtures/TestContext";
import { waitForGate } from "../fixtures/waitForGate";

/** Forwards client COMMIT to PostgreSQL, then drops PostgreSQL's COMMIT acknowledgement. */
class DropCommitProxy {
	armDropOnCommit = false;
	private readonly sockets = new Set<Socket>();
	private readonly server;
	constructor(private readonly target: URL) {
		this.server = createServer((client) => {
			const upstream = connect({
				host: this.target.hostname,
				port: Number(this.target.port || 5432),
			});
			this.sockets.add(client);
			this.sockets.add(upstream);
			let dropping = false;

			client.on("data", (chunk: Buffer) => {
				if (this.armDropOnCommit && /commit/i.test(chunk.toString("latin1"))) {
					this.armDropOnCommit = false;
					dropping = true;
					upstream.write(chunk, () => {
						// Let local PostgreSQL process COMMIT before severing client reply.
						setTimeout(() => {
							client.destroy();
							upstream.destroy();
						}, 25);
					});
					return;
				}
				upstream.write(chunk);
			});
			upstream.on("data", (chunk: Buffer) => {
				if (!dropping) client.write(chunk);
			});
			client.on("error", () => upstream.destroy());
			upstream.on("error", () => client.destroy());
			client.on("close", () => {
				this.sockets.delete(client);
				upstream.destroy();
			});
			upstream.on("close", () => {
				this.sockets.delete(upstream);
				if (!dropping) client.destroy();
			});
		});
	}
	async start() {
		await new Promise<void>((resolve, reject) => {
			this.server.once("error", reject);
			this.server.listen(0, "127.0.0.1", resolve);
		});
		const addr = this.server.address();
		if (!addr || typeof addr === "string")
			throw new Error("Missing proxy port");
		const url = new URL(this.target);
		url.hostname = "127.0.0.1";
		url.port = String(addr.port);
		return url.href;
	}
	async stop() {
		for (const sock of this.sockets) sock.destroy();
		await new Promise<void>((resolve) => this.server.close(() => resolve()));
	}
}

describe("Atomic counter consumption, lost-COMMIT recovery, replay authority, and calendar/DST schedules", () => {
	const context = new TestContext();

	beforeAll(async () => {
		await context.start();
	});

	afterAll(async () => {
		await context.stop();
	});

	test("recovers lost COMMIT acknowledgements idempotently without double-charging balances, audits, or events", async () => {
		const proxy = new DropCommitProxy(new URL(context.fixture.url));
		const proxiedUrl = await proxy.start();
		const proxiedDb = new Database(proxiedUrl, 2);
		const proxiedLicenses = new LicenseService(
			proxiedDb,
			context.auth,
			context.audit,
			context.events,
			context.settings,
			context.idempotency,
			context.meters,
			context.deletion,
			context.ip,
		);
		const history = new UsageHistory(context.database, context.auth);

		try {
			const created = await context.licenses.create(
				{
					meters: {
						upsert: [
							{
								name: "tokens",
								numericMode: "decimal",
								precision: 3,
								limit: "10",
							},
							{ name: "calls", limit: "5" },
						],
					},
				},
				context.operation(),
			);
			const licenseId = created.data.id;
			await context.licenses.enable({ ids: [licenseId] }, context.operation());

			// Warm up pool connection, then arm post-COMMIT reply drop on a multi-meter consumption.
			expect(await proxiedDb.ping()).toBe(true);
			const retryKey = Bun.randomUUIDv7();
			const op = { ...context.operation(), idempotencyKey: retryKey };
			proxy.armDropOnCommit = true;

			await expect(
				proxiedLicenses.consume(
					{ licenseId, usage: { tokens: "2.375", calls: "1" } },
					op,
				),
			).rejects.toThrow();

			// Wait briefly for the committed WAL write, then retry against the healthy service with the same key.
			await Bun.sleep(30);
			const recovered = await context.licenses.consume(
				{ licenseId, usage: { tokens: "2.375", calls: "1" } },
				op,
			);
			expect(recovered.data.replayed).toBe(true);
			expect(recovered.data.entries).toMatchObject([
				{ name: "calls", before: "0", after: "1", delta: "1" },
				{ name: "tokens", before: "0", after: "2.375", delta: "2.375" },
			]);

			// Verify single charge in DB, single usage_operations row, single audit, single event, and UsageHistory lookup.
			const storedOps = await context.database.orm
				.select()
				.from(usageOperations)
				.where(eq(usageOperations.licenseId, licenseId));
			const storedAudits = await context.database.orm
				.select()
				.from(audits)
				.where(
					sql`${audits.targetId} = ${licenseId} and ${audits.action} = 'usage.consumed'`,
				);
			const storedEvents = await context.database.orm
				.select()
				.from(activityEvents)
				.where(
					sql`${activityEvents.resourceId} = ${licenseId} and ${activityEvents.event} = 'usage.consumed'`,
				);
			expect(storedOps).toHaveLength(1);
			expect(storedAudits).toHaveLength(1);
			expect(storedEvents).toHaveLength(1);

			const lookedUp = await history.lookup(licenseId, op);
			expect(lookedUp.data).toMatchObject({
				id: recovered.data.id,
				historical: true,
				outcome: "accepted",
			});
			expect((await history.read(recovered.data.id, op)).data.id).toBe(
				recovered.data.id,
			);
		} finally {
			await proxiedDb.close();
			await proxy.stop();
		}
	});

	test("isolates invalid siblings in grouped batches, rolls back overdue resets on multi-counter failure, and survives 1-connection pool lock contention", async () => {
		const healthyA = (
			await context.licenses.create(
				{ meters: { upsert: [{ name: "req", limit: "3" }] } },
				context.operation(),
			)
		).data.id;
		const healthyB = (
			await context.licenses.create(
				{ meters: { upsert: [{ name: "req", limit: "3" }] } },
				context.operation(),
			)
		).data.id;
		const exhausted = (
			await context.licenses.create(
				{ meters: { upsert: [{ name: "req", limit: "1" }] } },
				context.operation(),
			)
		).data.id;
		await context.licenses.enable(
			{ ids: [healthyA, healthyB, exhausted] },
			context.operation(),
		);
		await context.licenses.consume(
			{ licenseId: exhausted, usage: { req: "1" } },
			context.operation(),
		);

		// Fire grouped single-meter batch concurrently: exhausted sibling rejects (409) without rolling back healthyA & healthyB.
		const [resA, resExhausted, resB] = await Promise.allSettled([
			context.licenses.consume(
				{ licenseId: healthyA, usage: { req: "2" } },
				context.operation(),
			),
			context.licenses.consume(
				{ licenseId: exhausted, usage: { req: "1" } },
				context.operation(),
			),
			context.licenses.consume(
				{ licenseId: healthyB, usage: { req: "1" } },
				context.operation(),
			),
		]);
		expect(resA.status).toBe("fulfilled");
		expect(resB.status).toBe("fulfilled");
		expect(resExhausted.status).toBe("rejected");

		// Multi-counter failure rolls back lazy overdue scheduled reset + limit_reached events on sibling counter.
		const multiId = (
			await context.licenses.create(
				{
					meters: {
						upsert: [
							{
								name: "daily",
								limit: "5",
								schedule: { interval: "day", time: "00:00", timezone: "UTC" },
							},
							{ name: "strict", limit: "2" },
						],
					},
				},
				context.operation(),
			)
		).data.id;
		await context.licenses.enable({ ids: [multiId] }, context.operation());
		await context.database.client`
			update license_meters
			set value = 4,
				period_started_at = clock_timestamp() - interval '2 days',
				next_reset_at = clock_timestamp() - interval '1 hour'
			where license_id = ${multiId} and name = 'daily'
		`;

		await expect(
			context.licenses.consume(
				{ licenseId: multiId, usage: { daily: "5", strict: "3" } },
				context.operation(),
			),
		).rejects.toMatchObject({ status: 409 });

		// `daily` must NOT have persisted its lazy reset to 0 or emitted meter.reset / meter.limit_reached!
		const [dailyRow] = await context.database.orm
			.select()
			.from(meters)
			.where(
				sql`${meters.licenseId} = ${multiId} and ${meters.name} = 'daily'`,
			);
		expect(dailyRow?.value).toBe("4");
		const leakedEvents = await context.database.orm
			.select()
			.from(activityEvents)
			.where(
				sql`${activityEvents.resourceId} = ${multiId} and ${activityEvents.event} in ('meter.reset', 'meter.limit_reached')`,
			);
		expect(leakedEvents).toHaveLength(0);

		// 1-connection pool resilience: callers waiting on locked healthyA yield the connection so healthyB succeeds.
		const tinyPool = new Database(context.fixture.url, 1);
		const tinyUsage = new LicenseUsage(
			tinyPool,
			context.auth,
			context.audit,
			context.events,
			context.idempotency,
			context.meters,
			new Eligibility(context.settings, context.ip),
			new LicenseContext(context.auth),
		);
		const lockHeld = Promise.withResolvers<void>();
		const releaseLock = Promise.withResolvers<void>();
		const holder = context.database.transaction(async (tx) => {
			await tx.execute(
				sql`select id from licenses where id = ${healthyA} for update`,
			);
			lockHeld.resolve();
			await releaseLock.promise;
		}, "none");

		try {
			await waitForGate(lockHeld.promise, holder);
			const shortBlocked = expect(
				tinyUsage.consume(
					{ licenseId: healthyA, usage: { req: "1" } },
					{ ...context.operation(), deadlineAt: Date.now() + 250 },
				),
			).rejects.toMatchObject({ diagnosticCause: "TIMEOUT" });
			const unblockedSibling = await tinyUsage.consume(
				{ licenseId: healthyB, usage: { req: "1" } },
				context.operation(),
			);
			expect(unblockedSibling.data.entries[0]?.after).toBe("2");
			await shortBlocked;
		} finally {
			releaseLock.resolve();
			await holder;
			await tinyPool.close();
		}
	});

	test("enforces advisory-locked detail reads, current eligibility & dual-group authority on consumption replay, and precision reduction checks", async () => {
		const groupA = (
			await context.groups.create({ name: "Origin Group" }, context.operation())
		).data.id;
		const groupB = (
			await context.groups.create({ name: "Target Group" }, context.operation())
		).data.id;
		await context.groups.enable({ ids: [groupA, groupB] }, context.operation());

		const keyBoth = await context.apiKeys.create(
			{ name: "Consumer" },
			context.operation(),
		);
		await context.apiKeys.update(
			{
				ids: [keyBoth.data.id],
				changes: {
					scopes: ["usage:consume", "licenses:read"],
					allGroups: false,
					groupIds: [groupA, groupB],
				},
			},
			context.operation(),
		);
		await context.apiKeys.enable(
			{ ids: [keyBoth.data.id] },
			context.operation(),
		);
		const principalBoth = await context.auth.authenticate(
			`Bearer ${keyBoth.credential}`,
		);

		const licId = (
			await context.licenses.create(
				{
					groupId: groupA,
					meters: {
						upsert: [
							{
								name: "credits",
								numericMode: "decimal",
								precision: 4,
								limit: "10",
							},
						],
					},
				},
				context.operation(),
			)
		).data.id;
		await context.licenses.enable({ ids: [licId] }, context.operation());

		// 1. LicenseService.read waits on exclusive usage advisory lock (6285) before reading meters.
		const advHeld = Promise.withResolvers<void>();
		const advRelease = Promise.withResolvers<void>();
		let updatedCommitted = false;
		const simulatedCharge = context.database.transaction(async (tx) => {
			await tx.execute(
				sql`select pg_advisory_xact_lock(6285, hashtext((${licId})::uuid::text))`,
			);
			advHeld.resolve();
			await advRelease.promise;
			await tx.execute(
				sql`update license_meters set value = 1.2345 where license_id = ${licId}`,
			);
			updatedCommitted = true;
		}, "none");
		await waitForGate(advHeld.promise, simulatedCharge);

		const reading = context.licenses.read(
			new URLSearchParams({ id: licId }),
			context.operation(),
		);
		await context.fixture.waitForBlockedQuery("%pg_advisory_xact_lock_shared%");
		expect(updatedCommitted).toBe(false);
		advRelease.resolve();
		await simulatedCharge;
		const detail = await reading;
		if ("meters" in detail.data) {
			expect(detail.data.meters[0]?.value).toBe("1.2345");
		} else {
			throw new Error("Expected detail response");
		}

		// Precision reduction from 4 to 2 must fail while balance has 4 fractional digits (1.2345).
		await expect(
			context.licenses.update(
				{
					ids: [licId],
					changes: {
						meters: {
							upsert: [
								{ name: "credits", numericMode: "decimal", precision: 2 },
							],
						},
					},
				},
				context.operation(),
			),
		).rejects.toMatchObject({ status: 400 });

		// 2. Permanent consumption receipt replay checks payload match, current eligibility, and BOTH groups after transfer.
		const consumeKey = Bun.randomUUIDv7();
		const consumeOp = () => ({
			principal: principalBoth,
			clientIp: "127.0.0.1",
			requestId: Bun.randomUUIDv7(),
			idempotencyKey: consumeKey,
		});
		const accepted = await context.licenses.consume(
			{ licenseId: licId, usage: { credits: "1" } },
			consumeOp(),
		);
		expect(accepted.data.replayed).toBe(false);

		// Different payload under same Idempotency-Key -> 409 IDEMPOTENCY_KEY_REUSED.
		await expect(
			context.licenses.consume(
				{ licenseId: licId, usage: { credits: "2" } },
				consumeOp(),
			),
		).rejects.toMatchObject({ status: 409, code: "IDEMPOTENCY_KEY_REUSED" });

		// Transfer licence from groupA -> groupB, then revoke groupA from the API key (leaving only groupB).
		// Replay must fail (403 FORBIDDEN) because receipt provenance belongs to groupA!
		await context.licenses.update(
			{ ids: [licId], changes: { groupId: groupB } },
			context.operation(),
		);
		await context.apiKeys.update(
			{ ids: [keyBoth.data.id], changes: { groupIds: [groupB] } },
			context.operation(),
		);
		const principalOnlyB = await context.auth.authenticate(
			`Bearer ${keyBoth.credential}`,
		);
		await expect(
			context.licenses.consume(
				{ licenseId: licId, usage: { credits: "1" } },
				{ ...consumeOp(), principal: principalOnlyB },
			),
		).rejects.toMatchObject({ status: 403 });

		// Restoring groupA+groupB succeeds while eligible, and fails (409) once licence is disabled.
		await context.apiKeys.update(
			{ ids: [keyBoth.data.id], changes: { groupIds: [groupA, groupB] } },
			context.operation(),
		);
		const restoredPrincipal = await context.auth.authenticate(
			`Bearer ${keyBoth.credential}`,
		);
		expect(
			(
				await context.licenses.consume(
					{ licenseId: licId, usage: { credits: "1" } },
					{ ...consumeOp(), principal: restoredPrincipal },
				)
			).data.replayed,
		).toBe(true);

		await context.licenses.disable({ ids: [licId] }, context.operation());
		await expect(
			context.licenses.consume(
				{ licenseId: licId, usage: { credits: "1" } },
				{ ...consumeOp(), principal: restoredPrincipal },
			),
		).rejects.toMatchObject({ status: 409 });
	});

	test("MeterSchedule handles leap-year Feb 29 anchors, month-end clamping, and DST spring-forward/fall-back transitions", async () => {
		const scheduler = new MeterSchedule();

		await context.database.transaction(async (tx) => {
			// Ensure session timezone cannot skew explicit schedule timezone calculations.
			await tx.execute(sql`set local timezone = 'Pacific/Kiritimati'`);

			// 1. Leap-year Feb 29 anchor clamps to Feb 28 in non-leap years and restores Feb 29 in 2028!
			const leapSchedule = {
				interval: "year" as const,
				anchorAt: "2024-02-29T09:00:00",
				timezone: "UTC",
			};
			const nonLeap = await scheduler.boundaries(
				tx,
				leapSchedule,
				new Date("2025-06-01T00:00:00.000Z"),
			);
			expect(nonLeap.previous.toISOString()).toBe("2025-02-28T09:00:00.000Z");
			expect(nonLeap.next.toISOString()).toBe("2026-02-28T09:00:00.000Z");

			const intoLeap = await scheduler.boundaries(
				tx,
				leapSchedule,
				new Date("2027-06-01T00:00:00.000Z"),
			);
			expect(intoLeap.previous.toISOString()).toBe("2027-02-28T09:00:00.000Z");
			expect(intoLeap.next.toISOString()).toBe("2028-02-29T09:00:00.000Z");

			// 2. Monthly 31st clamps in February and returns to March 31.
			const monthEnd = await scheduler.boundaries(
				tx,
				{ interval: "month", day: 31, time: "12:00", timezone: "UTC" },
				new Date("2026-03-01T00:00:00.000Z"),
			);
			expect(monthEnd.previous.toISOString()).toBe("2026-02-28T12:00:00.000Z");
			expect(monthEnd.next.toISOString()).toBe("2026-03-31T12:00:00.000Z");

			// 3. DST spring-forward nonexistent local time (America/New_York 2026-03-08 02:30) and fall-back overlap (2026-11-01 01:30).
			const springRef = new Date("2026-03-08T15:00:00.000Z");
			const spring = await scheduler.boundaries(
				tx,
				{
					interval: "day",
					time: "02:30",
					timezone: "America/New_York",
				},
				springRef,
			);
			expect(spring.previous <= springRef && spring.next > springRef).toBe(
				true,
			);

			const fallRef = new Date("2026-11-01T15:00:00.000Z");
			const fall = await scheduler.boundaries(
				tx,
				{
					interval: "day",
					time: "01:30",
					timezone: "America/New_York",
				},
				fallRef,
			);
			expect(fall.previous <= fallRef && fall.next > fallRef).toBe(true);
		});
	});
});
