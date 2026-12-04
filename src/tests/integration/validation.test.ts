import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { NoopLogger, type Logger } from "drizzle-orm/logger";
import { TestContext } from "../fixtures/TestContext";
import { waitForGate } from "../fixtures/waitForGate";
import { meters } from "../../core/database/schema/meters";
import { licenses } from "../../core/database/schema/licenses";
import { receipts } from "../../core/database/schema/receipts";
import { usageOperations } from "../../core/database/schema/usageOperations";
import { KeyGenerator } from "../../core/security/KeyGenerator";
import { SecretHasher } from "../../core/security/SecretHasher";
import { Database } from "../../core/database/Database";
import { Eligibility } from "../../plugins/validate/Eligibility";
import { ValidationReader } from "../../plugins/validate/ValidationReader";
import { LicenseView } from "../../plugins/licenses/LicenseView";
import type { $ValidationCode } from "../../types/validation";

const context = new TestContext();
beforeAll(() => context.start());
afterAll(() => context.stop());

async function active(limit: string | null = "1") {
	const issued = await context.licenses.create(
		{
			metadata: { purpose: "auth-token", nested: { visible: true } },
			meters: { upsert: [{ name: "requests", limit }] },
		},
		context.operation(),
	);
	await context.licenses.enable({ ids: [issued.data.id] }, context.operation());
	return issued;
}

test("validation reads current policy and meter balances together after locking the key", async () => {
	const issued = await active("10");
	const statements: string[] = [];
	const logger: Logger = NoopLogger.prototype;
	const observe = spyOn(logger, "logQuery").mockImplementation((query) => {
		if (/from "(licenses|settings|license_meters)"/i.test(query))
			statements.push(query);
	});
	try {
		const result = await context.validation.validate(
			{ license: issued.credential },
			context.operation(),
		);
		expect(result.data.valid).toBe(true);
		expect(result.data.license?.meters[0]?.limit).toBe("10");
		expect(statements).toHaveLength(2);
		expect(statements[0]).toContain("for share skip locked");
		expect(statements[1]).toContain('"settings"');
		expect(statements[1]).toContain('"license_meters"');
	} finally {
		observe.mockRestore();
	}
});

test.each([1, 2])(
	"validation reads committed balances during %i in-flight charges",
	async (count) => {
		const issued = await Promise.all(
			Array.from({ length: count }, () => active("10")),
		);
		const changed = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const increment = context.meters.increment.bind(context.meters);
		const pause = spyOn(context.meters, "increment").mockImplementation(
			async (tx, requested) => {
				const result = await increment(tx, requested);
				changed.resolve();
				await release.promise;
				return result;
			},
		);
		const pending = issued.map(({ data }) =>
			context.licenses.consume(
				{ licenseId: data.id, usage: { requests: "1" } },
				context.operation(),
			),
		);
		const charges = Promise.all(pending);
		const balances = () =>
			Promise.all(
				issued.map(async ({ credential }) => {
					const { data } = await context.validation.validate(
						{ license: credential },
						{
							...context.operation(),
							deadlineAt: Date.now() + 1000,
						},
					);
					expect(data.valid).toBe(true);
					return data.license?.meters[0]?.value;
				}),
			);
		try {
			await waitForGate(changed.promise, charges);
			expect(await balances()).toEqual(issued.map(() => "0"));
		} finally {
			release.resolve();
			await Promise.allSettled(pending);
			pause.mockRestore();
		}
		await charges;
		expect(await balances()).toEqual(issued.map(() => "1"));
	},
);

