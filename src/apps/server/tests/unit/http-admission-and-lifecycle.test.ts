import { describe, expect, spyOn, test } from "bun:test";
import { createApp } from "../../app";
import { Config } from "../../core/config/Config";
import { MigrationService } from "../../core/database/MigrationService";
import { healthcheckUrl } from "../../core/http/healthcheckUrl";
import { HttpBoundary } from "../../core/http/HttpBoundary";
import { HttpError } from "../../core/http/HttpError";
import { RequestTracker } from "../../core/http/RequestTracker";
import { Logger } from "../../core/observability/Logger";
import { Metrics } from "../../core/observability/Metrics";
import { Redis } from "../../core/redis/Redis";
import { KeyGenerator } from "../../core/security/KeyGenerator";
import { Replay } from "../../core/security/Replay";
import { ServerLifecycle, ShutdownError } from "../../core/ServerLifecycle";
import { ServerServices } from "../../core/ServerServices";
import { FailureAuditService } from "../../plugins/audits/FailureAuditService";
import { HealthService } from "../../plugins/health/HealthService";
import { settingsDefaults } from "../../plugins/settings/defaults";
import { version } from "../../version";

function testConfig() {
	return new Config({
		KZ_DATABASE_URL:
			"postgresql://user:super-secret-db-pass@127.0.0.1:5432/keyzori",
		KZ_REDIS_URL: "redis://127.0.0.1:6379",
		KZ_MASTER_KEY: new KeyGenerator().master(),
		KZ_API_HOST: "127.0.0.1",
		KZ_LOG_LEVEL: "error",
	});
}

describe("HttpBoundary streaming limits, secret/field redaction, and CLI guards", () => {
	test("rejects >1 MiB chunked streams, invalid UTF-8, bad Replay envelopes, and redacts metadata keys", async () => {
		const tracker = new RequestTracker();
		const logger = new Logger("error");
		const boundary = new HttpBoundary(tracker, logger, (_req, value) => {
			if (!value || typeof value !== "object" || !("okField" in value))
				throw new Error("Invalid response payload");
		});

		// Chunked stream without Content-Length exceeding 1 MiB aborts with 413.
		const oversized = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.enqueue(new Uint8Array(600 * 1024).fill(0x61));
			},
		});
		const bigReq = new Request("http://127.0.0.1/licenses", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: oversized,
			duplex: "half",
		} as RequestInit);
		await expect(boundary.parse(bigReq)).rejects.toMatchObject({
			status: 413,
			code: "PAYLOAD_TOO_LARGE",
		});

		// Invalid UTF-8 bytes fail with 400 INVALID_REQUEST.
		const badUtf8 = new Request("http://127.0.0.1/licenses", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: new Uint8Array([
				0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xc3, 0x28, 0x22, 0x7d,
			]),
		});
		await expect(boundary.parse(badUtf8)).rejects.toMatchObject({
			status: 400,
			code: "INVALID_REQUEST",
		});

		// Non-UUID resourceIds are filtered out; invalid Replay turns into 500 without leaking stored data.
		const validId = Bun.randomUUIDv7();
		const secretErr = new HttpError("SECRET_ALREADY_ISSUED", undefined, [
			validId,
			"kz_key_leaked_secret",
		]);
		const errJson = (await boundary.error(secretErr, badUtf8).json()) as {
			error: { resourceIds?: string[] };
		};
		expect(errJson.error.resourceIds).toEqual([validId]);

		const badReplay = boundary.error(
			new Replay({ leakedSecret: "kz_key_plain" }),
			badUtf8,
		);
		expect(badReplay.status).toBe(500);
		expect(await badReplay.text()).not.toContain("kz_key_plain");

		// Logger.cause strips connection strings/SQL text down to closed diagnostic codes.
		const driverErr = Object.assign(
			new Error(
				"password authentication failed for postgresql://admin:secret@db",
			),
			{ errno: "28P01" },
		);
		expect(Logger.cause(driverErr)).toBe("SQLSTATE_28P01");
		expect(Logger.cause(new Error("postgresql://admin:secret@db"))).toBe(
			"UNEXPECTED_ERROR",
		);
	});

	test("healthcheckUrl normalizes wildcard IPv4/IPv6 binds and prepare-restore requires explicit confirmation", async () => {
		expect(healthcheckUrl({ host: "0.0.0.0", port: 6284 })).toBe(
			"http://127.0.0.1:6284/health",
		);
		expect(healthcheckUrl({ host: "::", port: 6284 })).toBe(
			"http://[::1]:6284/health",
		);
		expect(() => healthcheckUrl({ host: "localhost", port: 6284 })).toThrow();

		const secretUrl =
			"postgresql://migrator:TopSecretPass123@127.0.0.1:5432/keyzori";
		const proc = Bun.spawn(
			[
				process.execPath,
				"--no-env-file",
				"src/apps/server/main.ts",
				"prepare-restore",
			],
			{
				env: {
					PATH: Bun.env.PATH,
					SystemRoot: Bun.env.SystemRoot,
					KZ_MIGRATION_DATABASE_URL: secretUrl,
				},
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const stderr = await new Response(proc.stderr).text();
		expect(await proc.exited).toBe(1);
		expect(stderr).not.toContain("TopSecretPass123");
		expect(JSON.parse(stderr.trim())).toMatchObject({
			event: "command.failed",
			command: "prepare-restore",
			phase: "configuration",
		});
	});
});

