import { describe, expect, test } from "bun:test";
import { AuthService } from "../../core/auth/AuthService";
import { Metrics } from "../../core/observability/Metrics";
import { KeyGenerator } from "../../core/security/KeyGenerator";
import {
	streamEvents,
	type ActivityWatermark,
} from "../../examples/stream-events";
import { ActivityService } from "../../plugins/activity/ActivityService";
import type { $Operation } from "../../types/operation";

const rootOp = (): $Operation => ({
	principal: { kind: "root", id: "root", name: "Root", scopes: [] },
	clientIp: "127.0.0.1",
	requestId: Bun.randomUUIDv7(),
});

describe("ActivityService WebSocket lease, backpressure, and drain races", () => {
	test("releases late Redis leases acquired after socket close without emitting ready and drains cleanly", async () => {
		const leaseGate = Promise.withResolvers<number>();
		const leaseEntered = Promise.withResolvers<void>();
		const evalScripts: string[] = [];
		const epoch = Bun.randomUUIDv7();

		const db = {
			transaction: async () => ({
				data: {
					protocol: "invalidation-refetch" as const,
					stateConsistency: "non-atomic" as const,
					epoch,
					sequence: "0",
					retainedAfter: "0",
					cursor: "unused",
				},
			}),
		};
		const auth = new AuthService(db as never, new KeyGenerator().master());
		const service = new ActivityService(
			db as never,
			auth,
			{
				send: async (_cmd, args) => {
					const script = args[0] ?? "";
					evalScripts.push(script);
					if (script.includes("ZADD")) {
						leaseEntered.resolve();
						return leaseGate.promise;
					}
					return 1;
				},
			},
			[],
			10,
		);

		const sent: string[] = [];
		const opening = service.open(
			{
				id: "sock-1",
				send: (v) => {
					sent.push(String(v));
					return 1;
				},
				close: () => {},
			},
			rootOp(),
		);

		await leaseEntered.promise;
		service.close("sock-1");
		leaseGate.resolve(1);
		await opening;
		await service.drain();

		expect(sent).toEqual([]);
		expect(
			evalScripts.filter((s) => s.includes("ZREM")).length,
		).toBeGreaterThanOrEqual(1);
	});

	test("closes slow consumers immediately with 1013, increments backpressure counter, and zeroes gauges", async () => {
		const metrics = new Metrics();
		const epoch = Bun.randomUUIDv7();
		let closedCode = 0;

		const service = new ActivityService(
			{
				transaction: async () => {
					throw new Error("stubbed via watermark/read");
				},
			},
			new AuthService(
				{
					transaction: async () => {
						throw new Error("unused");
					},
				},
				new KeyGenerator().master(),
			),
			{ send: async () => 1 },
			[],
			10,
			{},
			metrics,
		);

		// Override watermark to return a valid cursor without PostgreSQL.
		service.watermark = async () => ({
			data: {
				protocol: "invalidation-refetch",
				stateConsistency: "non-atomic",
				epoch,
				sequence: "5",
				retainedAfter: "0",
				cursor: "valid_cursor",
			},
		});

		await service.open(
			{
				id: "slow-sock",
				send: () => 0, // Simulate Bun WebSocket backpressure!
				close: (code) => {
					closedCode = code ?? 0;
				},
			},
			rootOp(),
		);
		await service.drain();

		expect(closedCode).toBe(1013);
		const rendered = metrics.text();
		expect(rendered).toContain("keyzori_stream_backpressure_closes_total 1");
		expect(rendered).toContain("keyzori_streams_active 0");
		expect(rendered).toContain("keyzori_stream_queue_messages 0");
		expect(rendered).toContain("keyzori_stream_queue_bytes 0");
	});
});