test("both validation statements are dispatched in order while a rotation holds the table lock", async () => {
	const issued = await active("10");
	const replacement = Bun.randomUUIDv7();
	const held = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const writer = context.database.orm.transaction(async (tx) => {
		await tx.execute(sql`lock table licenses in exclusive mode`);
		held.resolve();
		await release.promise;
		await tx
			.update(licenses)
			.set({ keyHash: new SecretHasher().hash(replacement) })
			.where(eq(licenses.id, issued.data.id));
		const [updated] = await tx
			.update(meters)
			.set({ value: "7" })
			.where(eq(meters.licenseId, issued.data.id))
			.returning({ at: sql<Date>`clock_timestamp()` });
		return updated!.at;
	});
	const sent: string[] = [];
	const logger: Logger = NoopLogger.prototype;
	const observe = spyOn(logger, "logQuery").mockImplementation((query) => {
		if (query.includes("for share skip locked")) sent.push("lock");
		else if (query.includes('from "license_meters"')) sent.push("snapshot");
	});
	const reader = new ValidationReader(
		context.database,
		context.auth,
		new Eligibility(context.settings, context.ip),
		new LicenseView(context.meters),
	);
	const root = context.operation().principal;
	const reads: ReturnType<ValidationReader["read"]>[] = [];
	try {
		await waitForGate(held.promise, writer);
		for (const license of [issued.credential, replacement])
			reads.push(
				reader.read({ license }, root, "127.0.0.1", Date.now() + 4000),
			);
		await waitForGate(
			context.fixture.waitForBlockedQuery(
				'%from "licenses"%for share skip locked%',
			),
			Promise.all(reads),
		);
		expect(sent).toEqual(["lock", "snapshot"]);
	} finally {
		release.resolve();
		await Promise.allSettled([writer, ...reads]);
		observe.mockRestore();
	}
	const at = await writer;
	const [old, rotated] = await Promise.all(reads);
	expect(old!.data).toMatchObject({ code: "LICENSE_INVALID", license: null });
	expect(rotated!.data.license?.id).toBe(issued.data.id);
	expect(rotated!.data.license?.meters[0]?.value).toBe("7");
	expect(Date.parse(rotated!.data.evaluatedAt)).toBeGreaterThanOrEqual(
		at.getTime(),
	);
});

test("a queued validation sees the meter and database instant after its licence lock", async () => {
	const issued = await active("10");
	const held = Promise.withResolvers<void>();
	const change = Promise.withResolvers<void>();
	const changed = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const writer = context.database.orm.transaction(async (tx) => {
		await tx
			.select({ id: licenses.id })
			.from(licenses)
			.where(eq(licenses.id, issued.data.id))
			.for("update");
		held.resolve();
		await change.promise;
		const [updated] = await tx
			.update(meters)
			.set({ value: "7" })
			.where(eq(meters.licenseId, issued.data.id))
			.returning({ id: meters.id });
		if (!updated) throw new Error("Missing meter fixture");
		changed.resolve();
		await release.promise;
		const [clock] = await tx.execute<{ now: Date }>(
			sql`select clock_timestamp() as now`,
		);
		if (!clock) throw new Error("Missing database clock");
		return clock.now;
	});
	// Pause the snapshot after SKIP LOCKED has passed the writer. The update
	// stays uncommitted until validation has parked on its own licence lock.
	const pending: Promise<unknown>[] = [writer];
	try {
		await waitForGate(held.promise, writer);
		const { validation } = await context.database.orm.transaction(
			async (tx) => {
				await tx.execute(sql`lock table settings in access exclusive mode`);
				const validation = context.validation.validate(
					{ license: issued.credential },
					context.operation(),
				);
				pending.push(validation);
				await waitForGate(
					context.fixture.waitForBlockedQuery(
						"%submitted.slot%statement_timestamp()%",
					),
					validation,
				);
				change.resolve();
				await waitForGate(changed.promise, writer);
				return { validation };
			},
		);
		await waitForGate(
			context.fixture.waitForBlockedQuery('%from "licenses"%for share%'),
			validation,
		);
		release.resolve();
		const [writtenAt, result] = await Promise.all([writer, validation]);
		expect(result.data.license?.meters[0]?.value).toBe("7");
		expect(Date.parse(result.data.evaluatedAt)).toBeGreaterThanOrEqual(
			writtenAt.getTime(),
		);
	} finally {
		change.resolve();
		release.resolve();
		await Promise.allSettled(pending);
	}
});