describe("Admission lane reservation, disconnect tracking, HealthService, and Redis pipelining", () => {
	test("runtime saturation preserves control-plane slots and disconnected clients hold slots until handler completion", async () => {
		const config = testConfig();
		const services = new ServerServices(config, "kz:unit", {
			maxInFlight: 3,
			poolSize: 2,
		});
		// maxInFlight=3 -> controlReserve=1 -> runtimeLimit=2.
		spyOn(services.redis, "send").mockResolvedValue([1, 60000]);
		spyOn(services.settings, "read").mockResolvedValue(
			structuredClone(settingsDefaults),
		);
		const hold = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		let enteredCount = 0;
		spyOn(services.validation, "validate").mockImplementation(async () => {
			if (++enteredCount === 2) entered.resolve();
			await hold.promise;
			return {
				data: {
					valid: false,
					code: "LICENSE_INVALID",
					reason: "Invalid",
					evaluatedAt: new Date().toISOString(),
					license: null,
				},
			};
		});

		const app = createApp(
			services,
			services.tracker,
			services.logger,
			services.metrics,
		);
		app.listen({ hostname: "127.0.0.1", port: 0 });
		try {
			const origin = app.server!.url;
			const headers = {
				Authorization: `Bearer ${config.masterKey}`,
				"Content-Type": "application/json",
				"X-Keyzori-Client-Version": version,
			};
			const abortFirst = new AbortController();
			const first = fetch(new URL("/validate", origin), {
				method: "POST",
				headers,
				body: JSON.stringify({ license: "KZ-TEST" }),
				signal: abortFirst.signal,
			}).catch(() => undefined);
			const second = fetch(new URL("/validate", origin), {
				method: "POST",
				headers,
				body: JSON.stringify({ license: "KZ-TEST" }),
			});
			await entered.promise;

			// Aborting the HTTP client must NOT release its server admission slot while handler is still running.
			abortFirst.abort();
			await Bun.sleep(15);
			expect(services.tracker.active).toBe(2);

			// Runtime lane is saturated (2/2) -> 3rd runtime request is rejected with 503.
			const thirdRuntime = await fetch(new URL("/validate", origin), {
				method: "POST",
				headers,
				body: JSON.stringify({ license: "KZ-TEST" }),
			});
			expect(thirdRuntime.status).toBe(503);

			// Control-plane route (/settings) and static /live still succeed!
			const live = await fetch(new URL("/live", origin));
			expect(live.status).toBe(200);
			const control = await fetch(new URL("/settings", origin), { headers });
			expect(control.status).toBe(200);

			hold.resolve();
			await Promise.all([first, second]);
			expect(services.tracker.active).toBe(0);
			expect(services.metrics.text()).toContain('status="499"');
		} finally {
			await app.stop(true);
		}
	});

	test("HealthService coalesces slow probes without short-deadline cancellation and FailureAuditService fails closed", async () => {
		let pings = 0;
		const gate = Promise.withResolvers<boolean>();
		const health = new HealthService(
			{
				ping: async () => {
					pings++;
					return gate.promise;
				},
			},
			{ ping: async () => false },
			{ draining: false, active: 0 },
			new Metrics(),
			version,
			{ cacheMs: 1000, timeoutMs: 1000 },
		);
		health.setPhase("serving");

		const shortWaiter = expect(
			health.diagnostics(Date.now() + 15),
		).rejects.toMatchObject({ status: 503 });
		const normalA = health.status();
		const normalB = health.diagnostics();

		await shortWaiter;
		gate.resolve(true);
		const [publicView, adminView] = await Promise.all([normalA, normalB]);
		expect(pings).toBe(1);
		expect("cause" in publicView).toBe(false);
		expect(publicView.healthy).toBe(false);
		expect(adminView.checks.redis.cause).toBe("DEPENDENCY_UNAVAILABLE");

		// FailureAuditService must fail closed (503) on any Redis reply other than 0 or UUIDv7.
		const failureAudit = new FailureAuditService(
			{
				transaction: async () => {
					throw new Error("must not touch DB on corrupt Redis reply");
				},
			},
			{ send: async () => "corrupt-reply" },
			{ recordOnce: async () => true },
			{
				emit: async () => {
					throw new Error("unused");
				},
			},
			{ read: async () => structuredClone(settingsDefaults) },
		);
		await expect(
			failureAudit.record("LICENSE_INVALID", undefined, {
				requestId: Bun.randomUUIDv7(),
				clientIp: "127.0.0.1",
			}),
		).rejects.toMatchObject({ status: 503 });
	});

	test("Redis pipeline preserves wire-slot backpressure and framing after caller deadline expiry", async () => {
		const hello = "*2\r\n$5\r\nHELLO\r\n$1\r\n3\r\n";
		const ping = "*1\r\n$4\r\nPING\r\n";
		const twoQueued = Promise.withResolvers<void>();
		let commands = 0;
		let flush = () => {};

		const listener = Bun.listen<{ buffered: string }>({
			hostname: "127.0.0.1",
			port: 0,
			socket: {
				open(socket) {
					socket.data = { buffered: "" };
				},
				data(socket, bytes) {
					socket.data.buffered += bytes.toString();
					while (socket.data.buffered) {
						const frame = [hello, ping].find((f) =>
							socket.data.buffered.startsWith(f),
						);
						if (!frame) return;
						socket.data.buffered = socket.data.buffered.slice(frame.length);
						if (frame === hello) {
							socket.write("%1\r\n+proto\r\n:3\r\n");
						} else if (++commands === 2) {
							flush = () => {
								socket.write("+PONG\r\n+PONG\r\n");
							};
							twoQueued.resolve();
						} else if (commands > 2) {
							socket.write("+PONG\r\n");
						}
					}
				},
			},
		});

		const redis = new Redis(`redis://127.0.0.1:${listener.port}`, 1500, 2);
		try {
			await redis.connect();
			const short = expect(redis.ping(Date.now() + 25)).rejects.toMatchObject({
				code: "TIMEOUT",
			});
			const normal = redis.ping();
			await Promise.all([twoQueued.promise, short]);

			// Timed-out wire command still occupies 1 of 2 maxPending slots until Redis replies.
			await expect(redis.ping()).rejects.toMatchObject({
				code: "REDIS_CAPACITY",
			});

			flush();
			expect(await normal).toBe(true);
			expect(await redis.ping()).toBe(true);
			expect(commands).toBe(3);
		} finally {
			redis.close();
			listener.stop(true);
		}
	});
});

