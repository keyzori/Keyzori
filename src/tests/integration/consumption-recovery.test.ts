import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { Database } from "../../core/database/Database";
import { meters } from "../../core/database/schema/meters";
import { licenses } from "../../core/database/schema/licenses";
import { usageOperations } from "../../core/database/schema/usageOperations";
import { audits } from "../../core/database/schema/audits";
import { activityEvents } from "../../core/database/schema/events";
import { LicenseService } from "../../plugins/licenses/LicenseService";
import { MeterService } from "../../plugins/licenses/MeterService";
import { EventService } from "../../plugins/webhooks/EventService";
import { TestContext } from "../fixtures/TestContext";
import { waitForGate } from "../fixtures/waitForGate";
import { TcpProxy } from "../fixtures/TcpProxy";

const context = new TestContext();
beforeAll(() => context.start());
afterAll(() => context.stop());

function replica(
	database: Database,
	events = context.events,
	metering = context.meters,
) {
	return new LicenseService(
		database,
		context.auth,
		context.audit,
		events,
		context.settings,
		context.idempotency,
		metering,
		context.deletion,
		context.ip,
	);
}

test("recognized transaction conflicts retry complete rolled-back work only", async () => {
	const operation = context.operation();
	let attempts = 0;
	await context.database.idempotentTransaction(async (tx) => {
		await context.audit.record(tx, {
			...operation,
			actor: operation.principal,
			targetType: "system",
			action: "test.retry",
		});
		if (++attempts === 1)
			await tx.execute(
				sql`do $$ begin raise exception 'retry fixture' using errcode = '40001'; end $$`,
			);
	});
	expect(attempts).toBe(2);
	expect(
		await context.database.orm
			.select()
			.from(audits)
			.where(eq(audits.requestId, operation.requestId)),
	).toHaveLength(1);
});

test.each([1, 2])(
	"%i concurrent charges recover a lost COMMIT acknowledgement without another charge or event",
	async (count) => {
		const issued = await Promise.all(
			Array.from({ length: count }, () =>
				context.licenses.create(
					{ meters: { upsert: [{ name: "requests", limit: "2" }] } },
					context.operation(),
				),
			),
		);
		await context.licenses.enable(
			{ ids: issued.map((key) => key.data.id) },
			context.operation(),
		);
		const proxy = new TcpProxy(new URL(context.fixture.url));
		const database = new Database(await proxy.start(), 1);
		const events = new EventService();
		const emit = events.emitChecked.bind(events);
		events.emitChecked = async (...args) => {
			const result = await emit(...args);
			if (args[1] === "usage.consumed") proxy.dropResponses = true;
			return result;
		};
		const consumed = events.consumed.bind(events);
		let grouped = 0;
		events.consumed = async (...args) => {
			await consumed(...args);
			grouped++;
			proxy.dropResponses = true;
		};
		const service = replica(database, events);
		const deadlineAt = Date.now() + 1500;
		const jobs = issued.map((key) => ({
			key,
			operation: { ...context.operation(), deadlineAt },
			input: { licenseId: key.data.id, usage: { requests: "1" } },
		}));
		try {
			await Promise.all(
				jobs.map(({ input, operation }) =>
					expect(service.consume(input, operation)).rejects.toMatchObject({
						code: "SERVICE_UNAVAILABLE",
					}),
				),
			);
			expect(grouped).toBe(count === 2 ? 1 : 0);
			proxy.dropResponses = false;
			for (const { key, input, operation } of jobs) {
				const recorded = await context.database.orm
					.select()
					.from(usageOperations)
					.where(eq(usageOperations.licenseId, key.data.id));
				expect(recorded).toHaveLength(1);
				const replay = await context.licenses.consume(input, {
					...operation,
					deadlineAt: Date.now() + 5000,
				});
				expect(replay.data).toMatchObject({
					id: recorded[0]?.id,
					replayed: true,
				});
				expect(
					(
						await context.database.orm
							.select()
							.from(meters)
							.where(eq(meters.licenseId, key.data.id))
					)[0]?.value,
				).toBe("1");
				expect(
					await context.database.orm
						.select()
						.from(usageOperations)
						.where(eq(usageOperations.licenseId, key.data.id)),
				).toHaveLength(1);
				expect(
					await context.database.orm
						.select()
						.from(audits)
						.where(
							and(
								eq(audits.targetId, key.data.id),
								eq(audits.action, "usage.consumed"),
							),
						),
				).toHaveLength(1);
				expect(
					await context.database.orm
						.select()
						.from(activityEvents)
						.where(
							and(
								eq(activityEvents.resourceId, key.data.id),
								eq(activityEvents.event, "usage.consumed"),
							),
						),
				).toHaveLength(1);
			}
		} finally {
			proxy.dropResponses = false;
			await proxy.stop();
			await database.close();
		}
	},
);

