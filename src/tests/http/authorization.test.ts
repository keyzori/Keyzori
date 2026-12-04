import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { TestHttp } from "../fixtures/TestHttp";
import { checkedJSON } from "../fixtures/Json";
import { t } from "elysia";
import { httpModel } from "../../core/http/model";
import { operations } from "../../core/http/operations";
import { version } from "../../version";

const issuedModel = t.Object({
	data: t.Object({ id: httpModel.id, credential: t.String() }),
});

const context = new TestHttp();
let licenceCredential = "";
let licenceReader = "";
let userReader = "";
beforeAll(async () => {
	await context.start();
	for (const [scope, assign] of [
		[
			"licenses:read",
			(credential: string) => {
				licenceReader = credential;
			},
		],
		[
			"users:read",
			(credential: string) => {
				userReader = credential;
			},
		],
	] as const) {
		const response = await context.request("/api-keys", {
			method: "POST",
			headers: { "Idempotency-Key": Bun.randomUUIDv7() },
			body: { name: scope },
		});
		const issued = await checkedJSON(response, issuedModel);
		assign(issued.data.credential);
		await context.request("/api-keys", {
			method: "PATCH",
			body: {
				ids: [issued.data.id],
				changes: { scopes: [scope], allGroups: true },
			},
		});
		await context.request("/api-keys/enable", {
			method: "POST",
			body: { ids: [issued.data.id] },
		});
	}
	const created = await context.request("/licenses", {
		method: "POST",
		headers: { "Idempotency-Key": Bun.randomUUIDv7() },
		body: {},
	});
	const issued = await checkedJSON(created, issuedModel);
	licenceCredential = issued.data.credential;
	await context.request("/licenses/enable", {
		method: "POST",
		body: { ids: [issued.data.id] },
	});
});
afterAll(() => context.stop());

for (const route of operations) {
	if (route.access === "public" || route.path === "/events/stream") continue;
	test(`${route.method} ${route.path} rejects anonymous, unrelated and licence credentials`, async () => {
		const id = Bun.randomUUIDv7();
		const path = route.path.replace(":id", id);
		let body: Record<string, unknown> | undefined;
		if (route.method !== "GET") {
			if (route.method === "DELETE")
				body = { ids: [id], confirm: true, reason: "test" };
			else if (route.path === "/settings") body = { changes: {} };
			else if (route.method === "PATCH")
				body = {
					ids: [id],
					changes:
						route.path === "/licenses"
							? { notes: "test" }
							: route.path === "/webhooks"
								? { url: "https://example.com/hook" }
								: { name: "test" },
				};
			else if (route.path === "/licenses/consume")
				body = { licenseId: id, usage: { use: "1" } };
			else if (route.path === "/licenses/hardware/register")
				body = { licenseId: id, hardwareId: "device" };
			else if (route.path === "/licenses/ips/register")
				body = { licenseId: id };
			else if (route.path === "/licenses/meters/adjust")
				body = { ids: [id], name: "use", action: "reset" };
			else if (route.path === "/licenses/hardware/remove")
				body = { ids: [id], hardwareIds: ["device"] };
			else if (route.path === "/licenses/ips/remove")
				body = { ids: [id], ips: ["127.0.0.1"] };
			else if (route.path === "/validate")
				body = { license: licenceCredential };
			else if (route.path.split("/").length > 2) body = { ids: [id] };
			else if (route.path === "/licenses") body = {};
			else if (route.path === "/api-keys") body = { name: "test" };
			else if (route.path === "/webhooks")
				body = {
					url: "https://example.com/hook",
					events: ["license.created"],
					allGroups: true,
				};
			else body = { name: "test" };
		}
		const options = {
			method: route.method,
			body,
			headers: { "Idempotency-Key": Bun.randomUUIDv7() },
		};
		expect(
			(await context.request(path, { ...options, credential: null })).status,
			`${route.method} ${route.path} anonymous`,
		).toBe(401);
		const wrongScope =
			route.access === "licenses:read" ? userReader : licenceReader;
		expect(
			(
				await context.request(path, {
					...options,
					credential: wrongScope,
				})
			).status,
			`${route.method} ${route.path} scope`,
		).toBe(403);
		expect(
			(
				await context.request(path, {
					...options,
					credential: licenceCredential,
				})
			).status,
			`${route.method} ${route.path} licence`,
		).toBe(401);
	});
}