test("concurrent validation batches preserve each key, policy input and meter view", async () => {
	const limited = await active("3");
	const keys = [limited, await active("17")];
	await context.licenses.update(
		{ ids: [limited.data.id], changes: { deviceLimit: 1, ipLimit: 1 } },
		context.operation(),
	);
	await context.licenses.register(
		{ licenseId: limited.data.id, hardwareId: "known" },
		context.operation(),
		"device",
	);
	await context.licenses.register(
		{ licenseId: limited.data.id, ip: "127.0.0.1" },
		context.operation(),
		"ip",
	);
	const arrived = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const ping = context.redis.ping.bind(context.redis);
	let ready = 0;
	const gate = spyOn(context.redis, "ping").mockImplementation(
		async (deadline) => {
			const available = await ping(deadline);
			if (++ready === 16) arrived.resolve();
			await release.promise;
			return available;
		},
	);
	const logger: Logger = NoopLogger.prototype;
	let locks = 0;
	const observe = spyOn(logger, "logQuery").mockImplementation((query) => {
		if (query.includes('from "licenses"') && query.includes("for share"))
			locks++;
	});
	const work = Array.from({ length: 16 }, (_, i) => {
		const key = keys[i % 2]!;
		return context.validation.validate(
			{
				license: key.credential,
				hardwareId: i === 2 ? "unknown" : "known",
				expectedGroupId: i === 5 ? Bun.randomUUIDv7() : null,
			},
			{
				...context.operation(),
				clientIp: i === 4 ? "127.0.0.2" : "127.0.0.1",
			},
		);
	});
	const batch = Promise.all(work);
	try {
		await waitForGate(arrived.promise, batch);
		release.resolve();
		const results = await batch;
		const denials = new Map<number, $ValidationCode>([
			[2, "DEVICE_NOT_REGISTERED"],
			[4, "IP_NOT_REGISTERED"],
			[5, "GROUP_NOT_ALLOWED"],
		]);
		for (const [i, result] of results.entries()) {
			expect(result.data.code).toBe(denials.get(i) ?? "VALID");
			expect(result.data.license?.id).toBe(keys[i % 2]!.data.id);
			expect(result.data.license?.meters[0]?.limit).toBe(i % 2 ? "17" : "3");
		}
		expect(locks).toBeLessThan(8);
	} finally {
		release.resolve();
		await Promise.allSettled(work);
		observe.mockRestore();
		gate.mockRestore();
	}
});

test("a locked credential shares one waiter and leaves other validations and deadlines independent", async () => {
	const busy = await active();
	const other = await active();
	const held = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const writer = context.database.orm.transaction(async (tx) => {
		await tx
			.select({ id: licenses.id })
			.from(licenses)
			.where(eq(licenses.id, busy.data.id))
			.for("update");
		held.resolve();
		await release.promise;
	});
	const lookup = (key: string, deadlineAt: number) =>
		context.validation.validate(
			{ license: key },
			{ ...context.operation(), deadlineAt },
		);
	const pending: ReturnType<typeof lookup>[] = [];
	let short: Promise<unknown> | undefined;
	try {
		await waitForGate(held.promise, writer);
		const deadline = Date.now() + 3500;
		const first = lookup(busy.credential, deadline);
		pending.push(first);
		await waitForGate(
			context.fixture.waitForBlockedQuery('%from "licenses"%for share%'),
			first,
		);
		pending.push(
			...Array.from({ length: 12 }, () => lookup(busy.credential, deadline)),
		);
		const shared = Promise.all(pending);
		void shared.catch(() => undefined);
		short = (async () => {
			await expect(
				lookup(busy.credential, Date.now() + 200),
			).rejects.toMatchObject({
				code: "SERVICE_UNAVAILABLE",
			});
		})();
		void short.catch(() => undefined);
		expect((await lookup(other.credential, deadline)).data.valid).toBe(true);
		await short;
		const [locks] = await context.database
			.client`select count(*)::int as waiters from pg_stat_activity
			where datname = current_database() and wait_event_type = 'Lock'
			and query like '%from "licenses"%for share%'`;
		expect(locks?.waiters).toBe(1);
	} finally {
		release.resolve();
		await Promise.allSettled([writer, short, ...pending]);
	}
	await writer;
	expect(
		(await Promise.all(pending)).every((result) => result.data.valid),
	).toBe(true);
});