test("a blocked licence yields a one-connection pool to an unrelated charge while queued callers keep their deadlines", async () => {
	const issued = await Promise.all(
		Array.from({ length: 2 }, () =>
			context.licenses.create(
				{ meters: { upsert: [{ name: "requests" }] } },
				context.operation(),
			),
		),
	);
	const [hot, other] = issued.map((key) => key.data.id);
	if (!hot || !other) throw new Error("Expected both fixture licences");
	await context.licenses.enable({ ids: [hot, other] }, context.operation());
	const database = new Database(context.fixture.url, 1);
	const service = replica(database);
	const held = Promise.withResolvers<void>(),
		release = Promise.withResolvers<void>();
	const blocker = context.database.transaction(async (tx) => {
		await tx
			.select({ id: licenses.id })
			.from(licenses)
			.where(eq(licenses.id, hot))
			.for("update");
		held.resolve();
		await release.promise;
	});
	const charge = (licenseId: string, deadlineAt: number) =>
		service.consume(
			{ licenseId, usage: { requests: "1" } },
			{ ...context.operation(), deadlineAt },
		);
	const pending: Promise<unknown>[] = [];
	try {
		await waitForGate(held.promise, blocker);
		const charges = Array.from({ length: 6 }, () =>
			charge(hot, Date.now() + 6000),
		);
		pending.push(...charges);
		const hotCharges = Promise.all(charges);
		await waitForGate(
			context.fixture.waitForBlockedQuery("%licenses%for share%"),
			hotCharges,
		);
		const expired = (async () => {
			await expect(charge(hot, Date.now() + 200)).rejects.toMatchObject({
				code: "SERVICE_UNAVAILABLE",
			});
		})();
		pending.push(expired);
		void expired.catch(() => undefined);
		const healthy = await charge(other, Date.now() + 1000);
		expect(healthy.data.entries[0]?.after).toBe("1");
		await expired;
		release.resolve();
		await Promise.all([blocker, hotCharges]);
	} finally {
		release.resolve();
		await Promise.allSettled([blocker, ...pending]);
		await database.close();
	}
	const [counter] = await context.database.orm
		.select({ value: meters.value })
		.from(meters)
		.where(eq(meters.licenseId, hot));
	expect(counter?.value).toBe("6");
});

test("a grouped charge serialises replay, multi-meter spending and detail reads across replicas", async () => {
	const [first, second, free] = await Promise.all(
		Array.from({ length: 3 }, async () => {
			const issued = await context.licenses.create(
				{
					meters: {
						upsert: [{ name: "requests", limit: "1" }, { name: "extra" }],
					},
				},
				context.operation(),
			);
			return issued.data.id;
		}),
	);
	if (!first || !second || !free) throw new Error("Missing fixture licences");
	await context.licenses.enable(
		{ ids: [first, second, free] },
		context.operation(),
	);

	const staged = Promise.withResolvers<void>();
	const commit = Promise.withResolvers<void>();
	const events = new EventService();
	const append = events.consumed.bind(events);
	events.consumed = async (...args) => {
		await append(...args);
		staged.resolve();
		await commit.promise;
	};
	const writer = replica(context.database, events);
	const database = new Database(context.fixture.url, 4);
	const metering = new MeterService(context.audit, context.events);
	const examined: string[] = [];
	const validate = metering.validateUsage.bind(metering);
	metering.validateUsage = (...args) => {
		examined.push(...new Set(args[0].map((row) => row.licenseId)));
		return validate(...args);
	};
	const contender = replica(database, context.events, metering);
	const attempted = Promise.withResolvers<void>();
	const transaction = database.idempotentTransaction.bind(database);
	database.idempotentTransaction = async (work, ...options) => {
		try {
			return await transaction(work, ...options);
		} finally {
			attempted.resolve();
		}
	};
	const input = (licenseId: string) => ({
		licenseId,
		usage: { requests: "1" },
	});
	const original = context.operation();
	const writerCharges = [
		writer.consume(input(first), original),
		writer.consume(input(second), context.operation()),
	] as const;
	const writes = Promise.all(writerCharges);
	const pending: Promise<unknown>[] = [...writerCharges];
	try {
		await Promise.race([
			staged.promise,
			writes.then(() => {
				throw new Error("Expected a grouped writer before COMMIT");
			}),
		]);
		const conflict = contender
			.consume(
				{ licenseId: second, usage: { requests: "1", extra: "1" } },
				context.operation(),
			)
			.catch((error: unknown) => error);
		pending.push(conflict);
		// The multi-meter singleton has completed its first lock attempt.
		await attempted.promise;
		const replay = contender.consume(input(first), original);
		const independent = contender.consume(input(free), context.operation());
		const detail = contender.read(
			new URLSearchParams({ id: second }),
			context.operation(),
		);
		pending.push(replay, independent, detail);
		await context.fixture.waitForBlockedQuery(
			"%pg_advisory_xact_lock_shared(6285,%",
		);
		expect((await independent).data.entries[0]?.after).toBe("1");
		expect(examined).toEqual([free]);

		commit.resolve();
		const [accepted, spent] = await writes;
		expect((await replay).data).toEqual({ ...accepted.data, replayed: true });
		expect(await conflict).toMatchObject({ code: "CONFLICT" });
		expect((await detail).data).toMatchObject({
			id: second,
			meters: [
				{ name: "extra", value: "0" },
				{ name: "requests", value: "1" },
			],
		});
		for (const receipt of [accepted, spent]) {
			expect(
				await context.database.orm
					.select({ id: usageOperations.id })
					.from(usageOperations)
					.where(eq(usageOperations.licenseId, receipt.data.licenseId)),
			).toEqual([{ id: receipt.data.id }]);
		}
	} finally {
		commit.resolve();
		await Promise.allSettled(pending);
		await database.close();
	}
});
