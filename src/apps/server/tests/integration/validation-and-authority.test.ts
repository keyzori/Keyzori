import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { ClientIpResolver } from "../../core/http/ClientIpResolver";
import { audits } from "../../core/database/schema/audits";
import { activityEvents } from "../../core/database/schema/events";
import { licenses } from "../../core/database/schema/licenses";
import { Replay } from "../../core/security/Replay";
import { TestContext } from "../fixtures/TestContext";
import { waitForGate } from "../fixtures/waitForGate";

describe("Contended validation snapshots, registration & IP rules, failure-audit leases, and delegated cascades", () => {
	const context = new TestContext();

	beforeAll(async () => {
		await context.start();
	});

	afterAll(async () => {
		await context.stop();
	});

	test("coalesces contended validation waiters into one DB lock waiter and re-evaluates post-lock licence and API-key state", async () => {
		const groupA = (
			await context.groups.create({ name: "Val Group A" }, context.operation())
		).data.id;
		const groupB = (
			await context.groups.create({ name: "Val Group B" }, context.operation())
		).data.id;
		await context.groups.enable({ ids: [groupA, groupB] }, context.operation());

		const validatorKey = await context.apiKeys.create(
			{ name: "Validator" },
			context.operation(),
		);
		await context.apiKeys.update(
			{
				ids: [validatorKey.data.id],
				changes: {
					scopes: ["licenses:validate"],
					allGroups: false,
					groupIds: [groupA],
				},
			},
			context.operation(),
		);
		await context.apiKeys.enable(
			{ ids: [validatorKey.data.id] },
			context.operation(),
		);
		const principal = await context.auth.authenticate(
			`Bearer ${validatorKey.credential}`,
		);

		const issued = await context.licenses.create(
			{ groupId: groupA },
			context.operation(),
		);
		const licId = issued.data.id;
		await context.licenses.enable({ ids: [licId] }, context.operation());

		// 1. Hold exclusive FOR UPDATE lock on the licence while 8 concurrent validations arrive.
		const locked = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const writer = context.database.transaction(async (tx) => {
			await tx.execute(
				sql`select id from licenses where id = ${licId} for update`,
			);
			locked.resolve();
			await release.promise;
			await tx.execute(
				sql`update licenses set enabled = false, disabled_reason = 'revoked-under-lock' where id = ${licId}`,
			);
		}, "none");

		await waitForGate(locked.promise, writer);
		const waiters = Array.from({ length: 8 }, () =>
			context.validation.validate(
				{ license: issued.credential },
				{
					principal,
					clientIp: "127.0.0.1",
					requestId: Bun.randomUUIDv7(),
				},
			),
		);

		await context.fixture.waitForBlockedQuery("%for share%");
		const [lockCount] = await context.database.client<{ count: number }[]>`
			select count(*)::int as count from pg_stat_activity
			where datname = current_database() and wait_event_type = 'Lock'
		`;
		expect(lockCount?.count).toBe(1);

		release.resolve();
		await writer;
		const outcomes = await Promise.all(waiters);
		for (const outcome of outcomes) {
			expect(outcome.data.valid).toBe(false);
			expect(outcome.data.code).toBe("LICENSE_DISABLED");
			expect(outcome.data.reason).toBe("revoked-under-lock");
		}

		// 2. Holding FOR UPDATE on api_keys while revoking licenses:validate fences concurrent authorize().
		const keyLocked = Promise.withResolvers<void>();
		const keyRelease = Promise.withResolvers<void>();
		const keyWriter = context.database.transaction(async (tx) => {
			await tx.execute(
				sql`select id from api_keys where id = ${validatorKey.data.id} for update`,
			);
			keyLocked.resolve();
			await keyRelease.promise;
			await tx.execute(
				sql`update api_keys set scopes = '{}'::text[], grant_generation = grant_generation + 1 where id = ${validatorKey.data.id}`,
			);
		}, "none");

		await waitForGate(keyLocked.promise, keyWriter);
		const pendingValidation = expect(
			context.validation.validate(
				{ license: issued.credential },
				{
					principal,
					clientIp: "127.0.0.1",
					requestId: Bun.randomUUIDv7(),
				},
			),
		).rejects.toMatchObject({ status: 403 });
		await context.fixture.waitForBlockedQuery("%api_keys%");
		keyRelease.resolve();
		await keyWriter;
		await pendingValidation;
	});

	test("enforces concurrent device/IP limits, IPv4-mapped IPv6 equivalence, and right-to-left X-Forwarded-For resolution", async () => {
		const licId = (
			await context.licenses.create(
				{ deviceLimit: 2, ipLimit: 1 },
				context.operation(),
			)
		).data.id;

		// 6 concurrent unique device registrations -> exactly 2 succeed, 4 fail with 409 CONFLICT.
		const deviceResults = await Promise.allSettled(
			Array.from({ length: 6 }, (_, i) =>
				context.licenses.register(
					{ licenseId: licId, hardwareId: `device-${i}` },
					context.operation(),
					"device",
				),
			),
		);
		expect(deviceResults.filter((r) => r.status === "fulfilled")).toHaveLength(
			2,
		);
		expect(deviceResults.filter((r) => r.status === "rejected")).toHaveLength(
			4,
		);

		// IPv4 and IPv4-mapped IPv6 share a single normalized registration slot!
		await context.licenses.register(
			{ licenseId: licId, ip: "198.51.100.7" },
			context.operation(),
			"ip",
		);
		await expect(
			context.licenses.register(
				{ licenseId: licId, ip: "::ffff:198.51.100.7" },
				context.operation(),
				"ip",
			),
		).resolves.toMatchObject({ data: { ids: [licId] } });
		await expect(
			context.licenses.register(
				{ licenseId: licId, ip: "198.51.100.8" },
				context.operation(),
				"ip",
			),
		).rejects.toMatchObject({ status: 409 });

		// ClientIpResolver right-to-left trusted-proxy walking & mapped IPv6 CIDR rules.
		const resolver = new ClientIpResolver(
			context.database,
			["10.0.0.0/8", "172.16.0.0/12"],
			["x-forwarded-for"],
		);
		// Spoofed leftmost 198.51.100.99 must be ignored; walk stops at first untrusted hop 203.0.113.5!
		const resolved = await resolver.resolve(
			"10.0.0.2",
			new Headers({
				"x-forwarded-for": "198.51.100.99, 203.0.113.5, 172.16.0.4",
			}),
		);
		expect(resolved).toBe("203.0.113.5");

		// Untrusted direct socket peer ignores X-Forwarded-For completely.
		const untrustedPeer = await resolver.resolve(
			"198.51.100.44",
			new Headers({ "x-forwarded-for": "203.0.113.1" }),
		);
		expect(untrustedPeer).toBe("198.51.100.44");

		// ::ffff:198.51.100.7 matches 198.51.100.0/24 and NEVER matches IPv6 ::/0.
		await context.database.transaction(async (tx) => {
			expect(
				await resolver.matches(tx, "::ffff:198.51.100.7", ["198.51.100.0/24"]),
			).toBe(true);
			expect(await resolver.matches(tx, "::ffff:198.51.100.7", ["::/0"])).toBe(
				false,
			);
		});
	});

	test("FailureAuditService deduplicates threshold bursts without recording submitted secrets and releases failed DB claims", async () => {
		await context.settings.update(
			{
				failureThreshold: 3,
				failureWindowSeconds: 60,
				failureCooldownSeconds: 60,
			},
			context.operation().principal,
			context.operation(),
		);

		const unknownSecret = `KZ-UNKNOWN-${Bun.randomUUIDv7()}`;
		const privateHwid = `hw-private-${Bun.randomUUIDv7()}`;
		const clientIp = "203.0.113.88";

		// Simulate a transient DB failure on the 3rd hit (threshold) -> claim must be released so the 4th hit records!
		const recordOnceSpy = spyOn(
			context.audit,
			"recordOnce",
		).mockRejectedValueOnce(new Error("transient DB write failure"));
		try {
			for (let i = 0; i < 2; i++) {
				await context.validation.validate(
					{ license: unknownSecret, hardwareId: privateHwid },
					{ ...context.operation(), clientIp },
				);
			}
			await expect(
				context.validation.validate(
					{ license: unknownSecret, hardwareId: privateHwid },
					{ ...context.operation(), clientIp },
				),
			).rejects.toMatchObject({ status: 503 });
		} finally {
			recordOnceSpy.mockRestore();
		}

		// Subsequent burst after claim release records ONCE and enters cooldown without leaking secret/hardwareId.
		await Promise.all(
			Array.from({ length: 5 }, () =>
				context.validation.validate(
					{ license: unknownSecret, hardwareId: privateHwid },
					{ ...context.operation(), clientIp },
				),
			),
		);

		const failureAudits = await context.database.orm
			.select()
			.from(audits)
			.where(
				sql`${audits.action} = 'validation.failed' and ${audits.clientIp} = ${clientIp}::inet`,
			);
		expect(failureAudits).toHaveLength(1);
		const failureEvents = await context.database.orm
			.select()
			.from(activityEvents)
			.where(sql`${activityEvents.event} = 'validation.failed'`);
		const serialized = JSON.stringify({ failureAudits, failureEvents });
		expect(serialized).not.toContain(unknownSecret);
		expect(serialized).not.toContain(privateHwid);
	});

	test("enforces witness-locked user assignment, disabled-parent reparent guard, delegated receipt revocation, and >1000-child cascade limits", async () => {
		const groupA = (
			await context.groups.create({ name: "Tenant A" }, context.operation())
		).data.id;
		const groupB = (
			await context.groups.create({ name: "Tenant B" }, context.operation())
		).data.id;
		const user = (
			await context.users.create({ name: "Shared User" }, context.operation())
		).data.id;
		await context.groups.enable({ ids: [groupA, groupB] }, context.operation());
		await context.users.enable({ ids: [user] }, context.operation());

		const tenantKey = await context.apiKeys.create(
			{ name: "Tenant A Admin" },
			context.operation(),
		);
		await context.apiKeys.update(
			{
				ids: [tenantKey.data.id],
				changes: {
					scopes: [
						"licenses:create",
						"licenses:update",
						"licenses:read",
						"users:read",
					],
					allGroups: false,
					groupIds: [groupA],
				},
			},
			context.operation(),
		);
		await context.apiKeys.enable(
			{ ids: [tenantKey.data.id] },
			context.operation(),
		);
		const tenantPrincipal = await context.auth.authenticate(
			`Bearer ${tenantKey.credential}`,
		);
		const tenantOp = (idempotencyKey = Bun.randomUUIDv7()) => ({
			principal: tenantPrincipal,
			clientIp: "127.0.0.1",
			requestId: Bun.randomUUIDv7(),
			idempotencyKey,
		});

		// 1. Group-scoped key cannot attach a user with no existing witness licence in groupA.
		await expect(
			context.licenses.create({ groupId: groupA, userId: user }, tenantOp()),
		).rejects.toMatchObject({ status: 403 });

		// Once root links user into groupA, witness-locked group-scoped creation succeeds.
		const witness = await context.licenses.create(
			{ groupId: groupA, userId: user },
			context.operation(),
		);
		const createIdem = Bun.randomUUIDv7();
		const tenantCreated = await context.licenses.create(
			{ groupId: groupA, userId: user },
			tenantOp(createIdem),
		);
		await context.licenses.enable(
			{ ids: [witness.data.id, tenantCreated.data.id] },
			context.operation(),
		);

		// 2. Moving an enabled licence off a disabled group fails (409) until the licence is disabled.
		await context.groups.disable({ ids: [groupA] }, context.operation());
		await expect(
			context.licenses.update(
				{ ids: [tenantCreated.data.id], changes: { groupId: groupB } },
				context.operation(),
			),
		).rejects.toMatchObject({ status: 409 });

		await context.licenses.disable(
			{ ids: [tenantCreated.data.id] },
			context.operation(),
		);
		await context.licenses.update(
			{ ids: [tenantCreated.data.id], changes: { groupId: groupB } },
			context.operation(),
		);

		// 3. Replaying tenantKey's license.create receipt after the created licence moved to groupB must NOT disclose its ID (404)!
		await expect(
			context.licenses.create(
				{ groupId: groupA, userId: user },
				tenantOp(createIdem),
			),
		).rejects.toMatchObject({ status: 404 });

		// Direct service replay of a still-authorized write throws Replay with projected result.
		const patchIdem = Bun.randomUUIDv7();
		await context.licenses.update(
			{ ids: [witness.data.id], changes: { notes: "updated" } },
			tenantOp(patchIdem),
		);
		await expect(
			context.licenses.update(
				{ ids: [witness.data.id], changes: { notes: "updated" } },
				tenantOp(patchIdem),
			),
		).rejects.toBeInstanceOf(Replay);

		// 4. >1,000-licence group deletion guard + detachLicenses batch preparation.
		const bulkGroup = (
			await context.groups.create({ name: "Large Group" }, context.operation())
		).data.id;
		const format = {
			prefix: "KZ",
			separator: "-",
			groups: 4,
			length: 8,
			charset: "uppercase" as const,
		};
		const bulkRows = Array.from({ length: 1001 }, (_, i) => ({
			id: Bun.randomUUIDv7(),
			keyHash: `${bulkGroup}-${i}`,
			groupId: bulkGroup,
			enabled: true,
			keyFormat: format,
			createdBy: "root",
			updatedBy: "root",
		}));
		await context.database.orm.insert(licenses).values(bulkRows);

		await expect(
			context.groups.remove(
				{ ids: [bulkGroup], confirm: true, reason: "Too many children" },
				context.operation(),
			),
		).rejects.toMatchObject({ status: 409 });

		// Detach 2 licences -> both are disabled & ungrouped; remaining 999 allow group deletion!
		const detachedIds = [bulkRows[0]!.id, bulkRows[1]!.id];
		await context.groups.detachLicenses(
			{ groupId: bulkGroup, ids: detachedIds, reason: "Batch prep" },
			context.operation(),
		);
		const detached = await context.database.orm
			.select()
			.from(licenses)
			.where(eq(licenses.id, detachedIds[0]!));
		expect(detached[0]).toMatchObject({ enabled: false, groupId: null });

		await context.groups.remove(
			{ ids: [bulkGroup], confirm: true, reason: "Prepared deletion" },
			context.operation(),
		);
	});
});
