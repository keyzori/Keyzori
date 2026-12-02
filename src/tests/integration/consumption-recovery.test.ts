import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { Database } from "../../core/database/Database";
import { meters } from "../../core/database/schema/meters";
import { licenses } from "../../core/database/schema/licenses";
import { usageOperations } from "../../core/database/schema/usageOperations";
import { audits } from "../../core/database/schema/audits";
import { activityEvents } from "../../core/database/schema/events";
import { LicenseService } from "../../plugins/licenses/LicenseService";
import { EventService } from "../../plugins/webhooks/EventService";
import { TestContext } from "../fixtures/TestContext";
import { TcpProxy } from "../fixtures/TcpProxy";

const context = new TestContext();
beforeAll(() => context.start());
afterAll(() => context.stop());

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
		const service = new LicenseService(
			database,
			context.auth,
			context.audit,
			events,
			context.settings,
			context.idempotency,
			context.meters,
			context.deletion,
			context.ip,
		);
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
	const service = new LicenseService(
		database,
		context.auth,
		context.audit,
		context.events,
		context.settings,
		context.idempotency,
		context.meters,
		context.deletion,
		context.ip,
	);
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
	await held.promise;
	const charge = (licenseId: string, deadlineAt: number) =>
		service.consume(
			{ licenseId, usage: { requests: "1" } },
			{ ...context.operation(), deadlineAt },
		);
	const hotCharges = Promise.all(
		Array.from({ length: 6 }, () => charge(hot, Date.now() + 6000)),
	);
	try {
		await context.fixture.waitForBlockedQuery("%licenses%for update%");
		const expired = expect(charge(hot, Date.now() + 200)).rejects.toMatchObject(
			{ code: "SERVICE_UNAVAILABLE" },
		);
		const healthy = await charge(other, Date.now() + 1000);
		expect(healthy.data.entries[0]?.after).toBe("1");
		await expired;
	} finally {
		release.resolve();
		await blocker;
		try {
			await hotCharges;
		} finally {
			await database.close();
		}
	}
	const [counter] = await context.database.orm
		.select({ value: meters.value })
		.from(meters)
		.where(eq(meters.licenseId, hot));
	expect(counter?.value).toBe("6");
});
