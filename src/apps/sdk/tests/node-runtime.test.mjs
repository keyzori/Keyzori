import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { KeyzoriClient, KeyzoriError, SDK_VERSION } from "../dist/index.js";

const SCOPED_API_KEY = `kz_key_01950f4b-7b3d-7abc-8def-0123456789ab_${"c".repeat(64)}`;
const LICENSE_KEY = "KZ-NODE-TEST-0001";
const LICENSE_ID = "01950f4b-7b3d-7111-8222-0123456789ab";
const OP_ID = "01950f4b-7b3d-7555-8666-0123456789ab";
const COUNTER_ID = "01950f4b-7b3d-7777-8888-0123456789ab";
const REQUEST_ID = "01950f4b-7b3d-7999-8aaa-0123456789ab";
const NOW = "2026-12-25T12:00:00.000Z";

test("built ESM SDK runs natively in Node.js against a live HTTP server", async () => {
	const received = [];
	const server = http.createServer(async (req, res) => {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		const bodyText = Buffer.concat(chunks).toString("utf8");
		received.push({
			method: req.method,
			url: req.url,
			headers: req.headers,
			body: bodyText ? JSON.parse(bodyText) : null,
		});

		res.setHeader("Content-Type", "application/json");
		res.setHeader("X-Request-Id", REQUEST_ID);
		res.setHeader("X-Keyzori-Client-Ip", "203.0.113.99");

		if (req.method === "GET" && req.url === "/ip") {
			res.end(
				JSON.stringify({
					ok: true,
					data: { ip: "203.0.113.99" },
					error: null,
					meta: { requestId: REQUEST_ID },
				}),
			);
			return;
		}
		if (req.method === "POST" && req.url === "/validate") {
			res.end(
				JSON.stringify({
					ok: true,
					data: {
						valid: true,
						code: "VALID",
						reason: "License is valid",
						evaluatedAt: NOW,
						license: {
							id: LICENSE_ID,
							enabled: true,
							disabledReason: null,
							groupId: null,
							userId: null,
							group: null,
							user: null,
							expiresAt: null,
							deviceLimit: null,
							ipLimit: null,
							metadata: {},
							meters: [],
							keyFormat: {
								prefix: "KZ-",
								separator: "-",
								groups: 3,
								length: 4,
								charset: "uppercase",
							},
							createdBy: "root",
							updatedBy: "root",
							createdAt: NOW,
							updatedAt: NOW,
						},
					},
					error: null,
					meta: { requestId: REQUEST_ID },
				}),
			);
			return;
		}
		if (req.method === "POST" && req.url === "/licenses/consume") {
			res.end(
				JSON.stringify({
					ok: true,
					data: {
						id: OP_ID,
						licenseId: LICENSE_ID,
						consumedAt: NOW,
						replayed: false,
						entries: [
							{
								counterId: COUNTER_ID,
								definitionRevision: 1,
								resetGeneration: 0,
								periodId: "lifetime:1:0",
								periodStartedAt: null,
								periodEndsAt: null,
								name: "requests",
								delta: "1",
								before: "0",
								after: "1",
								limit: "10",
							},
						],
					},
					error: null,
					meta: { requestId: REQUEST_ID },
				}),
			);
			return;
		}
		if (req.method === "POST" && req.url === "/redirect/validate") {
			res.statusCode = 302;
			res.setHeader(
				"Location",
				`http://127.0.0.1:${req.headers.host?.split(":")[1]}/validate`,
			);
			res.end();
			return;
		}
		res.statusCode = 404;
		res.end(
			JSON.stringify({
				ok: false,
				data: null,
				error: {
					code: "NOT_FOUND",
					message: "Resource was not found",
					retryable: false,
				},
				meta: { requestId: REQUEST_ID },
			}),
		);
	});

	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		const address = server.address();
		assert.ok(address && typeof address === "object");
		const client = new KeyzoriClient({
			serverUrl: `http://127.0.0.1:${address.port}`,
			licenseKey: LICENSE_KEY,
			apiKey: SCOPED_API_KEY,
			hwid: "node-runtime-hwid",
		});

		const ip = await client.info.ip;
		assert.equal(ip, "203.0.113.99");

		const validation = await client.validate();
		assert.equal(validation.valid, true);
		assert.equal(validation.code, "VALID");
		assert.equal(validation.license?.id, LICENSE_ID);

		const consumed = await client.consume({
			idempotencyKey: "node-idem-1",
			usage: { requests: "1" },
		});
		assert.equal(consumed.id, OP_ID);
		assert.equal(consumed.entries[0]?.after, "1");

		assert.equal(received[1].headers["x-keyzori-client-version"], SDK_VERSION);
		assert.equal(received[2].headers["idempotency-key"], "node-idem-1");
		assert.deepEqual(received[1].body, {
			license: LICENSE_KEY,
			hardwareId: "node-runtime-hwid",
		});

		await assert.rejects(
			async () => {
				const bad = new KeyzoriClient({
					serverUrl: `http://127.0.0.1:${address.port}/missing`,
					licenseKey: LICENSE_KEY,
					apiKey: SCOPED_API_KEY,
					hwid: "node-runtime-hwid",
				});
				await bad.validate();
			},
			(err) => err instanceof KeyzoriError && err.code === "NOT_FOUND",
		);

		await assert.rejects(
			async () => {
				const redirected = new KeyzoriClient({
					serverUrl: `http://127.0.0.1:${address.port}/redirect`,
					licenseKey: LICENSE_KEY,
					apiKey: SCOPED_API_KEY,
					hwid: "node-runtime-hwid",
				});
				await redirected.validate();
			},
			(err) =>
				err instanceof KeyzoriError &&
				err.code === "NETWORK_ERROR" &&
				err.retryable === false &&
				err.message.includes("redirect"),
		);
	} finally {
		await new Promise((resolve, reject) =>
			server.close((err) => (err ? reject(err) : resolve())),
		);
	}
});