test("distinct locked credentials leave pool capacity for unrelated validation", async () => {
	const [shortKey, ...busy] = await Promise.all(
		Array.from({ length: 6 }, () => active()),
	);
	if (!shortKey) throw new Error("Missing deadline fixture");
	const other = await active();
	const database = new Database(context.fixture.url, 3);
	const reader = new ValidationReader(
		database,
		context.auth,
		new Eligibility(context.settings, context.ip),
		new LicenseView(context.meters),
	);
	const root = context.operation().principal;
	const held = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const writer = context.database.orm.transaction(async (tx) => {
		await tx
			.select({ id: licenses.id })
			.from(licenses)
			.where(
				inArray(
					licenses.id,
					[shortKey, ...busy].map(({ data }) => data.id),
				),
			)
			.for("update");
		held.resolve();
		await release.promise;
	});
	const read = (license: string, until: number) =>
		reader.read({ license }, root, "127.0.0.1", until);
	const pending: ReturnType<typeof read>[] = [];
	let short: Promise<unknown> | undefined;
	try {
		await waitForGate(held.promise, writer);
		const first = read(busy[0]!.credential, Date.now() + 4500);
		pending.push(first);
		await waitForGate(
			context.fixture.waitForBlockedQuery('%from "licenses"%for share%'),
			first,
		);
		short = (async () => {
			await expect(
				read(shortKey.credential, Date.now() + 200),
			).rejects.toMatchObject({
				code: "SERVICE_UNAVAILABLE",
			});
		})();
		void short.catch(() => undefined);
		pending.push(
			...busy
				.slice(1)
				.map(({ credential }) => read(credential, Date.now() + 4500)),
		);
		void Promise.allSettled(pending);
		expect((await read(other.credential, Date.now() + 800)).data.valid).toBe(
			true,
		);
		await short;
		const [locks] = await context.database
			.client`select count(*)::int as waiters from pg_stat_activity
			where datname = current_database() and wait_event_type = 'Lock'
			and query like '%from "licenses"%for share%'`;
		expect(locks?.waiters).toBeLessThan(database.poolSize);
	} finally {
		release.resolve();
		await Promise.allSettled([writer, short, ...pending]);
		await database.close();
	}
	await writer;
	expect(
		(await Promise.allSettled(pending)).every(
			(row) => row.status === "fulfilled" && row.value.data.valid,
		),
	).toBe(true);
});

test("validation returns full data without consuming; exhausted counters do not invalidate", async () => {
	const issued = await active();
	await context.licenses.consume(
		{ licenseId: issued.data.id, usage: { requests: "1" } },
		context.operation(),
	);
	const result = await context.validation.validate(
		{ license: issued.credential },
		context.operation(),
	);
	expect(result.data).toMatchObject({
		valid: true,
		code: "VALID",
		license: {
			id: issued.data.id,
			group: null,
			user: null,
			metadata: { purpose: "auth-token", nested: { visible: true } },
			meters: [{ value: "1", limit: "1" }],
		},
	});
	expect(JSON.stringify(result)).not.toContain(issued.credential);
	expect(JSON.stringify(result)).not.toContain("keyHash");
	await expect(
		context.licenses.consume(
			{ licenseId: issued.data.id, usage: { requests: "1" } },
			context.operation(),
		),
	).rejects.toMatchObject({ code: "CONFLICT" });
	expect(
		(
			await context.validation.validate(
				{ license: issued.credential },
				context.operation(),
			)
		).data.valid,
	).toBe(true);
});

test("expected groups match nullable associations exactly", async () => {
	const issued = await active();
	expect(
		(
			await context.validation.validate(
				{ license: issued.credential, expectedGroupId: null },
				context.operation(),
			)
		).data.valid,
	).toBe(true);
	expect(
		(
			await context.validation.validate(
				{ license: issued.credential, expectedGroupId: Bun.randomUUIDv7() },
				context.operation(),
			)
		).data.code,
	).toBe("GROUP_NOT_ALLOWED");
});

test("disabled reason and expired/unknown decisions retain a consistent data contract", async () => {
	const issued = await active();
	await context.licenses.disable(
		{ ids: [issued.data.id], reason: "Owner requested suspension" },
		context.operation(),
	);
	expect(
		(
			await context.validation.validate(
				{ license: issued.credential },
				context.operation(),
			)
		).data,
	).toMatchObject({
		valid: false,
		code: "LICENSE_DISABLED",
		reason: "Owner requested suspension",
		license: { id: issued.data.id },
	});
	await context.licenses.enable({ ids: [issued.data.id] }, context.operation());
	await context.licenses.update(
		{
			ids: [issued.data.id],
			changes: { expiresAt: "2020-01-01T00:00:00.000Z" },
		},
		context.operation(),
	);
	expect(
		(
			await context.validation.validate(
				{ license: issued.credential },
				context.operation(),
			)
		).data.code,
	).toBe("LICENSE_EXPIRED");
	expect(
		(
			await context.validation.validate(
				{ license: "not-an-issued-key" },
				context.operation(),
			)
		).data,
	).toMatchObject({ valid: false, code: "LICENSE_INVALID", license: null });
});

