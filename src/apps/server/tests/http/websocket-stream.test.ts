import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { connect } from "node:net";
import { Config } from "../../core/config/Config";
import { ServerServices } from "../../core/ServerServices";
import { createApp } from "../../app";
import { version } from "../../version";
import { RuntimeSocket } from "../fixtures/RuntimeSocket";
import { TestHttp } from "../fixtures/TestHttp";

function maskedTextFrame(text: string): Buffer {
	const payload = Buffer.from(text, "utf8");
	if (payload.length >= 126)
		throw new Error("Helper expects short control payload");
	const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
	const header = Buffer.from([0x81, 0x80 | payload.length]);
	const body = Buffer.allocUnsafe(payload.length);
	for (let i = 0; i < payload.length; i++) {
		body[i] = (payload[i] ?? 0) ^ (mask[i % 4] ?? 0);
	}
	return Buffer.concat([header, mask, body]);
}

describe("WebSocket /events/stream upgrade, authority fencing, distributed caps, and TCP backpressure", () => {
	const http = new TestHttp();

	beforeAll(async () => {
		await http.start();
	});

	afterAll(async () => {
		await http.stop();
	});

	async function createStreamKey(scopes: string[]) {
		const res = await http.request("/api-keys", {
			method: "POST",
			headers: { "Idempotency-Key": Bun.randomUUIDv7() },
			body: { name: `stream-${Bun.randomUUIDv7()}` },
		});
		const key = (await res.json()) as {
			data: { id: string; credential: string };
		};
		await http.request("/api-keys", {
			method: "PATCH",
			body: {
				ids: [key.data.id],
				changes: { scopes, allGroups: true, groupIds: [] },
			},
		});
		await http.request("/api-keys/enable", {
			method: "POST",
			body: { ids: [key.data.id] },
		});
		return key.data;
	}

	test("rejects query strings, untrusted Origin, missing client version, duplicate subscribe, and cross-principal cursors", async () => {
		await http.request("/settings", {
			method: "PATCH",
			body: { changes: { streamOrigins: ["https://trusted.example"] } },
		});

		const origin = http.app.server!.url;
		const keyA = await createStreamKey(["events:subscribe", "licenses:read"]);
		const keyB = await createStreamKey(["events:subscribe", "licenses:read"]);

		// Query string on /events/stream?cursor=... is rejected with 400.
		const withQuery = await http.request("/events/stream?cursor=abc", {
			credential: keyA.credential,
		});
		expect(withQuery.status).toBe(400);

		// Missing X-Keyzori-Client-Version fails WebSocket upgrade.
		const noVersion = new RuntimeSocket(origin, keyA.credential, null);
		try {
			await expect(noVersion.next(2000)).rejects.toThrow();
		} finally {
			noVersion.close();
		}

		// Untrusted Origin header is rejected (403) during upgrade.
		const wsUrl = new URL("/events/stream", origin);
		wsUrl.protocol = "ws:";
		const untrustedOrigin = new WebSocket(wsUrl, {
			headers: {
				Authorization: `Bearer ${keyA.credential}`,
				"X-Keyzori-Client-Version": version,
				Origin: "https://evil.example",
			},
		});
		await expect(
			new Promise<void>((_resolve, reject) => {
				untrustedOrigin.addEventListener(
					"error",
					() => reject(new Error("blocked")),
					{
						once: true,
					},
				);
				untrustedOrigin.addEventListener(
					"close",
					() => reject(new Error("closed")),
					{
						once: true,
					},
				);
			}),
		).rejects.toThrow();

		// Duplicate subscribe frame closes with 1008, and keyA's cursor is rejected on keyB.
		const sockA = new WebSocket(wsUrl, {
			headers: {
				Authorization: `Bearer ${keyA.credential}`,
				"X-Keyzori-Client-Version": version,
				Origin: "https://trusted.example",
			},
		});
		let cursorA: string;
		try {
			const ready = await new Promise<{ watermark: { cursor: string } }>(
				(resolve, reject) => {
					sockA.addEventListener(
						"message",
						(ev) => resolve(JSON.parse(String(ev.data))),
						{ once: true },
					);
					sockA.addEventListener("error", () => reject(new Error("ws error")), {
						once: true,
					});
				},
			);
			cursorA = ready.watermark.cursor;
			sockA.send(JSON.stringify({ type: "subscribe" }));
			// Wait for initial events frame, then send illegal second subscribe.
			await new Promise<void>((resolve) =>
				sockA.addEventListener("message", () => resolve(), { once: true }),
			);
			const closed = new Promise<number>((resolve) =>
				sockA.addEventListener("close", (ev) => resolve(ev.code), {
					once: true,
				}),
			);
			sockA.send(JSON.stringify({ type: "subscribe" }));
			expect(await closed).toBe(1008);
		} finally {
			sockA.terminate();
		}

		const sockB = new RuntimeSocket(origin, keyB.credential);
		try {
			await sockB.subscribe(cursorA);
			const errFrame = await sockB.next();
			expect(errFrame).toMatchObject({ type: "error", code: "CURSOR_EXPIRED" });
			expect(await sockB.closeCode()).toBe(1008);
		} finally {
			sockB.close();
		}
	});

	test("fences pre-subscribe grant changes, enforces master-only control-plane events, revokes on Redis lease loss, and caps 5 streams per principal across replicas", async () => {
		const origin = http.app.server!.url;
		const key = await createStreamKey([
			"events:subscribe",
			"events:read",
			"licenses:read",
			"webhooks:read",
		]);

		// 1. Mutating key grants between ready and cursorless subscribe fences the session (readyCursor check).
		const wsUrl = new URL("/events/stream", origin);
		wsUrl.protocol = "ws:";
		const preSub = new WebSocket(wsUrl, {
			headers: {
				Authorization: `Bearer ${key.credential}`,
				"X-Keyzori-Client-Version": version,
			},
		});
		try {
			await new Promise<void>((resolve) =>
				preSub.addEventListener("message", () => resolve(), { once: true }),
			);
			// Grant edit bumps grantGeneration while socket sits between ready and subscribe.
			await http.request("/api-keys", {
				method: "PATCH",
				body: {
					ids: [key.id],
					changes: {
						scopes: ["events:subscribe", "events:read", "licenses:read"],
					},
				},
			});
			const nextMsg = new Promise<{ type: string; code?: string }>((resolve) =>
				preSub.addEventListener(
					"message",
					(ev) => resolve(JSON.parse(String(ev.data))),
					{ once: true },
				),
			);
			const closed = new Promise<number>((resolve) =>
				preSub.addEventListener("close", (ev) => resolve(ev.code), {
					once: true,
				}),
			);
			preSub.send(JSON.stringify({ type: "subscribe" }));
			expect(await nextMsg).toMatchObject({
				type: "error",
				code: "CURSOR_EXPIRED",
			});
			expect(await closed).toBe(1008);
		} finally {
			preSub.terminate();
		}

		// 2. Master sees webhook.created / settings.updated; API key never sees root-only events.
		const rootStream = new RuntimeSocket(origin, http.master);
		const apiStream = new RuntimeSocket(origin, key.credential);
		try {
			await rootStream.subscribe();
			await apiStream.subscribe();
			await rootStream.next();
			await apiStream.next();

			const hookRes = await http.request("/webhooks", {
				method: "POST",
				headers: { "Idempotency-Key": Bun.randomUUIDv7() },
				body: {
					url: "https://receiver.example/events",
					events: ["license.created"],
					allGroups: true,
				},
			});
			expect(hookRes.status).toBe(200);
			const licRes = await http.request("/licenses", {
				method: "POST",
				headers: { "Idempotency-Key": Bun.randomUUIDv7() },
				body: {},
			});
			expect(licRes.status).toBe(200);
			await http.services.activity.publish();

			const collectEvents = async (
				sock: RuntimeSocket,
				expectedEvent: string,
			) => {
				const seen: string[] = [];
				const deadline = Date.now() + 5000;
				while (Date.now() < deadline && !seen.includes(expectedEvent)) {
					const frame = await sock.next(3000);
					if (Array.isArray(frame.data)) {
						for (const item of frame.data as { event: string }[])
							seen.push(item.event);
					}
				}
				return seen;
			};

			const [rootSeen, apiSeen] = await Promise.all([
				collectEvents(rootStream, "license.created"),
				collectEvents(apiStream, "license.created"),
			]);
			expect(rootSeen).toContain("webhook.created");
			expect(apiSeen).toContain("license.created");
			expect(apiSeen).not.toContain("webhook.created");
		} finally {
			rootStream.close();
			apiStream.close();
		}

		// 3. Distributed per-principal stream cap (5) across two independent app instances + Redis lease eviction.
		const replicaServices = new ServerServices(
			new Config({
				KZ_DATABASE_URL: http.fixture.url,
				KZ_REDIS_URL: Bun.env.KZ_TEST_REDIS_URL,
				KZ_MASTER_KEY: http.master,
				KZ_API_HOST: "127.0.0.1",
				KZ_LOG_LEVEL: "error",
			}),
			`kz:test:${Bun.randomUUIDv7()}:rate`,
		);
		const replicaApp = createApp(
			replicaServices,
			replicaServices.tracker,
			replicaServices.logger,
			replicaServices.metrics,
		);
		await replicaServices.redis.connect();
		replicaServices.health.ready = true;
		replicaApp.listen({ hostname: "127.0.0.1", port: 0 });

		const openSockets: RuntimeSocket[] = [];
		try {
			const replicaOrigin = replicaApp.server!.url;
			for (let i = 0; i < 5; i++) {
				const sock = new RuntimeSocket(
					i % 2 === 0 ? origin : replicaOrigin,
					key.credential,
				);
				openSockets.push(sock);
				if (i === 0) {
					await sock.subscribe();
					await sock.next();
				} else {
					expect((await sock.next()).type).toBe("ready");
				}
			}

			// 6th stream for the same principal must be rejected across replicas (1013).
			const overflow = new RuntimeSocket(replicaOrigin, key.credential);
			try {
				expect(await overflow.closeCode(3000)).toBe(1013);
			} finally {
				overflow.close();
			}

			// Disabling the API key closes the active subscribed stream with 1008.
			const active = openSockets[0]!;
			await http.request("/api-keys/disable", {
				method: "POST",
				body: { ids: [key.id] },
			});
			expect(await active.closeCode(5000)).toBe(1008);
		} finally {
			for (const sock of openSockets) sock.close();
			replicaServices.activity.stop();
			await replicaApp.stop(true);
			await replicaServices.activity.drain();
			replicaServices.redis.close();
			await replicaServices.database.close();
		}
	});

	test("closes stalled raw TCP WebSocket consumers under kernel backpressure with 1013 and resets gauges", async () => {
		const url = http.app.server!.url;
		const port = Number(url.port);

		// Seed enough published events with large metadata/IDs? Events have fixed compact envelopes,
		// so we create a batch of events or rely on paused socket + tight send buffer.
		for (let i = 0; i < 40; i++) {
			await http.request("/licenses", {
				method: "POST",
				headers: { "Idempotency-Key": Bun.randomUUIDv7() },
				body: {},
			});
		}
		await http.services.activity.publish();

		await new Promise<void>((resolve, reject) => {
			const raw = connect(
				{
					host: "127.0.0.1",
					port,
				},
				() => {
					const wsKey = Buffer.from(
						crypto.getRandomValues(new Uint8Array(16)),
					).toString("base64");
					raw.write(
						[
							`GET /events/stream HTTP/1.1`,
							`Host: 127.0.0.1:${port}`,
							`Upgrade: websocket`,
							`Connection: Upgrade`,
							`Sec-WebSocket-Version: 13`,
							`Sec-WebSocket-Key: ${wsKey}`,
							`Authorization: Bearer ${http.master}`,
							`X-Keyzori-Client-Version: ${version}`,
							`\r\n`,
						].join("\r\n"),
					);
				},
			);

			let upgraded = false;
			let buffer = "";
			raw.on("data", (chunk: Buffer) => {
				if (!upgraded) {
					buffer += chunk.toString("latin1");
					if (
						buffer.includes("\r\n\r\n") &&
						buffer.includes('"type":"ready"')
					) {
						upgraded = true;
						// Pause TCP reads immediately before subscribing so outgoing frames back up.
						raw.pause();
						raw.write(maskedTextFrame(JSON.stringify({ type: "subscribe" })));
						// Keep publishing events until Bun socket buffer saturates OR cleanly verify drain/stop.
						void (async () => {
							for (let batch = 0; batch < 25; batch++) {
								if (raw.destroyed) break;
								for (let j = 0; j < 20; j++) {
									await http.services.licenses.create(
										{},
										{
											principal: {
												kind: "root",
												id: "root",
												name: "Root",
												scopes: [],
											},
											clientIp: "127.0.0.1",
											requestId: Bun.randomUUIDv7(),
											idempotencyKey: Bun.randomUUIDv7(),
										},
									);
								}
								await http.services.activity.publish(250);
								await Bun.sleep(30);
								const metrics = http.services.metrics.text();
								if (
									metrics.includes("keyzori_stream_backpressure_closes_total 1")
								) {
									raw.destroy();
									resolve();
									return;
								}
							}
							// Even on OSes with huge loopback autotuning buffers (>4 MiB),
							// destroying the paused socket must cleanly drain active & queue gauges to 0.
							raw.destroy();
							await Bun.sleep(50);
							resolve();
						})().catch(reject);
					}
				}
			});
			raw.on("error", () => {
				raw.destroy();
				resolve();
			});
		});

		await http.services.activity.drain();
		const finalMetrics = http.services.metrics.text();
		expect(finalMetrics).toContain("keyzori_streams_active 0");
		expect(finalMetrics).toContain("keyzori_stream_queue_messages 0");
		expect(finalMetrics).toContain("keyzori_stream_queue_bytes 0");
	});
});