describe("ServerLifecycle startup fencing and shutdown drain barriers", () => {
	test("stop() mid-bootstrap prevents listen() and joins in-flight schema work before closing pools", async () => {
		const lifecycle = new ServerLifecycle(testConfig(), {
			graceMs: 500,
			totalMs: 1000,
		});
		const verifyEntered = Promise.withResolvers<void>();
		const verifyRelease = Promise.withResolvers<void>();
		let closedBeforeVerifyDone = false;
		let verifyDone = false;

		const verifySpy = spyOn(
			MigrationService.prototype,
			"verifyRuntime",
		).mockImplementation(async () => {
			verifyEntered.resolve();
			await verifyRelease.promise;
			verifyDone = true;
			return { migrations: 5, fingerprint: "ok" };
		});
		const listenSpy = spyOn(lifecycle.app, "listen");
		spyOn(lifecycle.services.database, "close").mockImplementation(async () => {
			if (!verifyDone) closedBeforeVerifyDone = true;
		});
		spyOn(lifecycle.services.publicationDatabase!, "close").mockResolvedValue();
		spyOn(lifecycle.services.redis, "close").mockImplementation(() => {});

		try {
			const starting = lifecycle.start();
			await verifyEntered.promise;
			const stopping = lifecycle.stop();
			verifyRelease.resolve();

			await expect(starting).rejects.toThrow("Startup interrupted");
			await stopping;
			expect(listenSpy).not.toHaveBeenCalled();
			expect(closedBeforeVerifyDone).toBe(false);
		} finally {
			verifySpy.mockRestore();
		}
	});

	test("enforces grace deadline with FORCED_SHUTDOWN and executes every final closer even when one fails", async () => {
		const lifecycle = new ServerLifecycle(testConfig(), {
			graceMs: 30,
			totalMs: 250,
		});
		// Simulate an active request stuck past graceMs.
		lifecycle.services.tracker.active = 1;
		let pubClosed = false;
		spyOn(lifecycle.services.redis, "close").mockImplementation(() => {
			throw new Error("redis close boom");
		});
		spyOn(lifecycle.services.database, "close").mockResolvedValue();
		spyOn(lifecycle.services.publicationDatabase!, "close").mockImplementation(
			async () => {
				pubClosed = true;
			},
		);

		await expect(lifecycle.stop()).rejects.toBeInstanceOf(ShutdownError);
		expect(pubClosed).toBe(true);
	});
});