test("competing final-unit consumption commits one balance and ledger operation", async () => {
	const issued = await active();
	const results = await Promise.allSettled(
		Array.from({ length: 10 }, () =>
			context.licenses.consume(
				{ licenseId: issued.data.id, usage: { requests: "1" } },
				context.operation(),
			),
		),
	);
	expect(
		results.filter((result) => result.status === "fulfilled"),
	).toHaveLength(1);
	expect(
		(
			await context.database.orm
				.select()
				.from(meters)
				.where(eq(meters.licenseId, issued.data.id))
		)[0]?.value,
	).toBe("1");
	expect(
		await context.database.orm
			.select()
			.from(usageOperations)
			.where(eq(usageOperations.licenseId, issued.data.id)),
	).toHaveLength(1);
});

test("concurrent duplicate consumption returns one original and durable replay receipts", async () => {
	const issued = await active("10");
	const operation = context.operation();
	const input = { licenseId: issued.data.id, usage: { requests: "2" } };
	const results = await Promise.all(
		Array.from({ length: 8 }, () => context.licenses.consume(input, operation)),
	);
	expect(new Set(results.map((result) => result.data.id)).size).toBe(1);
	expect(results.filter((result) => !result.data.replayed)).toHaveLength(1);
	expect(
		(
			await context.database.orm
				.select()
				.from(meters)
				.where(eq(meters.licenseId, issued.data.id))
		)[0]?.value,
	).toBe("2");
	await expect(
		context.licenses.consume({ ...input, usage: { requests: "3" } }, operation),
	).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
});

test("one denied counter rolls back every balance, audit, ledger and receipt", async () => {
	const issued = await context.licenses.create(
		{
			meters: {
				upsert: [
					{ name: "a", limit: "5" },
					{ name: "b", limit: "0" },
				],
			},
		},
		context.operation(),
	);
	await context.licenses.enable({ ids: [issued.data.id] }, context.operation());
	await expect(
		context.licenses.consume(
			{ licenseId: issued.data.id, usage: { a: "1", b: "1" } },
			context.operation(),
		),
	).rejects.toMatchObject({ code: "CONFLICT" });
	expect(
		(
			await context.database.orm
				.select()
				.from(meters)
				.where(eq(meters.licenseId, issued.data.id))
		).every((row) => row.value === "0"),
	).toBe(true);
	expect(
		await context.database.orm
			.select()
			.from(usageOperations)
			.where(eq(usageOperations.licenseId, issued.data.id)),
	).toHaveLength(0);
});

test("exact decimal accumulation reaches its cap; unlimited counters still track usage", async () => {
	const issued = await context.licenses.create(
		{
			meters: {
				upsert: [
					{
						name: "decimal",
						limit: "0.3",
						numericMode: "decimal",
						precision: 1,
					},
					{ name: "unlimited", limit: null },
				],
			},
		},
		context.operation(),
	);
	await context.licenses.enable({ ids: [issued.data.id] }, context.operation());
	for (let i = 0; i < 3; i++)
		await context.licenses.consume(
			{ licenseId: issued.data.id, usage: { decimal: "0.1", unlimited: "1" } },
			context.operation(),
		);
	const rows = await context.database.orm
		.select()
		.from(meters)
		.where(eq(meters.licenseId, issued.data.id));
	expect(rows.find((row) => row.name === "decimal")?.value).toBe("0.3");
	expect(rows.find((row) => row.name === "unlimited")?.value).toBe("3");
	await expect(
		context.licenses.consume(
			{ licenseId: issued.data.id, usage: { decimal: "0.01" } },
			context.operation(),
		),
	).rejects.toMatchObject({ code: "INVALID_REQUEST" });
	await context.licenses.consume(
		{ licenseId: issued.data.id, usage: { unlimited: "2" } },
		context.operation(),
	);
});

test("secret issuance retries do not repeat creation or store plaintext", async () => {
	const operation = context.operation();
	const issued = await context.licenses.create({}, operation);
	await expect(context.licenses.create({}, operation)).rejects.toMatchObject({
		code: "SECRET_ALREADY_ISSUED",
	});
	const stored = await context.database.orm
		.select()
		.from(receipts)
		.where(eq(receipts.key, operation.idempotencyKey ?? ""));
	expect(JSON.stringify(stored)).not.toContain(issued.credential);
	expect(stored[0]?.secretIssued).toEqual([issued.data.id]);
});

