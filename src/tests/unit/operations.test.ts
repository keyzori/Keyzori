import { Database } from "../../core/database/Database";
import { HttpError } from "../../core/http/HttpError";
import { expect, mock, spyOn, test } from "bun:test";
import { createApp } from "../../app";
import { ServerServices } from "../../core/ServerServices";
import { Config } from "../../core/config/Config";
import { version } from "../../version";
import { KeyGenerator } from "../../core/security/KeyGenerator";
import { SecretHasher } from "../../core/security/SecretHasher";
import { settingsDefaults } from "../../plugins/settings/defaults";
import { HealthService } from "../../plugins/health/HealthService";
import {
	Metrics,
	type OperationalGauge,
} from "../../core/observability/Metrics";
import { Logger } from "../../core/observability/Logger";
import { MigrationError } from "../../core/database/MigrationService";

test("readiness and diagnostics coalesce a slow probe and phase changes bypass cached readiness", async () => {
	const pending = Promise.withResolvers<boolean>();
	const postgres = mock(() => pending.promise);
	const redis = mock(async () => true);
	const tracker = { draining: false, active: 2 };
	const health = new HealthService(
		{ ping: postgres },
		{ ping: redis },
		tracker,
		new Metrics(),
		"fixture",
		{ cacheMs: 5, timeoutMs: 1000 },
	);
	health.setPhase("schema");
	const first = health.status();
	await Bun.sleep(10);
	const diagnostics = health.diagnostics();
	const rest = Array.from({ length: 20 }, () => health.status());
	expect(postgres).toHaveBeenCalledTimes(1);
	expect(redis).toHaveBeenCalledTimes(1);
	pending.resolve(true);
	expect((await first).healthy).toBe(false);
	expect((await diagnostics).phase).toBe("schema");
	await Promise.all(rest);
	health.setPhase("serving");
	expect((await health.status()).healthy).toBe(true);
	tracker.draining = true;
	expect((await health.status()).healthy).toBe(false);
	expect((await health.diagnostics()).phase).toBe("draining");
});

test("health probe deadlines expose redacted useful causes and recover on a later probe", async () => {
	const secret = "postgres://private:DO_NOT_LOG@localhost/private";
	const postgres = mock(async (): Promise<boolean> => {
		throw new Error(secret, { cause: { code: "28P01", detail: secret } });
	});
	const redis = mock(() => new Promise<boolean>(() => {}));
	const health = new HealthService(
		{ ping: postgres },
		{ ping: redis },
		{ draining: false, active: 0 },
		new Metrics(),
		"fixture",
		{ cacheMs: 0, timeoutMs: 20 },
	);
	health.setPhase("serving");
	const result = await health.diagnostics();
	expect(result.healthy).toBe(false);
	expect(result.checks.postgresql.cause).toBe("SQLSTATE_28P01");
	expect(result.checks.redis.cause).toBe("TIMEOUT");
	expect(JSON.stringify(result)).not.toContain("DO_NOT_LOG");
	postgres.mockImplementation(async () => true);
	redis.mockImplementation(async () => true);
	expect((await health.status()).healthy).toBe(true);
});

test("operational metrics have fixed names and reject non-finite or unbounded labels", () => {
	const metrics = new Metrics();
	metrics.setGauge("keyzori_streams_active", 2);
	metrics.setGauge("keyzori_stream_queue_bytes", 2048);
	metrics.setGauge("keyzori_event_publication_lag_seconds", 5);
	metrics.retention("accepted_usage", 10, 4096);
	expect(metrics.text()).toContain("keyzori_streams_active 2\n");
	expect(metrics.text()).toContain("keyzori_stream_queue_bytes 2048\n");
	expect(() => metrics.setGauge("keyzori_streams_active", Infinity)).toThrow();
	expect(() => metrics.setGauge("keyzori_streams_active", -1)).toThrow();
	expect(() =>
		metrics.setGauge('attacker{credential="secret"}' as OperationalGauge, 1),
	).toThrow();
	expect(metrics.text()).not.toContain("secret");
});

test("operational logs do not serialize arbitrary error messages or unapproved causes", () => {
	const logs = spyOn(console, "log").mockImplementation(() => {});
	try {
		new Logger().write("error", "fixture.failed", {
			cause: "SECRET_CREDENTIAL",
		});
		new Logger().write("error", "fixture.failed", {
			cause: Logger.cause(
				new Error("SECRET_CREDENTIAL", { cause: { code: "42P01" } }),
			),
		});
		expect(JSON.stringify(logs.mock.calls)).not.toContain("SECRET_CREDENTIAL");
		expect(JSON.stringify(logs.mock.calls)).toContain("SQLSTATE_42P01");
		expect(JSON.stringify(logs.mock.calls)).toContain("UNEXPECTED_ERROR");
		expect(
			Logger.cause(
				new MigrationError("SCHEMA_INCOMPATIBLE", "SECRET_CREDENTIAL"),
			),
		).toBe("SCHEMA_INCOMPATIBLE");
	} finally {
		logs.mockRestore();
	}
});