test("ordinary JSON responses retain their contract with a spoofed upgrade header", async () => {
	const response = await context.request("/licenses", {
		headers: { Upgrade: "websocket" },
	});
	expect(response.status).toBe(200);
	const body = await checkedJSON(
		response,
		t.Object({
			ok: t.Literal(true),
			data: t.Array(t.Object({ id: httpModel.id })),
			error: t.Null(),
			meta: t.Object({ requestId: t.String() }),
		}),
	);
	expect(body.data.length).toBeGreaterThan(0);
});

test("resource collections have stable array shapes and details use path IDs", async () => {
	const response = await context.request("/licenses");
	const body = await checkedJSON(
		response,
		t.Object({ data: t.Array(t.Object({ id: httpModel.id })) }),
	);
	const first = body.data[0];
	if (!first) throw new Error("Expected licence fixture");
	expect((await context.request(`/licenses?id=${first.id}`)).status).toBe(400);
	expect((await context.request(`/licenses/${first.id}`)).status).toBe(200);
});

test("POST /validate requires bearer authentication while OPTIONS /validate remains public preflight", async () => {
	const response = await context.request("/validate", {
		method: "POST",
		credential: null,
		body: { license: licenceCredential },
	});
	expect(response.status).toBe(401);
	expect(response.headers.get("www-authenticate")).toBe("Bearer");

	const preflight = await context.request("/validate", {
		method: "OPTIONS",
		credential: null,
	});
	expect(preflight.status).toBe(204);
});