test("create and rotate regenerate only credential collisions without replacing another key", async () => {
	const first = await active();
	const second = await active();
	const generator = new KeyGenerator();
	if (!("keyFormat" in first.data))
		throw new Error("Expected master licence view");
	const createdCredential = generator.license(first.data.keyFormat);
	const replacement = generator.license(first.data.keyFormat);
	const spy = spyOn(KeyGenerator.prototype, "license")
		.mockReturnValueOnce(first.credential)
		.mockReturnValueOnce(createdCredential)
		.mockReturnValueOnce(first.credential)
		.mockReturnValueOnce(second.credential)
		.mockReturnValueOnce(replacement);
	try {
		const created = await context.licenses.create({}, context.operation());
		expect(created.credential).toBe(createdCredential);
		expect(created.data.id).not.toBe(first.data.id);
		const result = await context.licenses.rotate(
			{ ids: [second.data.id] },
			context.operation(),
		);
		expect(result.data[0]?.credential).toBe(replacement);
		expect(
			(
				await context.validation.validate(
					{ license: first.credential },
					context.operation(),
				)
			).data.valid,
		).toBe(true);
		expect(
			(
				await context.validation.validate(
					{ license: second.credential },
					context.operation(),
				)
			).data.code,
		).toBe("LICENSE_INVALID");
	} finally {
		spy.mockRestore();
	}
	expect(
		await context.database.orm
			.select()
			.from(licenses)
			.where(eq(licenses.id, first.data.id)),
	).toHaveLength(1);
});

test("bulk updates reject more than 256 requested licence-meter pairs before writing", async () => {
	const issued = await Promise.all(
		Array.from({ length: 3 }, () =>
			context.licenses.create({}, context.operation()),
		),
	);
	const ids = issued.map(({ data }) => data.id);
	const upsert = Array.from({ length: 86 }, (_, index) => ({
		name: `new-${index}`,
	}));
	await expect(
		context.licenses.update(
			{ ids, changes: { meters: { upsert } } },
			context.operation(),
		),
	).rejects.toMatchObject({ code: "INVALID_REQUEST" });
	for (const id of ids) {
		const rows = await context.database.orm
			.select()
			.from(meters)
			.where(eq(meters.licenseId, id));
		expect(rows).toEqual([]);
	}
});

async function scopedValidator(
	name: string,
	scopes: ("licenses:validate" | "licenses:read" | "licenses:*")[],
	options: {
		allGroups?: boolean;
		groupIds?: string[];
		expiresAt?: string;
	} = {},
) {
	const issued = await context.apiKeys.create({ name }, context.operation());
	await context.apiKeys.update(
		{
			ids: [issued.data.id],
			changes: {
				scopes,
				allGroups: options.allGroups ?? false,
				...(options.groupIds ? { groupIds: options.groupIds } : {}),
				...(options.expiresAt ? { expiresAt: options.expiresAt } : {}),
			},
		},
		context.operation(),
	);
	await context.apiKeys.enable({ ids: [issued.data.id] }, context.operation());
	const principal = await context.auth.authenticate(
		`Bearer ${issued.credential}`,
	);
	return {
		id: issued.data.id,
		credential: issued.credential,
		operation: (deadlineAt?: number) => ({
			...context.operation(),
			principal,
			...(deadlineAt === undefined ? {} : { deadlineAt }),
		}),
	};
}