test("database probe diagnostics keep a safe cause across 503 normalisation", async () => {
	const database = new Database("postgres://localhost/unused");
	const reserve = spyOn(database.client, "reserve").mockRejectedValue(
		new Error("private driver details", { cause: { errno: "53300" } }),
	);
	try {
		const health = new HealthService(
			database,
			{ ping: async () => true },
			{ draining: false, active: 0 },
			new Metrics(),
			"fixture",
			{ cacheMs: 0, timeoutMs: 100 },
		);
		health.setPhase("serving");
		expect((await health.diagnostics()).checks.postgresql.cause).toBe(
			"DATABASE_CAPACITY",
		);
		expect(JSON.stringify(await health.status())).not.toContain(
			"DATABASE_CAPACITY",
		);
		await expect(database.ping()).rejects.toMatchObject({
			status: 503,
			code: "SERVICE_UNAVAILABLE",
		});
		expect(
			await database.ping().catch((error: HttpError) => error.response()),
		).toEqual(new HttpError("SERVICE_UNAVAILABLE").response());
	} finally {
		reserve.mockRestore();
		await database.close();
	}
});

test("POST /validate authenticates once, charges validateRequestsPerMinute once, and isolates budgets", async () => {
	const master = new KeyGenerator().master();
	const services = new ServerServices(
		new Config({
			KZ_DATABASE_URL: "postgresql://fixture:fixture@127.0.0.1:1/keyzori",
			KZ_REDIS_URL: "redis://127.0.0.1:1",
			KZ_MASTER_KEY: master,
			KZ_LOG_LEVEL: "error",
			KZ_TRUSTED_PROXIES: "127.0.0.1",
			KZ_CLIENT_IP_HEADERS: "x-forwarded-for",
		}),
		undefined,
		{ isolatePublication: true },
	);
	const bucket = (name: string) => `kz:rate:${new SecretHasher().hash(name)}`;
	const hits = new Map<string, number>();
	let forceLimiterOutage = false;
	const redis = spyOn(services.redis, "send").mockImplementation(
		async (command, args) => {
			if (command === "PING") return "PONG";
			if (forceLimiterOutage) throw new Error("Redis unavailable");
			const key = args[2];
			if (!key) throw new Error("Missing rate bucket");
			const count = (hits.get(key) ?? 0) + 1;
			hits.set(key, count);
			return [count, 60000];
		},
	);
	const authenticate = spyOn(services.auth, "authenticate");
	const ip = spyOn(services.ip, "resolve").mockImplementation(
		async (peer, headers) =>
			headers.get("x-forwarded-for") ?? peer ?? "127.0.0.1",
	);
	const settings = spyOn(services.settings, "read").mockResolvedValue({
		...settingsDefaults,
		rateLimitEnabled: true,
		validateRequestsPerMinute: 2,
		adminRequestsPerMinute: 1,
	});
	const validate = spyOn(services.validation, "validate").mockResolvedValue({
		data: {
			valid: false,
			code: "LICENSE_INVALID",
			reason: "License key is invalid",
			evaluatedAt: new Date().toISOString(),
			license: null,
		},
	});
	const groups = spyOn(services.groups, "read").mockResolvedValue({
		data: [],
		pageLimit: 50,
		nextCursor: null,
	});
	const app = createApp(
		services,
		services.tracker,
		services.logger,
		services.metrics,
	);
	app.listen({ hostname: "127.0.0.1", port: 0 });
	const postValidate = (credential: string | null, forwardedFor: string) =>
		fetch(new URL("/validate", app.server?.url), {
			method: "POST",
			headers: {
				...(credential ? { authorization: `Bearer ${credential}` } : {}),
				"content-type": "application/json",
				"x-forwarded-for": forwardedFor,
				"x-keyzori-client-version": version,
			},
			body: JSON.stringify({ license: "unknown" }),
		});
	try {
		for (let i = 0; i < 2; i++) {
			const ok = await postValidate(master, "203.0.113.10");
			expect(ok.status).toBe(200);
		}
		expect(authenticate).toHaveBeenCalledTimes(2);
		expect(validate).toHaveBeenCalledTimes(2);
		expect(hits.get(bucket("validate:root:root:203.0.113.10"))).toBe(2);
		expect(hits.get(bucket("root:root:203.0.113.10"))).toBeUndefined();
		expect(hits.get(bucket("peer:127.0.0.1"))).toBe(2);

		const limited = await postValidate(master, "203.0.113.10");
		expect(limited.status).toBe(429);
		expect(limited.headers.get("retry-after")).toBe("60");
		expect(await limited.json()).toMatchObject({
			error: { code: "RATE_LIMITED" },
		});
		expect(validate).toHaveBeenCalledTimes(2);

		// Admin budget for the same principal and resolved IP stays separate.
		const adminOk = await fetch(new URL("/groups", app.server?.url), {
			headers: {
				authorization: `Bearer ${master}`,
				"x-forwarded-for": "203.0.113.10",
				"x-keyzori-client-version": version,
			},
		});
		expect(adminOk.status).toBe(200);
		expect(hits.get(bucket("root:root:203.0.113.10"))).toBe(1);

		// Invalid credentials on POST /validate charge validateRequestsPerMinute.
		for (let i = 0; i < 2; i++) {
			const unauth = await postValidate(null, "203.0.113.11");
			expect(unauth.status).toBe(401);
		}
		expect(hits.get(bucket("invalid:validate:203.0.113.11"))).toBe(2);
		expect(hits.get(bucket("invalid:203.0.113.11"))).toBeUndefined();
		expect((await postValidate(null, "203.0.113.11")).status).toBe(429);

		// Limiter outage fails closed as 503.
		forceLimiterOutage = true;
		expect((await postValidate(master, "203.0.113.12")).status).toBe(503);
	} finally {
		await app.server?.stop(true);
		services.activity.stop();
		services.redis.close();
		await services.database.close();
		await services.publicationDatabase?.close();
		for (const m of [redis, authenticate, ip, settings, validate, groups])
			m.mockRestore();
	}
});