test("POST /validate enforces credential state, explicit scope and group visibility", async () => {
	const groupA = await checkedJSON(
		await context.request("/groups", {
			method: "POST",
			body: { name: "Validate Group A" },
		}),
		t.Object({ data: t.Object({ id: httpModel.id }) }),
	);
	const groupB = await checkedJSON(
		await context.request("/groups", {
			method: "POST",
			body: { name: "Validate Group B" },
		}),
		t.Object({ data: t.Object({ id: httpModel.id }) }),
	);
	await context.request("/groups/enable", {
		method: "POST",
		body: { ids: [groupA.data.id, groupB.data.id] },
	});

	const createLicense = async (groupId: string | null, enable = true) => {
		const created = await checkedJSON(
			await context.request("/licenses", {
				method: "POST",
				headers: { "Idempotency-Key": Bun.randomUUIDv7() },
				body: groupId ? { groupId } : {},
			}),
			issuedModel,
		);
		if (enable) {
			await context.request("/licenses/enable", {
				method: "POST",
				body: { ids: [created.data.id] },
			});
		}
		return created.data;
	};

	const licA = await createLicense(groupA.data.id, true);
	const licADisabled = await createLicense(groupA.data.id, false);
	const licAExpired = await createLicense(groupA.data.id, true);
	await context.request("/licenses", {
		method: "PATCH",
		body: {
			ids: [licAExpired.id],
			changes: { expiresAt: "2020-01-01T00:00:00.000Z" },
		},
	});
	const licB = await createLicense(groupB.data.id, true);
	const licUngrouped = await createLicense(null, true);

	const createApiKey = async (
		name: string,
		changes: Record<string, unknown>,
		enable = true,
	) => {
		const issued = await checkedJSON(
			await context.request("/api-keys", {
				method: "POST",
				headers: { "Idempotency-Key": Bun.randomUUIDv7() },
				body: { name },
			}),
			issuedModel,
		);
		await context.request("/api-keys", {
			method: "PATCH",
			body: { ids: [issued.data.id], changes },
		});
		if (enable) {
			await context.request("/api-keys/enable", {
				method: "POST",
				body: { ids: [issued.data.id] },
			});
		}
		return issued.data;
	};

	// Invalid, disabled, expired and rotated credentials -> 401 with no licence view.
	const disabledKey = await createApiKey(
		"disabled-validator",
		{ scopes: ["licenses:validate"], allGroups: true },
		false,
	);
	const expiredKey = await createApiKey("expired-validator", {
		scopes: ["licenses:validate"],
		allGroups: true,
		expiresAt: "2020-01-01T00:00:00.000Z",
	});
	const rotatedKey = await createApiKey("rotated-validator", {
		scopes: ["licenses:validate"],
		allGroups: true,
	});
	await context.request("/api-keys/rotate", {
		method: "POST",
		headers: { "Idempotency-Key": Bun.randomUUIDv7() },
		body: { ids: [rotatedKey.id] },
	});
	for (const badCredential of [
		null,
		"not-a-valid-key",
		disabledKey.credential,
		expiredKey.credential,
		rotatedKey.credential,
	]) {
		const res = await context.request("/validate", {
			method: "POST",
			credential: badCredential,
			body: { license: licA.credential },
		});
		expect(res.status).toBe(401);
		expect(await res.json()).toMatchObject({ ok: false, data: null });
	}

	// Authenticated key missing licenses:validate (even with other licenses:* concrete grants) -> 403.
	const legacyKey = await createApiKey("legacy-license-reader", {
		scopes: [
			"licenses:read",
			"licenses:create",
			"licenses:update",
			"licenses:delete",
			"licenses:enable",
			"licenses:disable",
			"licenses:rotate",
		],
		allGroups: true,
	});
	expect(
		(
			await context.request("/validate", {
				method: "POST",
				credential: legacyKey.credential,
				body: { license: licA.credential },
			})
		).status,
	).toBe(403);

	// Wildcard licenses:* expands to include licenses:validate.
	const wildcardKey = await createApiKey("wildcard-validator", {
		scopes: ["licenses:*"],
		groupIds: [groupA.data.id],
	});
	const wildcardRes = await context.request("/validate", {
		method: "POST",
		credential: wildcardKey.credential,
		body: { license: licA.credential },
	});
	expect(wildcardRes.status).toBe(200);
	expect((await wildcardRes.json()) as Record<string, unknown>).toMatchObject({
		ok: true,
		data: { valid: true, code: "VALID", license: { id: licA.id } },
	});

	// Group-scoped validator visibility rules.
	const groupAKey = await createApiKey("group-a-validator", {
		scopes: ["licenses:validate"],
		groupIds: [groupA.data.id],
	});
	const validateWith = async (credential: string, license: string) => {
		const res = await context.request("/validate", {
			method: "POST",
			credential,
			body: { license },
		});
		expect(res.status).toBe(200);
		return (await res.json()) as {
			data: { valid: boolean; code: string; license: { id: string } | null };
		};
	};

	expect(
		await validateWith(groupAKey.credential, licA.credential),
	).toMatchObject({
		data: { valid: true, code: "VALID", license: { id: licA.id } },
	});
	expect(
		await validateWith(groupAKey.credential, licADisabled.credential),
	).toMatchObject({
		data: {
			valid: false,
			code: "LICENSE_DISABLED",
			license: { id: licADisabled.id },
		},
	});
	expect(
		await validateWith(groupAKey.credential, licAExpired.credential),
	).toMatchObject({
		data: {
			valid: false,
			code: "LICENSE_EXPIRED",
			license: { id: licAExpired.id },
		},
	});
	expect(
		await validateWith(groupAKey.credential, licB.credential),
	).toMatchObject({
		data: { valid: false, code: "LICENSE_INVALID", license: null },
	});
	expect(
		await validateWith(groupAKey.credential, licUngrouped.credential),
	).toMatchObject({
		data: { valid: false, code: "LICENSE_INVALID", license: null },
	});
	expect(
		await validateWith(groupAKey.credential, "unknown-license"),
	).toMatchObject({
		data: { valid: false, code: "LICENSE_INVALID", license: null },
	});

	// All-groups key can validate ungrouped licences.
	const allGroupsKey = await createApiKey("all-groups-validator", {
		scopes: ["licenses:validate"],
		allGroups: true,
	});
	expect(
		await validateWith(allGroupsKey.credential, licUngrouped.credential),
	).toMatchObject({
		data: { valid: true, code: "VALID", license: { id: licUngrouped.id } },
	});
});