test("concurrent validation batches partition by credential evidence and isolate group grants", async () => {
	const groupA = await context.groups.create(
		{ name: "Batch Group A" },
		context.operation(),
	);
	const groupB = await context.groups.create(
		{ name: "Batch Group B" },
		context.operation(),
	);
	await context.groups.enable(
		{ ids: [groupA.data.id, groupB.data.id] },
		context.operation(),
	);
	const licA = await context.licenses.create(
		{ groupId: groupA.data.id },
		context.operation(),
	);
	const licUngrouped = await active();
	await context.licenses.enable({ ids: [licA.data.id] }, context.operation());

	const keyA = await scopedValidator("batch-key-a", ["licenses:validate"], {
		groupIds: [groupA.data.id],
	});
	const keyB = await scopedValidator("batch-key-b", ["licenses:validate"], {
		groupIds: [groupB.data.id],
	});
	const keyAll = await scopedValidator("batch-key-all", ["licenses:validate"], {
		allGroups: true,
	});

	const arrived = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const ping = context.redis.ping.bind(context.redis);
	let ready = 0;
	const gate = spyOn(context.redis, "ping").mockImplementation(
		async (deadline) => {
			const available = await ping(deadline);
			if (++ready === 6) arrived.resolve();
			await release.promise;
			return available;
		},
	);
	const pending = Promise.all([
		context.validation.validate({ license: licA.credential }, keyA.operation()),
		context.validation.validate({ license: licA.credential }, keyB.operation()),
		context.validation.validate(
			{ license: licUngrouped.credential },
			keyA.operation(),
		),
		context.validation.validate(
			{ license: licUngrouped.credential },
			keyAll.operation(),
		),
		context.validation.validate(
			{ license: licA.credential },
			keyAll.operation(),
		),
		context.validation.validate({ license: "unknown-key" }, keyA.operation()),
	]);
	try {
		await waitForGate(arrived.promise, pending);
		release.resolve();
		const [aOnA, bOnA, aOnUngrouped, allOnUngrouped, allOnA, unknown] =
			await pending;
		expect(aOnA.data).toMatchObject({
			valid: true,
			code: "VALID",
			license: { id: licA.data.id },
		});
		expect(bOnA.data).toMatchObject({
			valid: false,
			code: "LICENSE_INVALID",
			license: null,
		});
		expect(aOnUngrouped.data).toMatchObject({
			valid: false,
			code: "LICENSE_INVALID",
			license: null,
		});
		expect(allOnUngrouped.data).toMatchObject({
			valid: true,
			code: "VALID",
			license: { id: licUngrouped.data.id },
		});
		expect(allOnA.data).toMatchObject({
			valid: true,
			code: "VALID",
			license: { id: licA.data.id },
		});
		expect(unknown.data).toMatchObject({
			valid: false,
			code: "LICENSE_INVALID",
			license: null,
		});
	} finally {
		release.resolve();
		gate.mockRestore();
	}
});

