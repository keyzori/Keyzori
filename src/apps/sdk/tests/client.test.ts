import { describe, expect, test } from "bun:test";
import { inspect } from "node:util";
import { createApp } from "../../server/app";
import { Logger } from "../../server/core/observability/Logger";
import { Metrics } from "../../server/core/observability/Metrics";
import { RequestTracker } from "../../server/core/http/RequestTracker";
import type { $ApplicationServices } from "../../server/types/application";
import type { $Operation } from "../../server/types/operation";
import {
	KeyzoriClient,
	KeyzoriError,
	SDK_VERSION,
	type FetchLike,
} from "../src/index.js";

const SCOPED_API_KEY = `kz_key_01950f4b-7b3d-7abc-8def-0123456789ab_${"a".repeat(64)}`;
const MASTER_KEY = `kz_key_${"b".repeat(64)}`;
const LICENSE_KEY = "KZ-AAAA-BBBB-CCCC";
const LICENSE_ID = "01950f4b-7b3d-7111-8222-0123456789ab";
const GROUP_ID = "01950f4b-7b3d-7333-8444-0123456789ab";
const OP_ID = "01950f4b-7b3d-7555-8666-0123456789ab";
const COUNTER_ID = "01950f4b-7b3d-7777-8888-0123456789ab";
const REQUEST_ID = "01950f4b-7b3d-7999-8aaa-0123456789ab";
const NOW = "2026-12-25T12:00:00.000Z";

function makeValidationResult(licenseId: string | null = LICENSE_ID) {
	return {
		valid: licenseId !== null,
		code:
			licenseId !== null ? ("VALID" as const) : ("LICENSE_INVALID" as const),
		reason: licenseId !== null ? "License is valid" : "License key is invalid",
		evaluatedAt: NOW,
		license:
			licenseId !== null
				? {
						id: licenseId,
						enabled: true,
						disabledReason: null,
						groupId: GROUP_ID,
						userId: null,
						group: {
							id: GROUP_ID,
							name: "Production",
							enabled: true,
							metadata: {},
							createdAt: NOW,
							updatedAt: NOW,
							disabledReason: null,
							createdBy: "root",
							updatedBy: "root",
							keyFormat: null,
						},
						user: null,
						expiresAt: null,
						deviceLimit: 2,
						ipLimit: 2,
						metadata: { plan: "pro" },
						meters: [],
						keyFormat: {
							prefix: "KZ-",
							separator: "-",
							groups: 3,
							length: 4,
							charset: "uppercase" as const,
						},
						createdBy: "root",
						updatedBy: "root",
						createdAt: NOW,
						updatedAt: NOW,
					}
				: null,
	};
}

function makeConsumeResult(replayed = false) {
	return {
		id: OP_ID,
		licenseId: LICENSE_ID,
		consumedAt: NOW,
		replayed,
		entries: [
			{
				counterId: COUNTER_ID,
				definitionRevision: 1,
				resetGeneration: 0,
				periodId: "lifetime:1:0",
				periodStartedAt: null,
				periodEndsAt: null,
				name: "credits",
				delta: "2.5",
				before: "10",
				after: "12.5",
				limit: "100",
			},
		],
	};
}

function jsonResponse(
	body: unknown,
	init: { status?: number; headers?: Record<string, string> } = {},
): Response {
	return Response.json(body, {
		status: init.status ?? 200,
		headers: {
			"X-Request-Id": REQUEST_ID,
			...init.headers,
		},
	});
}

describe("KeyzoriClient constructor & secret redaction", () => {
	test("validates serverUrl, licenseKey, apiKey, and rejects KZ_MASTER_KEY", () => {
		expect(
			() =>
				new KeyzoriClient({
					serverUrl: "https://keyzori.example.com",
					licenseKey: LICENSE_KEY,
					apiKey: MASTER_KEY,
				}),
		).toThrow(/never use KZ_MASTER_KEY/i);

		expect(
			() =>
				new KeyzoriClient({
					serverUrl: "https://keyzori.example.com",
					licenseKey: LICENSE_KEY,
					apiKey: "invalid-key",
				}),
		).toThrow(TypeError);

		expect(
			() =>
				new KeyzoriClient({
					serverUrl: "ftp://keyzori.example.com",
					licenseKey: LICENSE_KEY,
					apiKey: SCOPED_API_KEY,
				}),
		).toThrow(TypeError);

		expect(
			() =>
				new KeyzoriClient({
					serverUrl: "https://user:pass@keyzori.example.com",
					licenseKey: LICENSE_KEY,
					apiKey: SCOPED_API_KEY,
				}),
		).toThrow(TypeError);

		expect(
			() =>
				new KeyzoriClient({
					serverUrl: "https://keyzori.example.com",
					licenseKey: "",
					apiKey: SCOPED_API_KEY,
				}),
		).toThrow(TypeError);

		expect(
			() =>
				new KeyzoriClient({
					serverUrl: "https://keyzori.example.com",
					licenseKey: LICENSE_KEY,
					apiKey: SCOPED_API_KEY,
					timeoutMs: 0,
				}),
		).toThrow(TypeError);
	});

	test("redacts apiKey and licenseKey in inspect() and JSON.stringify()", () => {
		const client = new KeyzoriClient({
			serverUrl: "https://keyzori.example.com/api///",
			licenseKey: LICENSE_KEY,
			apiKey: SCOPED_API_KEY,
		});
		const inspected = inspect(client);
		const serialized = JSON.stringify(client);
		expect(inspected).toContain("https://keyzori.example.com/api");
		expect(inspected).not.toContain(SCOPED_API_KEY);
		expect(inspected).not.toContain(LICENSE_KEY);
		expect(serialized).toBe(
			JSON.stringify({ serverUrl: "https://keyzori.example.com/api" }),
		);
	});
});