test("non-exempt routes enforce X-Keyzori-Client-Version before database auth while exempt routes bypass it", async () => {
	// Anonymous caller missing both Authorization and X-Keyzori-Client-Version still gets 401.
	const anon = await context.request("/validate", {
		method: "POST",
		credential: null,
		clientVersion: null,
		body: { license: licenceCredential },
	});
	expect(anon.status).toBe(401);
	expect(anon.headers.get("www-authenticate")).toBe("Bearer");
	expect(anon.headers.get("x-keyzori-server-version")).toBe(version);

	const authSpy = spyOn(context.services.auth, "authenticate");
	try {
		const missing = await context.request("/validate", {
			method: "POST",
			clientVersion: null,
			body: { license: licenceCredential },
		});
		expect(missing.status).toBe(400);
		expect(missing.headers.get("x-keyzori-server-version")).toBe(version);
		expect(await missing.json()).toMatchObject({
			ok: false,
			data: null,
			error: { code: "CLIENT_VERSION_REQUIRED", retryable: false },
		});

		const outdated = await context.request("/licenses", {
			method: "GET",
			clientVersion: "3.0.0-beta.1",
		});
		expect(outdated.status).toBe(426);
		expect(outdated.headers.get("x-keyzori-server-version")).toBe(version);
		expect(await outdated.json()).toMatchObject({
			ok: false,
			data: null,
			error: { code: "CLIENT_VERSION_UNSUPPORTED", retryable: false },
		});

		const ahead = await context.request("/validate", {
			method: "POST",
			clientVersion: "3.0.0-beta.99",
			body: { license: licenceCredential },
		});
		expect(ahead.status).toBe(426);
		expect(await ahead.json()).toMatchObject({
			ok: false,
			data: null,
			error: { code: "CLIENT_VERSION_UNSUPPORTED", retryable: false },
		});

		const lowercaseMissing = await context.request("/licenses", {
			method: "GET",
			credential: null,
			clientVersion: null,
			headers: { Authorization: `bearer ${context.master}` },
		});
		expect(lowercaseMissing.status).toBe(400);
		expect(await lowercaseMissing.json()).toMatchObject({
			ok: false,
			data: null,
			error: { code: "CLIENT_VERSION_REQUIRED", retryable: false },
		});

		const lowercaseOutdated = await context.request("/licenses", {
			method: "GET",
			credential: null,
			clientVersion: "3.0.0-beta.1",
			headers: { Authorization: `bearer ${context.master}` },
		});
		expect(lowercaseOutdated.status).toBe(426);
		expect(await lowercaseOutdated.json()).toMatchObject({
			ok: false,
			data: null,
			error: { code: "CLIENT_VERSION_UNSUPPORTED", retryable: false },
		});
		expect(authSpy).not.toHaveBeenCalled();
	} finally {
		authSpy.mockRestore();
	}

	// Exempt public and operator routes bypass X-Keyzori-Client-Version.
	for (const exempt of [
		{ path: "/live", method: "GET", credential: null },
		{ path: "/health", method: "GET", credential: null },
		{ path: "/validate", method: "OPTIONS", credential: null },
		{ path: "/health/diagnostics", method: "GET", credential: context.master },
		{ path: "/metrics", method: "GET", credential: context.master },
	] as const) {
		const response = await context.request(exempt.path, {
			method: exempt.method,
			credential: exempt.credential,
			clientVersion: null,
		});
		expect(
			response.status,
			`${exempt.method} ${exempt.path} without client version`,
		).toBeLessThan(300);
		expect(response.headers.get("x-keyzori-server-version")).toBe(version);
	}
	const headLive = await context.request("/live", {
		method: "HEAD",
		credential: null,
		clientVersion: null,
	});
	expect(headLive.status).not.toBe(400);
	expect(headLive.status).not.toBe(426);
	expect(headLive.headers.get("x-keyzori-server-version")).toBe(version);
});
