import { createApp } from "../app";
import { ServerServices, type ServerServiceOptions } from "./ServerServices";
import { MigrationService } from "./database/MigrationService";
import { MaintenanceService } from "./MaintenanceService";
import { HttpError } from "./http/HttpError";
import { Logger } from "./observability/Logger";
import { observeActivity } from "./observability/observeActivity";
import type { Config } from "./config/Config";

const activityBatchSize = 250;
const activityBatchesPerTick = 4;

class BackgroundPass {
	readonly active = new Set<Promise<void>>();
	nextAttemptAt = 0;
	failures = 0;
	async drain() {
		const results = await Promise.allSettled(this.active);
		for (const result of results)
			if (result.status === "rejected") throw result.reason;
	}
}

class StartupInterrupted extends Error {
	constructor() {
		super("Startup interrupted");
	}
}

export class ShutdownError extends Error {
	constructor(
		readonly code: "FORCED_SHUTDOWN" | "SHUTDOWN_FAILED",
		cause?: unknown,
	) {
		super(code, { cause });
		this.name = "ShutdownError";
	}
}

export class ServerLifecycle {
	readonly services;
	readonly app;
	private cron?: Bun.CronJob;
	private dispatchTimer?: ReturnType<typeof setInterval>;
	private readonly publication = new BackgroundPass();
	private readonly retention = new BackgroundPass();
	private readonly delivery = new BackgroundPass();
	private readonly observations = new BackgroundPass();
	private readonly webhookObservations = new BackgroundPass();
	private maintenancePass?: Promise<void>;
	private closing?: Promise<void>;
	private boot?: Promise<void>;
	private started?: Promise<void>;
	private startupFailedBeforeStop = false;
	startupPhase:
		| "configuration"
		| "schema"
		| "dependencies"
		| "publication"
		| "listen"
		| "scheduler" = "configuration";
	constructor(
		private readonly config: Config,
		private readonly shutdownBudget = { graceMs: 25000, totalMs: 29000 },
		serviceOptions: Omit<ServerServiceOptions, "isolatePublication"> = {},
	) {
		if (
			!Number.isSafeInteger(shutdownBudget.graceMs) ||
			!Number.isSafeInteger(shutdownBudget.totalMs) ||
			shutdownBudget.graceMs < 1 ||
			shutdownBudget.totalMs <= shutdownBudget.graceMs ||
			shutdownBudget.totalMs > 29000
		)
			throw new Error("Invalid shutdown budgets");
		this.services = new ServerServices(config, undefined, {
			...serviceOptions,
			isolatePublication: true,
		});
		this.app = createApp(
			this.services,
			this.services.tracker,
			this.services.logger,
			this.services.metrics,
		);
	}
	start() {
		if (this.closing) return Promise.reject(new StartupInterrupted());
		if (this.started) return this.started;
		// Drain joins the raw bootstrap. The public failure handler can therefore
		// await cleanup without ever waiting for its own promise.
		this.boot = Promise.resolve().then(() => this.bootstrap());
		this.started = this.boot.catch(async (error: unknown) => {
			if (!this.closing) {
				this.startupFailedBeforeStop = true;
				this.services.health.setPhase("failed", error);
			}
			await this.stop().catch(() => { }); // drain reports cleanup failures independently
			throw error;
		});
		return this.started;
	}
	private fence() {
		if (this.services.tracker.draining) throw new StartupInterrupted();
	}
	private async bootstrap() {
		const service = this.services;
		this.fence();
		this.startupPhase = "schema";
		service.health.setPhase("schema");
		await new MigrationService(service.database).verifyRuntime();
		this.fence();
		this.startupPhase = "dependencies";
		service.health.setPhase("dependencies");
		await service.redis.connect();
		this.fence();
		if (!(await service.database.ping()))
			throw new HttpError("SERVICE_UNAVAILABLE");
		this.fence();
		if (!(await service.redis.ping()))
			throw new HttpError("SERVICE_UNAVAILABLE");
		this.fence();
		this.startupPhase = "publication";
		service.health.setPhase("publication");
		await service.activity.publish();
		this.fence();
		this.startupPhase = "listen";
		this.app.listen({ hostname: this.config.host, port: this.config.port });
		this.startupPhase = "scheduler";
		const maintenance = new MaintenanceService(
			service.database,
			service.meters,
			service.settings,
			service.logger,
			{},
			service.metrics,
		);
		this.cron = Bun.cron(
			"* * * * *",
			() => {
				if (this.maintenancePass || service.tracker.draining) return;
				this.maintenancePass = this.maintain(maintenance).finally(() => {
					this.maintenancePass = undefined;
				});
				return this.maintenancePass.catch((error) =>
					service.logger.write("error", "maintenance.failed", {
						phase: "maintenance",
						cause: Logger.cause(error),
					}),
				);
			},
			{ tz: "UTC" },
		);
		this.dispatchTimer = setInterval(() => {
			this.dispatch();
		}, 1000);
		service.health.setPhase("serving");
		service.logger.write("info", "server.started");
	}
	private async maintain(maintenance: Pick<MaintenanceService, "runOnce">) {
		if (this.services.tracker.draining) return;
		await maintenance.runOnce(undefined, () => this.services.tracker.draining);
	}
	private async activityBatches(batch: (deadline: number) => Promise<number>) {
		const deadline = Date.now() + 750;
		for (let i = 0; i < activityBatchesPerTick; i++) {
			if (this.services.tracker.draining || Date.now() >= deadline) return;
			if ((await batch(deadline)) < activityBatchSize) return;
			if (i + 1 < activityBatchesPerTick) await Bun.sleep(25);
		}
	}
	private dispatch() {
		if (this.services.tracker.draining) return;
		this.background("publication", this.publication, () =>
			this.activityBatches((deadline) =>
				this.services.activity.publish(activityBatchSize, deadline),
			),
		);
		this.background(
			"retention",
			this.retention,
			async () => {
				const { eventRetentionDays } = await this.services.settings.read(
					undefined,
					Date.now() + 1000,
				);
				if (eventRetentionDays === null) return;
				const retentionMs = eventRetentionDays * 86400000;
				await this.activityBatches(async (deadlineAt) => {
					const { removed } = await this.services.activity.prune({
						retentionMs,
						limit: activityBatchSize,
						deadlineAt,
					});
					return removed;
				});
			},
			10000,
		);
		if (this.services.dispatcher.canStartPass)
			this.background(
				"delivery",
				this.delivery,
				() => this.services.dispatcher.runOnce(),
				0,
				this.services.dispatcher.concurrency,
			);
		this.background(
			"observability",
			this.observations,
			async () => {
				const deadline = Date.now() + 1000;
				const { eventRetentionDays } = await this.services.settings.read(
					undefined,
					deadline,
				);
				await observeActivity(
					this.services.activity,
					this.services.metrics,
					deadline,
					eventRetentionDays === null
						? undefined
						: eventRetentionDays * 86400000,
				);
			},
			10000,
		);
		this.background(
			"webhook_observation",
			this.webhookObservations,
			() => this.services.webhookQueue.observe(Date.now() + 1000),
			10000,
		);
	}
	private background(
		phase:
			| "publication"
			| "retention"
			| "delivery"
			| "observability"
			| "webhook_observation",
		state: BackgroundPass,
		work: () => Promise<unknown>,
		intervalMs = 0,
		maxActive = 1,
	) {
		if (
			state.active.size >= maxActive ||
			performance.now() < state.nextAttemptAt
		)
			return;
		const failuresAtStart = state.failures;
		const pass = (async () => {
			try {
				await Promise.resolve();
				if (this.services.tracker.draining) return;
				await work();
				// Another pass may have entered backoff while this one was running.
				if (state.failures !== failuresAtStart) return;
				if (state.failures)
					this.services.logger.write("info", "background.recovered", { phase });
				state.failures = 0;
				state.nextAttemptAt = performance.now() + intervalMs;
			} catch (error) {
				state.failures = Math.min(state.failures + 1, 6);
				// Retry and diagnostics share a capped backoff, independently per job.
				state.nextAttemptAt =
					performance.now() + Math.min(1000 * 2 ** state.failures, 30000);
				this.services.logger.write("error", "background.failed", {
					phase,
					code: "BACKGROUND_RETRY_SCHEDULED",
					cause: Logger.cause(error),
				});
				throw error;
			}
		})().finally(() => state.active.delete(pass));
		state.active.add(pass);
		// The scheduler logs and retries, but a drain joining this pass must see its failure.
		void pass.catch(() => { });
	}
	stop() {
		if (!this.closing) {
			const started = performance.now();
			this.services.tracker.draining = true;
			this.services.health.setPhase("draining");
			this.closing = Promise.resolve().then(() => this.drain(started));
		}
		return this.closing;
	}
	private async drain(started: number) {
		const service = this.services;
		const failures: unknown[] = [];
		const attempt = async (phase: string, work: () => unknown) => {
			try {
				await work();
			} catch (error) {
				failures.push(error);
				service.logger.write("error", "server.shutdown.failed", {
					phase,
					cause: Logger.cause(error),
				});
			}
		};
		clearInterval(this.dispatchTimer);
		const graceUntil = started + this.shutdownBudget.graceMs;
		const graceful = Promise.all([
			attempt("scheduler", () => this.cron?.stop()),
			attempt("delivery_stop", () => service.dispatcher.stop()),
			attempt("stream_stop", () => service.activity.stop()),
			attempt("listener", () => this.app.server?.stop(false)),
			attempt("requests", () => this.drainRequests(graceUntil)),
			attempt("startup", () =>
				this.boot?.catch((error: unknown) => {
					// A signal during a genuine startup failure must not turn it into a
					// clean exit. An already reported primary failure or our own fence is expected.
					if (
						!this.startupFailedBeforeStop &&
						!(error instanceof StartupInterrupted)
					)
						throw error;
				}),
			),
			attempt("streams", () => service.activity.drain()),
			attempt("delivery", () => service.dispatcher.drain()),
			attempt("publication", () => this.publication.drain()),
			attempt("retention", () => this.retention.drain()),
			attempt("dispatch", () => this.delivery.drain()),
			attempt("observation", () => this.observations.drain()),
			attempt("webhook_observation", () => this.webhookObservations.drain()),
			attempt("maintenance", () => this.maintenancePass),
		]);
		const drained = await this.until(graceful, graceUntil);
		if (!drained)
			service.logger.write("error", "server.shutdown.deadline", {
				code: "DRAIN_DEADLINE_EXCEEDED",
			});
		// Attempt every final closer even if another throws synchronously or stalls.
		const closed = await this.until(
			Promise.all([
				attempt("listener_close", () => this.app.server?.stop(true)),
				attempt("redis_close", () => service.redis.close()),
				attempt("postgresql_close", () => service.database.close()),
				attempt("publication_postgresql_close", () =>
					service.publicationDatabase?.close(),
				),
			]),
			started + this.shutdownBudget.totalMs,
		);
		const code = failures.length
			? "SHUTDOWN_FAILED"
			: !drained || !closed
				? "FORCED_SHUTDOWN"
				: "DRAINED";
		service.logger.write(
			code === "DRAINED" ? "info" : "error",
			"server.stopped",
			{ code },
		);
		if (code !== "DRAINED") throw new ShutdownError(code, failures[0]);
	}
	private async drainRequests(deadline: number) {
		// Native stop(false) can resolve on disconnect while its JS handler
		// still owns a transaction. Sample only during shutdown, for the
		// same finite grace period as the native listener and workers.
		while (this.services.tracker.active > 0) {
			const remaining = deadline - performance.now();
			if (remaining <= 0) return;
			await Bun.sleep(Math.min(20, Math.ceil(remaining)));
		}
	}
	private async until(work: Promise<unknown>, deadline: number) {
		const remaining = deadline - performance.now();
		if (remaining <= 0) return false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				work.then(() => performance.now() <= deadline),
				new Promise<boolean>((resolve) => {
					timer = setTimeout(() => resolve(false), Math.ceil(remaining));
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
	}
}