describe("KeyzoriClient runtime operations", () => {
	test("sends expected headers, preserves base path, caches hwid/ip, and supports validate/consume", async () => {
		const calls: Array<{ url: string; init: RequestInit }> = [];
		const mockFetch: FetchLike = async (input, init = {}) => {
			const url = String(input);
			calls.push({ url, init });
			if (url.endsWith("/validate")) {
				return jsonResponse(
					{
						ok: true,
						data: makeValidationResult(),
						error: null,
						meta: { requestId: REQUEST_ID },
					},
					{ headers: { "X-Keyzori-Client-Ip": "203.0.113.10" } },
				);
			}
			if (url.endsWith("/licenses/consume")) {
				return jsonResponse({
					ok: true,
					data: makeConsumeResult(),
					error: null,
					meta: { requestId: REQUEST_ID },
				});
			}
			throw new Error(`Unexpected URL: ${url}`);
		};

		const client = new KeyzoriClient({
			serverUrl: "https://keyzori.example.com/v3///",
			licenseKey: LICENSE_KEY,
			apiKey: SCOPED_API_KEY,
			hwid: "dev-box-01",
			expectedGroupId: GROUP_ID,
			fetch: mockFetch,
		});

		// consume() auto-calls validate() when licenseId is unknown.
		const consumed = await client.consume({
			idempotencyKey: "req-1",
			usage: { credits: "2.5" },
		});
		expect(consumed.id).toBe(OP_ID);
		expect(calls).toHaveLength(2);

		expect(calls[0]?.url).toBe("https://keyzori.example.com/v3/validate");
		expect(calls[0]?.init.redirect).toBe("error");
		const vHeaders = new Headers(calls[0]?.init.headers);
		expect(vHeaders.get("authorization")).toBe(`Bearer ${SCOPED_API_KEY}`);
		expect(vHeaders.get("x-keyzori-client-version")).toBe(SDK_VERSION);
		expect(vHeaders.get("content-type")).toBe("application/json");
		expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
			license: LICENSE_KEY,
			expectedGroupId: GROUP_ID,
			hardwareId: "dev-box-01",
		});

		expect(calls[1]?.url).toBe(
			"https://keyzori.example.com/v3/licenses/consume",
		);
		const cHeaders = new Headers(calls[1]?.init.headers);
		expect(cHeaders.get("idempotency-key")).toBe("req-1");
		expect(JSON.parse(String(calls[1]?.init.body))).toEqual({
			licenseId: LICENSE_ID,
			expectedGroupId: GROUP_ID,
			hardwareId: "dev-box-01",
			usage: { credits: "2.5" },
		});

		// info.ip reuses captured X-Keyzori-Client-Ip without calling GET /ip.
		expect(await client.info.ip).toBe("203.0.113.10");
		expect(calls).toHaveLength(2);

		// Explicit includeHwid: false omits hardwareId.
		await client.validate({ includeHwid: false, expectedGroupId: null });
		expect(JSON.parse(String(calls[2]?.init.body))).toEqual({
			license: LICENSE_KEY,
			expectedGroupId: null,
		});
	});

	test("info.ip coalesces concurrent GET /ip calls and clears cache on failure", async () => {
		let hits = 0;
		const client = new KeyzoriClient({
			serverUrl: "https://keyzori.example.com",
			licenseKey: LICENSE_KEY,
			apiKey: SCOPED_API_KEY,
			fetch: async (input) => {
				expect(String(input)).toBe("https://keyzori.example.com/ip");
				hits++;
				if (hits === 1) {
					return jsonResponse(
						{
							ok: false,
							data: null,
							error: {
								code: "SERVICE_UNAVAILABLE",
								message: "Unavailable",
								retryable: true,
							},
							meta: { requestId: REQUEST_ID },
						},
						{ status: 503 },
					);
				}
				await Bun.sleep(10);
				return jsonResponse({
					ok: true,
					data: { ip: "198.51.100.42" },
					error: null,
					meta: { requestId: REQUEST_ID },
				});
			},
		});

		await expect(client.info.ip).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
			status: 503,
			retryable: true,
		});

		const [ipA, ipB] = await Promise.all([client.info.ip, client.info.ip]);
		expect(ipA).toBe("198.51.100.42");
		expect(ipB).toBe("198.51.100.42");
		expect(hits).toBe(2);
	});

	test("info.hwid clears cached promise after rejection so retries succeed", async () => {
		const client = new KeyzoriClient({
			serverUrl: "https://keyzori.example.com",
			licenseKey: LICENSE_KEY,
			apiKey: SCOPED_API_KEY,
			hwid: "",
		});
		await expect(client.info.hwid).rejects.toMatchObject({
			name: "KeyzoriHwidError",
			code: "INVALID_HWID",
		});
		// Second access re-runs resolver instead of returning stale rejected promise.
		await expect(client.info.hwid).rejects.toMatchObject({
			name: "KeyzoriHwidError",
			code: "INVALID_HWID",
		});
	});

	test("maps 401, 403, 426, 429 (+ Retry-After), 503, timeout, network, and redirect errors", async () => {
		const makeClient = (fetchFn: FetchLike, timeoutMs = 5_000) =>
			new KeyzoriClient({
				serverUrl: "https://keyzori.example.com",
				licenseKey: LICENSE_KEY,
				apiKey: SCOPED_API_KEY,
				hwid: "dev-1",
				timeoutMs,
				fetch: fetchFn,
			});

		for (const [status, code, retryable, headers] of [
			[401, "UNAUTHORIZED", false, {}],
			[403, "FORBIDDEN", false, {}],
			[426, "CLIENT_VERSION_UNSUPPORTED", false, {}],
			[429, "RATE_LIMITED", true, { "Retry-After": "45" }],
			[503, "SERVICE_UNAVAILABLE", true, {}],
		] as const) {
			const c = makeClient(async () =>
				jsonResponse(
					{
						ok: false,
						data: null,
						error: {
							code,
							message: `Failed ${code}`,
							retryable,
							details: [{ path: "body.license", message: "Bad" }],
							resourceIds: [LICENSE_ID],
						},
						meta: { requestId: REQUEST_ID },
					},
					{ status, headers },
				),
			);
			const err = await c.validate().catch((e: unknown) => e);
			expect(err).toBeInstanceOf(KeyzoriError);
			const kz = err as KeyzoriError;
			expect(kz.code).toBe(code);
			expect(kz.status).toBe(status);
			expect(kz.retryable).toBe(retryable);
			expect(kz.requestId).toBe(REQUEST_ID);
			expect(kz.retryAfterSeconds).toBe(status === 429 ? 45 : null);
			expect(kz.details).toEqual([{ path: "body.license", message: "Bad" }]);
			expect(kz.resourceIds).toEqual([LICENSE_ID]);
		}

		// Timeout
		const timeoutClient = makeClient(
			async (_input, init) =>
				new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () =>
						reject(init.signal?.reason ?? new Error("aborted")),
					);
				}),
			25,
		);
		await expect(timeoutClient.validate()).rejects.toMatchObject({
			code: "TIMEOUT_ERROR",
			status: null,
			retryable: true,
		});

		// Network failure
		const netClient = makeClient(async () => {
			throw new TypeError("fetch failed");
		});
		await expect(netClient.validate()).rejects.toMatchObject({
			code: "NETWORK_ERROR",
			status: null,
			retryable: true,
		});

		// Redirect rejected (direct message and Node/undici cause-wrapped error)
		const redirectClient = makeClient(async () => {
			throw new TypeError("redirect mode is set to error");
		});
		await expect(redirectClient.validate()).rejects.toMatchObject({
			code: "NETWORK_ERROR",
			status: null,
			retryable: false,
			message: expect.stringContaining("redirect"),
		});

		const causeRedirectClient = makeClient(async () => {
			throw new TypeError("fetch failed", {
				cause: new Error("unexpected redirect"),
			});
		});
		await expect(causeRedirectClient.validate()).rejects.toMatchObject({
			code: "NETWORK_ERROR",
			status: null,
			retryable: false,
			message: expect.stringContaining("redirect"),
		});

		// Stalled body read after headers arrive times out cleanly as TIMEOUT_ERROR
		const stalledBodyClient = makeClient(
			async (_input, init) =>
				new Response(
					new ReadableStream({
						start(controller) {
							init?.signal?.addEventListener("abort", () => {
								controller.error(init.signal?.reason ?? new Error("aborted"));
							});
						},
					}),
					{
						status: 200,
						headers: {
							"Content-Type": "application/json",
							"X-Request-Id": REQUEST_ID,
						},
					},
				),
			25,
		);
		await expect(stalledBodyClient.validate()).rejects.toMatchObject({
			code: "TIMEOUT_ERROR",
			status: 200,
			retryable: true,
			requestId: REQUEST_ID,
		});
	});

	test("consume validates idempotencyKey/usage and fails cleanly if auto-validate returns null license", async () => {
		const client = new KeyzoriClient({
			serverUrl: "https://keyzori.example.com",
			licenseKey: LICENSE_KEY,
			apiKey: SCOPED_API_KEY,
			hwid: "dev-1",
			fetch: async () =>
				jsonResponse({
					ok: true,
					data: makeValidationResult(null),
					error: null,
					meta: { requestId: REQUEST_ID },
				}),
		});

		await expect(
			client.consume({ idempotencyKey: "has space", usage: { a: "1" } }),
		).rejects.toThrow(TypeError);
		await expect(
			client.consume({ idempotencyKey: "ok", usage: {} }),
		).rejects.toThrow(TypeError);
		await expect(
			client.consume({ idempotencyKey: "ok", usage: { credits: "1" } }),
		).rejects.toMatchObject({
			code: "INVALID_REQUEST",
			status: null,
			retryable: false,
		});
	});

	test("in-process wire compatibility against @keyzori/server createApp()", async () => {
		const operation: $Operation = {
			requestId: REQUEST_ID,
			clientIp: "203.0.113.77",
			deadlineAt: Date.now() + 10_000,
			principal: {
				kind: "api",
				id: "01950f4b-7b3d-7aaa-8bbb-0123456789ab",
				name: "runtime",
				scopes: ["licenses:validate", "usage:consume"],
				credentialHash: "hash",
				grantGeneration: "1",
				expiresAt: null,
				allGroups: true,
				groupIds: [],
			},
		};
		const tracker = new RequestTracker();
		const logger = new Logger("error");
		const metrics = new Metrics();
		const services = {
			requests: {
				admit: () => undefined,
				authorize: async () => operation,
				runtime: async () => operation,
			},
			settings: {
				read: async () => ({
					corsOrigins: [],
				}),
				update: async () => ({}),
			},
			validation: {
				validate: async () => ({
					data: makeValidationResult(),
				}),
			},
			licenses: {
				consume: async () => ({
					data: makeConsumeResult(),
				}),
			},
			health: { status: async () => ({}), diagnostics: async () => ({}) },
			apiKeys: {},
			groups: {},
			activity: {},
			usage: {},
			users: {},
			webhooks: {},
		} as unknown as $ApplicationServices;

		const toRequest = (input: string | URL | Request, init?: RequestInit) =>
			input instanceof Request
				? new Request(input, init)
				: new Request(input instanceof URL ? input.href : input, init);
		const app = createApp(services, tracker, logger, metrics);
		const client = new KeyzoriClient({
			serverUrl: "http://keyzori.local",
			licenseKey: LICENSE_KEY,
			apiKey: SCOPED_API_KEY,
			hwid: "inproc-hwid",
			fetch: async (input, init) => app.handle(toRequest(input, init)),
		});

		const ip = await client.info.ip;
		expect(ip).toBe("203.0.113.77");

		const validation = await client.validate();
		expect(validation.valid).toBe(true);
		expect(validation.code).toBe("VALID");
		expect(validation.license?.id).toBe(LICENSE_ID);

		const consumed = await client.consume({
			idempotencyKey: "inproc-idem-1",
			usage: { credits: "2.5" },
		});
		expect(consumed.id).toBe(OP_ID);
		expect(consumed.entries[0]?.after).toBe("12.5");

		// A fresh client that calls validate() first captures X-Keyzori-Client-Ip without calling GET /ip.
		let ipRouteHits = 0;
		const client2 = new KeyzoriClient({
			serverUrl: "http://keyzori.local",
			licenseKey: LICENSE_KEY,
			apiKey: SCOPED_API_KEY,
			hwid: "inproc-hwid-2",
			fetch: async (input, init) => {
				if (String(input).endsWith("/ip")) ipRouteHits++;
				return app.handle(toRequest(input, init));
			},
		});
		await client2.validate();
		expect(await client2.info.ip).toBe("203.0.113.77");
		expect(ipRouteHits).toBe(0);
	});
});