test("contended validation observes mid-wait group/scope revocation and group moves independently per caller", async () => {
	const groupA = await context.groups.create(
		{ name: "Revoke Group A" },
		context.operation(),
	);
	const groupB = await context.groups.create(
		{ name: "Revoke Group B" },
		context.operation(),
	);
	await context.groups.enable(
		{ ids: [groupA.data.id, groupB.data.id] },
		context.operation(),
	);
	const licA = await context.licenses.create(
		{ groupId: groupA.data.id },
		context.operation(),
	);
	await context.licenses.enable({ ids: [licA.data.id] }, context.operation());

	const holder = await scopedValidator(
		"contended-holder",
		["licenses:validate"],
		{
			groupIds: [groupA.data.id],
		},
	);
	const groupRevoked = await scopedValidator(
		"contended-group-revoked",
		["licenses:validate"],
		{ groupIds: [groupA.data.id] },
	);
	const scopeRevoked = await scopedValidator(
		"contended-scope-revoked",
		["licenses:validate"],
		{ groupIds: [groupA.data.id] },
	);
	const outsider = await scopedValidator(
		"contended-outsider",
		["licenses:validate"],
		{ groupIds: [groupB.data.id] },
	);

	// An outsider does not block on a licence outside its groups.
	const held = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const writer = context.database.orm.transaction(async (tx) => {
		await tx
			.select({ id: licenses.id })
			.from(licenses)
			.where(eq(licenses.id, licA.data.id))
			.for("update");
		held.resolve();
		await release.promise;
	});
	let holderCall: Promise<unknown> | undefined;
	let groupRevokedCall: Promise<unknown> | undefined;
	let scopeRevokedCall: Promise<unknown> | undefined;
	try {
		await waitForGate(held.promise, writer);
		expect(
			(
				await context.validation.validate(
					{ license: licA.credential },
					outsider.operation(Date.now() + 1000),
				)
			).data,
		).toMatchObject({ valid: false, code: "LICENSE_INVALID", license: null });

		// Holder blocks on the licence row lock; the other two queue behind it on waitForKey.
		holderCall = context.validation.validate(
			{ license: licA.credential },
			holder.operation(Date.now() + 5000),
		);
		await waitForGate(
			context.fixture.waitForBlockedQuery('%from "licenses"%for share%'),
			holderCall,
		);
		void holderCall.catch(() => undefined);
		groupRevokedCall = context.validation.validate(
			{ license: licA.credential },
			groupRevoked.operation(Date.now() + 5000),
		);
		scopeRevokedCall = context.validation.validate(
			{ license: licA.credential },
			scopeRevoked.operation(Date.now() + 5000),
		);
		// Attach rejection handlers immediately so concurrent rejections before await cannot trigger unhandledRejection.
		void groupRevokedCall.catch(() => undefined);
		void scopeRevokedCall.catch(() => undefined);

		// Revoke group and scope on the queued principals before the licence lock releases.
		await context.apiKeys.update(
			{ ids: [groupRevoked.id], changes: { groupIds: [groupB.data.id] } },
			context.operation(),
		);
		await context.apiKeys.update(
			{ ids: [scopeRevoked.id], changes: { scopes: ["licenses:read"] } },
			context.operation(),
		);
		release.resolve();
		await writer;

		expect(await holderCall).toMatchObject({
			data: { valid: true, code: "VALID", license: { id: licA.data.id } },
		});
		expect(await groupRevokedCall).toMatchObject({
			data: { valid: false, code: "LICENSE_INVALID", license: null },
		});
		await expect(scopeRevokedCall).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	} finally {
		release.resolve();
		await Promise.allSettled([
			writer,
			holderCall,
			groupRevokedCall,
			scopeRevokedCall,
		]);
	}

	// Moving a licence out of a caller's group while waiting on the lock is also enforced by the snapshot join.
	const movedHeld = Promise.withResolvers<void>();
	const movedRelease = Promise.withResolvers<void>();
	const mover = context.database.orm.transaction(async (tx) => {
		await tx
			.select({ id: licenses.id })
			.from(licenses)
			.where(eq(licenses.id, licA.data.id))
			.for("update");
		movedHeld.resolve();
		await movedRelease.promise;
		await tx
			.update(licenses)
			.set({ groupId: groupB.data.id })
			.where(eq(licenses.id, licA.data.id));
	});
	let movedRead: Promise<unknown> | undefined;
	try {
		await waitForGate(movedHeld.promise, mover);
		movedRead = context.validation.validate(
			{ license: licA.credential },
			holder.operation(Date.now() + 5000),
		);
		await waitForGate(
			context.fixture.waitForBlockedQuery('%from "licenses"%for share%'),
			movedRead,
		);
		movedRelease.resolve();
		await mover;
		expect(await movedRead).toMatchObject({
			data: { valid: false, code: "LICENSE_INVALID", license: null },
		});
	} finally {
		movedRelease.resolve();
		await Promise.allSettled([mover, movedRead]);
	}
});

test("validation rechecks API-key expiry using database time after waiting on a lock", async () => {
	const lic = await active();
	const [clock] = await context.database.client<{ now: Date }[]>`
		select clock_timestamp() as now`;
	if (!clock) throw new Error("Missing database clock");
	const expiresAt = new Date(clock.now.getTime() + 450);
	const expiring = await scopedValidator(
		"expiring-after-wait",
		["licenses:validate"],
		{ allGroups: true, expiresAt: expiresAt.toISOString() },
	);

	const held = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const writer = context.database.orm.transaction(async (tx) => {
		await tx
			.select({ id: licenses.id })
			.from(licenses)
			.where(eq(licenses.id, lic.data.id))
			.for("update");
		held.resolve();
		await release.promise;
	});
	let pending: Promise<unknown> | undefined;
	try {
		await waitForGate(held.promise, writer);
		pending = context.validation.validate(
			{ license: lic.credential },
			expiring.operation(Date.now() + 5000),
		);
		await waitForGate(
			context.fixture.waitForBlockedQuery('%from "licenses"%for share%'),
			pending,
		);
		while (true) {
			const [dbClock] = await context.database.client<{ now: Date }[]>`
				select clock_timestamp() as now`;
			if (dbClock && dbClock.now >= expiresAt) break;
			await Bun.sleep(25);
		}
		release.resolve();
		await writer;
		await expect(pending).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	} finally {
		release.resolve();
		await Promise.allSettled([writer, pending]);
	}
});