describe("streamEvents consumer checkpoint fencing and staged resynchronization", () => {
	const epoch1 = "01950000-0000-7000-8000-000000000101";
	const epoch2 = "01950000-0000-7000-8000-000000000102";
	const sampleId = "01950000-0000-7000-8000-000000000201";

	function readyFrame(watermark: ActivityWatermark) {
		return JSON.stringify({
			type: "ready",
			schemaVersion: 1,
			protocol: "invalidation-refetch",
			stateConsistency: "non-atomic",
			resync: "/events/watermark",
			sessionExpiresAt: "2026-12-26T00:00:00.000Z",
			watermark,
		});
	}

	function eventPayload(sequence: string, epoch = epoch1) {
		return {
			schemaVersion: 1 as const,
			id: Bun.randomUUIDv7(),
			event: "license.updated" as const,
			createdAt: "2026-12-25T00:00:00.000Z",
			resource: { type: "license" as const, id: sampleId, revision: sequence },
			data: { licenseId: sampleId, groupId: null },
			sequence,
			epoch,
		};
	}

	test("refuses to skip a failed batch or out-of-order sequence before durable cursor commit", async () => {
		let mode: "handler_fail" | "out_of_order" = "handler_fail";
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req, srv) {
				srv.upgrade(req);
				return undefined;
			},
			websocket: {
				open(ws) {
					ws.send(
						readyFrame({
							protocol: "invalidation-refetch",
							stateConsistency: "non-atomic",
							epoch: epoch1,
							sequence: "2",
							retainedAfter: "0",
							cursor: "cursor_0",
						}),
					);
				},
				message(ws) {
					if (mode === "handler_fail") {
						ws.send(
							JSON.stringify({
								type: "events",
								data: [eventPayload("1")],
								cursor: "cursor_1",
								hasMore: true,
							}),
						);
						ws.send(
							JSON.stringify({
								type: "events",
								data: [eventPayload("2")],
								cursor: "cursor_2",
								hasMore: false,
							}),
						);
					} else {
						ws.send(
							JSON.stringify({
								type: "events",
								data: [eventPayload("2"), eventPayload("2")],
								cursor: "cursor_bad",
								hasMore: false,
							}),
						);
					}
				},
			},
		});

		try {
			const committed: string[] = [];
			await expect(
				streamEvents({
					url: `ws://127.0.0.1:${server.port}/events/stream`,
					apiKey: "kz_key_test",
					loadCursor: async () => "cursor_0",
					handle: async (_events, nextCursor) => {
						if (nextCursor === "cursor_1")
							throw new Error("storage write failed");
						committed.push(nextCursor);
					},
					signal: new AbortController().signal,
				}),
			).rejects.toThrow("storage write failed");
			expect(committed).toEqual([]);

			mode = "out_of_order";
			await expect(
				streamEvents({
					url: `ws://127.0.0.1:${server.port}/events/stream`,
					apiKey: "kz_key_test",
					loadCursor: async () => "cursor_0",
					handle: async (_events, nextCursor) => {
						committed.push(nextCursor);
					},
					signal: new AbortController().signal,
				}),
			).rejects.toThrow(/out of order/);
			expect(committed).toEqual([]);
		} finally {
			await server.stop(true);
		}
	});

	test("stages off-socket resync, discards stage if epoch rotates mid-catchup, and promotes only on hasMore=false", async () => {
		let connections = 0;
		const discarded: string[] = [];
		const promoted: string[] = [];
		const abort = new AbortController();

		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req, srv) {
				srv.upgrade(req);
				return undefined;
			},
			websocket: {
				open(ws) {
					connections++;
					// Connection 1: watermark collection (epoch1)
					// Connection 2: epoch rotated to epoch2 before stage finished -> forces discard!
					// Connection 3: watermark collection (epoch2)
					// Connection 4: catch-up page (hasMore=true) + final page (hasMore=false) -> promote!
					const currentEpoch = connections === 1 ? epoch1 : epoch2;
					ws.send(
						readyFrame({
							protocol: "invalidation-refetch",
							stateConsistency: "non-atomic",
							epoch: currentEpoch,
							sequence: "10",
							retainedAfter: "0",
							cursor: `wm_${connections}`,
						}),
					);
				},
				message(ws) {
					ws.send(
						JSON.stringify({
							type: "events",
							data: [eventPayload("11", epoch2)],
							cursor: "stage_mid",
							hasMore: true,
						}),
					);
					ws.send(
						JSON.stringify({
							type: "events",
							data: [eventPayload("12", epoch2)],
							cursor: "stage_final",
							hasMore: false,
						}),
					);
				},
			},
		});

		try {
			await streamEvents({
				url: `ws://127.0.0.1:${server.port}/events/stream`,
				apiKey: "kz_key_test",
				loadCursor: async () => undefined,
				stageSnapshot: async (wm) => ({
					apply: async (batch, publish) => {
						if (publish) {
							promoted.push(`${wm.epoch}:${batch.cursor}`);
							setTimeout(() => abort.abort(), 5);
						}
					},
					discard: async () => {
						discarded.push(wm.epoch);
					},
				}),
				handle: async () => {},
				signal: abort.signal,
			});

			expect(discarded).toEqual([epoch1]);
			expect(promoted).toEqual([`${epoch2}:stage_final`]);
		} finally {
			await server.stop(true);
		}
	});
});
