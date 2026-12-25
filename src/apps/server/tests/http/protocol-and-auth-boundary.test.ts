import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { operations, type Operation } from "../../core/http/operations";
import { version } from "../../version";
import { TestHttp } from "../fixtures/TestHttp";

const sampleId = "01950000-0000-7000-8000-000000000999";

function requestTarget(op: Operation) {
	const path = op.path.replace(":id", sampleId);
	if (op.method === "GET" || op.method === "OPTIONS") {
		return {
			path:
				op.path === "/usage/operations"
					? `${path}?licenseId=${sampleId}`
					: path,
			body: undefined,
		};
	}
	return { path, body: {} };
}

describe("HTTP protocol, route authorization matrix, and wire-level disclosure boundaries", () => {
	const http = new TestHttp();

	beforeAll(async () => {
		await http.start();
	});

	afterAll(async () => {
		await http.stop();
	});

	async function createApiKey(
		scopes: string[],
		groupIds: string[] = [],
		allGroups = false,
	) {
		const createdRes = await http.request("/api-keys", {
			method: "POST",
			headers: { "Idempotency-Key": Bun.randomUUIDv7() },
			body: { name: `key-${Bun.randomUUIDv7()}` },
		});
		const created = (await createdRes.json()) as {
			data: { id: string; credential: string };
		};
		await http.request("/api-keys", {
			method: "PATCH",
			body: {
				ids: [created.data.id],
				changes: { scopes, allGroups, groupIds },
			},
		});
		await http.request("/api-keys/enable", {
			method: "POST",
			body: { ids: [created.data.id] },
		});
		return created.data;
	}

	test("every non-public operation rejects anonymous callers (401), wrong scopes (403), and licence Bearer tokens (401)", async () => {
		const auditsOnlyKey = await createApiKey(["audits:read"], [], true);
		const groupsOnlyKey = await createApiKey(["groups:read"], [], true);

		const licenseRes = await http.request("/licenses", {
			method: "POST",
			headers: { "Idempotency-Key": Bun.randomUUIDv7() },
			body: {},
		});
		const issuedLicense = (await licenseRes.json()) as {
			data: { id: string; credential: string };
		};
		await http.request("/licenses/enable", {
			method: "POST",
			body: { ids: [issuedLicense.data.id] },
		});

		for (const op of operations) {
			if (op.access === "public" || op.path === "/events/stream") continue;
			const { path, body } = requestTarget(op);
			const headers: Record<string, string> = op.idempotency
				? { "Idempotency-Key": Bun.randomUUIDv7() }
				: {};

			// 1. Anonymous request -> 401 with Bearer challenge and zero client-IP disclosure.
			const anon = await http.request(path, {
				method: op.method,
				body,
				credential: null,
				headers,
			});
			expect(anon.status).toBe(401);
			expect(anon.headers.get("www-authenticate")).toBe("Bearer");
			expect(anon.headers.get("x-keyzori-server-version")).toBe(version);
			expect(anon.headers.get("x-keyzori-client-ip")).toBeNull();

			// 2. Enabled licence credential used as Bearer token -> 401 on every endpoint.
			const asLicense = await http.request(path, {
				method: op.method,
				body,
				credential: issuedLicense.data.credential,
				headers,
			});
			expect(asLicense.status).toBe(401);

			// 3. Authenticated API key lacking the route's required scope -> 403 before handler runs.
			const wrongCredential =
				op.access === "audits:read"
					? groupsOnlyKey.credential
					: auditsOnlyKey.credential;
			const forbidden = await http.request(path, {
				method: op.method,
				body,
				credential: wrongCredential,
				headers,
			});
			expect(forbidden.status).toBe(403);
		}
	});

	test("enforces X-Keyzori-Client-Version before authenticating against PostgreSQL while honoring exempt routes", async () => {
		const authSpy = spyOn(http.services.auth, "authenticate");
		try {
			const missing = await http.request("/groups", {
				clientVersion: null,
			});
			expect(missing.status).toBe(400);
			expect(
				((await missing.json()) as { error: { code: string } }).error.code,
			).toBe("CLIENT_VERSION_REQUIRED");

			const outdated = await http.request("/groups", {
				clientVersion: "2.0.0",
			});
			expect(outdated.status).toBe(426);
			expect(
				((await outdated.json()) as { error: { code: string } }).error.code,
			).toBe("CLIENT_VERSION_UNSUPPORTED");
			expect(authSpy).not.toHaveBeenCalled();
		} finally {
			authSpy.mockRestore();
		}

		// Exempt routes work without X-Keyzori-Client-Version.
		for (const [path, method, auth] of [
			["/live", "GET", null],
			["/live", "HEAD", null],
			["/health", "GET", null],
			["/validate", "OPTIONS", null],
			["/health/diagnostics", "GET", undefined],
			["/metrics", "GET", undefined],
		] as const) {
			const res = await http.request(path, {
				method,
				credential: auth,
				clientVersion: null,
			});
			expect(res.status).toBeLessThan(300);
		}
	});

	test("enforces /ip contract, /validate CORS & field secrecy, and cross-group existence masking", async () => {
		await http.request("/settings", {
			method: "PATCH",
			body: { changes: { corsOrigins: ["https://app.example"] } },
		});

		const groupA = (
			(await (
				await http.request("/groups", {
					method: "POST",
					body: { name: "Group A", notes: "secret-group-note" },
				})
			).json()) as { data: { id: string } }
		).data.id;
		const groupB = (
			(await (
				await http.request("/groups", {
					method: "POST",
					body: { name: "Group B" },
				})
			).json()) as { data: { id: string } }
		).data.id;
		const user = (
			(await (
				await http.request("/users", {
					method: "POST",
					body: { name: "Alice", notes: "secret-user-note" },
				})
			).json()) as { data: { id: string } }
		).data.id;
		await http.request("/groups/enable", {
			method: "POST",
			body: { ids: [groupA, groupB] },
		});
		await http.request("/users/enable", {
			method: "POST",
			body: { ids: [user] },
		});

		const licenseA = (
			(await (
				await http.request("/licenses", {
					method: "POST",
					headers: { "Idempotency-Key": Bun.randomUUIDv7() },
					body: {
						groupId: groupA,
						userId: user,
						notes: "secret-license-note",
						allowedIps: ["127.0.0.1/32"],
						deviceLimit: 1,
						ipLimit: 1,
					},
				})
			).json()) as { data: { id: string; credential: string } }
		).data;
		const ungrouped = (
			(await (
				await http.request("/licenses", {
					method: "POST",
					headers: { "Idempotency-Key": Bun.randomUUIDv7() },
					body: {},
				})
			).json()) as { data: { id: string; credential: string } }
		).data;

		await http.request("/licenses/enable", {
			method: "POST",
			body: { ids: [licenseA.id] },
		});
		await http.request("/licenses/hardware/register", {
			method: "POST",
			body: { licenseId: licenseA.id, hardwareId: "hw-secret-1" },
		});
		await http.request("/licenses/ips/register", {
			method: "POST",
			body: { licenseId: licenseA.id, ip: "127.0.0.1" },
		});

		const validatorA = await createApiKey(
			["licenses:validate"],
			[groupA],
			false,
		);
		const validatorB = await createApiKey(
			["licenses:validate"],
			[groupB],
			false,
		);

		// GET /ip rejects query strings and returns resolved IP.
		expect(
			(await http.request("/ip?extra=1", { credential: validatorA.credential }))
				.status,
		).toBe(400);
		const ipRes = await http.request("/ip", {
			credential: validatorA.credential,
		});
		expect(ipRes.status).toBe(200);
		expect(ipRes.headers.get("x-keyzori-client-ip")).toBe("127.0.0.1");
		expect(((await ipRes.json()) as { data: { ip: string } }).data.ip).toBe(
			"127.0.0.1",
		);

		// In-group validation enforces CORS and omits notes, hardwareIds, registeredIps, and allowedIps.
		const validRes = await http.request("/validate", {
			method: "POST",
			credential: validatorA.credential,
			headers: { Origin: "https://app.example" },
			body: { license: licenseA.credential, hardwareId: "hw-secret-1" },
		});
		expect(validRes.status).toBe(200);
		expect(validRes.headers.get("access-control-allow-origin")).toBe(
			"https://app.example",
		);
		expect(validRes.headers.get("access-control-expose-headers")).toContain(
			"X-Keyzori-Client-Ip",
		);
		const validText = await validRes.text();
		for (const secret of [
			"secret-license-note",
			"secret-group-note",
			"secret-user-note",
			"hw-secret-1",
			"hardwareIds",
			"registeredIps",
			"allowedIps",
		]) {
			expect(validText).not.toContain(secret);
		}

		// Cross-group and ungrouped licences must be indistinguishable from unknown keys to scoped validators.
		for (const hiddenKey of [licenseA.credential, ungrouped.credential]) {
			const masked = (await (
				await http.request("/validate", {
					method: "POST",
					credential: validatorB.credential,
					body: { license: hiddenKey },
				})
			).json()) as {
				data: { valid: boolean; code: string; license: unknown };
			};
			expect(masked.data).toMatchObject({
				valid: false,
				code: "LICENSE_INVALID",
				license: null,
			});
		}
	});

	test("protects one-time secrets, downgrades replay projections after read revocation, preserves partial decimal meters, and enforces settings/query invariants", async () => {
		// 1. One-time secret issuance returns 409 SECRET_ALREADY_ISSUED with resourceIds and zero secret leak.
		const issueKey = Bun.randomUUIDv7();
		const firstIssue = await http.request("/licenses", {
			method: "POST",
			headers: { "Idempotency-Key": issueKey },
			body: {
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
		});
		const created = (await firstIssue.json()) as {
			data: { id: string; credential: string };
		};
		const retryIssue = await http.request("/licenses", {
			method: "POST",
			headers: { "Idempotency-Key": issueKey },
			body: {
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
		});
		expect(retryIssue.status).toBe(409);
		const retryBody = await retryIssue.text();
		expect(retryBody).not.toContain(created.data.credential);
		expect(JSON.parse(retryBody)).toMatchObject({
			error: {
				code: "SECRET_ALREADY_ISSUED",
				resourceIds: [created.data.id],
			},
		});

		// 2. Partial PATCH /licenses meter update preserves decimal mode, precision, and accrued balance.
		await http.request("/licenses/enable", {
			method: "POST",
			body: { ids: [created.data.id] },
		});
		await http.request("/licenses/consume", {
			method: "POST",
			headers: { "Idempotency-Key": Bun.randomUUIDv7() },
			body: { licenseId: created.data.id, usage: { credits: "1.25" } },
		});
		const patchMeter = await http.request("/licenses", {
			method: "PATCH",
			body: {
				ids: [created.data.id],
				changes: { meters: { upsert: [{ name: "credits", limit: "25.5" }] } },
			},
		});
		expect(patchMeter.status).toBe(200);
		const detail = (await (
			await http.request(`/licenses/${created.data.id}`)
		).json()) as {
			data: {
				meters: {
					name: string;
					numericMode: string;
					precision: number;
					value: string;
					limit: string;
				}[];
			};
		};
		expect(detail.data.meters[0]).toMatchObject({
			name: "credits",
			numericMode: "decimal",
			precision: 4,
			value: "1.25",
			limit: "25.5",
		});

		// 3. Dynamic HTTP replay projection strips private notes after groups:read is revoked.
		const delegator = await createApiKey(
			["groups:create", "groups:read"],
			[],
			true,
		);
		const groupIdem = Bun.randomUUIDv7();
		const createBody = { name: "Replayable", notes: "sensitive-note" };
		const initialCreate = await http.request("/groups", {
			method: "POST",
			credential: delegator.credential,
			headers: { "Idempotency-Key": groupIdem },
			body: createBody,
		});
		const initialJson = (await initialCreate.json()) as {
			data: { id: string; notes: string };
		};
		expect(initialJson.data.notes).toBe("sensitive-note");

		await http.request("/api-keys", {
			method: "PATCH",
			body: {
				ids: [delegator.id],
				changes: { scopes: ["groups:create"] },
			},
		});
		const replayed = await http.request("/groups", {
			method: "POST",
			credential: delegator.credential,
			headers: { "Idempotency-Key": groupIdem },
			body: createBody,
		});
		expect(replayed.status).toBe(200);
		const replayedText = await replayed.text();
		expect(replayedText).not.toContain("sensitive-note");
		expect(JSON.parse(replayedText)).toMatchObject({
			ok: true,
			data: { id: initialJson.data.id },
			meta: { operation: { replayed: true } },
		});

		// 4. Cross-field /settings HTTP webhook origin rule, spoofed Upgrade header, and ?id= rejection.
		const badHttpOrigin = await http.request("/settings", {
			method: "PATCH",
			body: {
				changes: { webhookAllowedOrigins: ["http://internal.receiver:8080"] },
			},
		});
		expect(badHttpOrigin.status).toBe(400);

		const okHttpOrigin = await http.request("/settings", {
			method: "PATCH",
			body: {
				changes: {
					webhookPrivateDestinations: [
						{ origin: "http://internal.receiver:8080", cidrs: ["10.0.0.0/8"] },
					],
					webhookAllowedOrigins: ["http://internal.receiver:8080"],
				},
			},
		});
		expect(okHttpOrigin.status).toBe(200);

		// Removing the private destination rule while the HTTP origin remains allowed must fail.
		const orphanHttpOrigin = await http.request("/settings", {
			method: "PATCH",
			body: { changes: { webhookPrivateDestinations: [] } },
		});
		expect(orphanHttpOrigin.status).toBe(400);

		// Cleanly clear both together.
		expect(
			(
				await http.request("/settings", {
					method: "PATCH",
					body: {
						changes: {
							webhookAllowedOrigins: [],
							webhookPrivateDestinations: [],
						},
					},
				})
			).status,
		).toBe(200);

		const spoofedUpgrade = await http.request("/licenses", {
			headers: { Upgrade: "websocket", Connection: "Upgrade" },
		});
		expect(spoofedUpgrade.status).toBe(200);
		expect((await http.request(`/licenses?id=${created.data.id}`)).status).toBe(
			400,
		);
		expect((await http.request(`/audits?id=${sampleId}`)).status).toBe(200);
	});
});
