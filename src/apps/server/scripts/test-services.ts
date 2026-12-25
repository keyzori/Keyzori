import { command, ownedCommand, signalOwned } from "./command";

const postgresImages = {
	"17": "postgres:17.12@sha256:0d938e975177bef9f1f61f3f9dbcf2e0aa0a139568f66d3415ed8892eb97f6ac",
	"18": "postgres:18.7@sha256:2ea8630df176ad090ec92136dee850397c5af8781e4bcf2e4162593691c61bbc",
};

type FixtureState = { databaseUrl: string; redisUrl: string };
type FixtureOptions = {
	execute?: typeof command;
	startupTimeoutMs?: number;
	cleanupTimeoutMs?: number;
	probeDelayMs?: number;
};

async function settled<T>(promises: Promise<T>[]) {
	const results = await Promise.allSettled(promises);
	const errors = results.filter((result) => result.status === "rejected");
	if (errors.length)
		throw new AggregateError(
			errors.map((result) => result.reason),
			"Fixture commands failed",
		);
	return results.flatMap((result) =>
		result.status === "fulfilled" ? [result.value] : [],
	);
}

/** Every invocation owns unique containers; no shared mutable fixture-state file exists. */
export class TestServices {
	private readonly runId = Bun.randomUUIDv7();
	private readonly postgres = `keyzori-test-pg-${this.runId}`;
	private readonly redis = `keyzori-test-redis-${this.runId}`;
	private readonly password = Buffer.from(
		crypto.getRandomValues(new Uint8Array(24)),
	).toString("hex");
	private readonly env = { ...Bun.env, POSTGRES_PASSWORD: this.password };
	private readonly cancellation = new AbortController();
	private startup: Promise<FixtureState> | undefined;
	private stopping: Promise<void> | undefined;
	constructor(private readonly options: FixtureOptions = {}) {}
	private docker(args: string[], signal: AbortSignal, allowFailure = false) {
		return (this.options.execute ?? command)(["docker", ...args], {
			env: this.env,
			allowFailure,
			signal,
			timeoutMs: 60000,
		});
	}
	async start(signal?: AbortSignal) {
		if (this.stopping) throw new Error("Fixture run is already stopping");
		this.startup ??= this.launch(
			AbortSignal.any([
				this.cancellation.signal,
				AbortSignal.timeout(this.options.startupTimeoutMs ?? 90000),
				...(signal ? [signal] : []),
			]),
		);
		try {
			return await this.startup;
		} catch (error) {
			try {
				await this.stop();
			} catch (cleanup) {
				throw new AggregateError(
					[error, cleanup],
					"Fixture startup and cleanup failed",
					{ cause: cleanup },
				);
			}
			throw error;
		}
	}
	private async launch(signal: AbortSignal): Promise<FixtureState> {
		signal.throwIfAborted();
		const major = Bun.env.KZ_TEST_POSTGRES_MAJOR ?? "18";
		if (major !== "17" && major !== "18")
			throw new Error("KZ_TEST_POSTGRES_MAJOR must be 17 or 18");
		await this.docker(
			[
				"run",
				"-d",
				"--name",
				this.postgres,
				"--label",
				`dev.keyzori.test-run=${this.runId}`,
				"-e",
				"POSTGRES_PASSWORD",
				"-e",
				"POSTGRES_DB=keyzori",
				"-p",
				"127.0.0.1::5432",
				postgresImages[major],
			],
			signal,
		);
		signal.throwIfAborted();
		await this.docker(
			[
				"run",
				"-d",
				"--name",
				this.redis,
				"--label",
				`dev.keyzori.test-run=${this.runId}`,
				"-p",
				"127.0.0.1::6379",
				"redis:8.2.11@sha256:b0b01167ff47bc3868e56a967895a26be4230891a1f42a78ab61cdd227accc8d",
				"redis-server",
				"--save",
				"",
				"--appendonly",
				"no",
			],
			signal,
		);
		const [pg, redis] = await settled([
			this.docker(["port", this.postgres, "5432/tcp"], signal),
			this.docker(["port", this.redis, "6379/tcp"], signal),
		]);
		const pgPort = pg?.output.split(":").at(-1);
		const redisPort = redis?.output.split(":").at(-1);
		if (
			!pgPort ||
			!redisPort ||
			!/^\d+$/.test(pgPort) ||
			!/^\d+$/.test(redisPort)
		)
			throw new Error("Fixture ports unavailable");
		for (;;) {
			signal.throwIfAborted();
			const probes = await settled([
				this.docker(
					// The initialization server accepts Unix sockets before the final
					// TCP server is ready. Probe the same transport the tests will use.
					[
						"exec",
						this.postgres,
						"pg_isready",
						"-h",
						"127.0.0.1",
						"-p",
						"5432",
						"-d",
						"keyzori",
						"-U",
						"postgres",
					],
					signal,
					true,
				),
				this.docker(["exec", this.redis, "redis-cli", "PING"], signal, true),
			]);
			if (probes.every((probe) => probe.code === 0)) {
				signal.throwIfAborted();
				return {
					databaseUrl: `postgresql://postgres:${this.password}@127.0.0.1:${pgPort}/keyzori`,
					redisUrl: `redis://127.0.0.1:${redisPort}`,
				};
			}
			await Bun.sleep(this.options.probeDelayMs ?? 250);
		}
	}
	stop() {
		this.cancellation.abort(new Error("Fixture run interrupted"));
		this.stopping ??= this.cleanup();
		return this.stopping;
	}
	private async cleanup() {
		// The cleanup deadline includes startup cancellation. Reserve time to inspect
		// owned IDs even if a Docker command never acknowledges its interruption.
		const budget = this.options.cleanupTimeoutMs ?? 20000;
		const signal = AbortSignal.timeout(budget);
		let barrier: ReturnType<typeof setTimeout> | undefined;
		let startupStuck = false;
		try {
			await Promise.race([
				this.startup?.catch(() => {}),
				new Promise<void>((resolve) => {
					barrier = setTimeout(
						() => {
							startupStuck = true;
							resolve();
						},
						Math.max(1, Math.min(3000, Math.floor(budget / 2))),
					);
				}),
			]);
		} finally {
			clearTimeout(barrier);
		}
		const results = await Promise.allSettled([
			...[this.postgres, this.redis].map(async (name) => {
				if (!/^keyzori-test-(pg|redis)-[0-9a-f-]{36}$/.test(name))
					throw new Error("Invalid fixture container name");
				const listed = await this.docker(
					["ps", "-a", "--filter", `name=^/${name}$`, "--format", "{{.Names}}"],
					signal,
				);
				if (!listed.output) return;
				if (listed.output !== name)
					throw new Error("Unexpected fixture container identity");
				const inspected = await this.docker(
					[
						"inspect",
						"--format",
						'{{.Id}} {{index .Config.Labels "dev.keyzori.test-run"}}',
						name,
					],
					signal,
				);
				const [id, owner] = inspected.output.split(" ");
				if (owner !== this.runId || !id || !/^[a-f0-9]{64}$/.test(id))
					throw new Error(
						"Refusing to remove a container owned by another run",
					);
				// Remove the inspected immutable ID, never a replaceable container name.
				await this.docker(["rm", "-f", "--volumes", id], signal);
			}),
			this.cleanupRuntime(signal),
		]);
		const failures: unknown[] = results
			.filter((result) => result.status === "rejected")
			.map((result) => result.reason);
		if (startupStuck)
			failures.push(
				new Error(
					"Fixture startup did not acknowledge cancellation before cleanup",
				),
			);
		if (failures.length)
			throw new AggregateError(
				failures,
				`Fixture cleanup failed for run ${this.runId}`,
			);
	}
	private async cleanupRuntime(signal: AbortSignal) {
		const failures: unknown[] = [];
		for (const kind of ["container", "network"] as const) {
			try {
				const listed = await this.docker(
					[
						...(kind === "container" ? ["ps", "-a"] : ["network", "ls"]),
						"--filter",
						`label=dev.keyzori.test-run=${this.runId}`,
						"--format",
						kind === "container" ? "{{.Names}}" : "{{.Name}}",
					],
					signal,
				);
				const names = listed.output
					.split("\n")
					.filter((name) => /^keyzori-(tls|smoke)-[0-9a-f-]{36}$/.test(name));
				const results = await Promise.allSettled(
					names.map(async (name) => {
						const inspected = await this.docker(
							[
								...(kind === "network" ? ["network"] : []),
								"inspect",
								"--format",
								kind === "container"
									? '{{.Id}} {{index .Config.Labels "dev.keyzori.test-run"}}'
									: '{{.Id}} {{index .Labels "dev.keyzori.test-run"}}',
								name,
							],
							signal,
						);
						const [id, owner] = inspected.output.split(" ");
						if (owner !== this.runId || !id || !/^[a-f0-9]{64}$/.test(id))
							throw new Error("Refusing foreign runtime fixture cleanup");
						await this.docker(
							kind === "container"
								? ["rm", "-f", "--volumes", id]
								: ["network", "rm", id],
							signal,
						);
					}),
				);
				for (const result of results)
					if (result.status === "rejected") failures.push(result.reason);
			} catch (error) {
				failures.push(error);
			}
		}
		if (failures.length)
			throw new AggregateError(
				failures,
				"Owned runtime fixture cleanup failed",
			);
	}
	async run(args: string[]) {
		let child: ReturnType<typeof Bun.spawn> | undefined;
		let interrupted = false;
		let timedOut = false;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		const interrupt = () => {
			interrupted = true;
			this.cancellation.abort(new Error("Fixture run interrupted"));
			if (child) signalOwned(child, "SIGTERM");
			if (child && !killTimer)
				killTimer = setTimeout(() => {
					if (child) signalOwned(child, "SIGKILL");
				}, 30000);
		};
		process.once("SIGINT", interrupt);
		process.once("SIGTERM", interrupt);
		const deadline = setTimeout(
			() => {
				timedOut = true;
				interrupt();
			},
			15 * 60 * 1000,
		);
		const failures: unknown[] = [];
		try {
			const state = await this.start();
			this.cancellation.signal.throwIfAborted();
			const executable =
				args[0] === "bun" ? [process.execPath, ...args.slice(1)] : args;
			child = Bun.spawn(ownedCommand(executable), {
				detached: process.platform !== "win32",
				env: {
					...Bun.env,
					KZ_TEST_DATABASE_URL: state.databaseUrl,
					KZ_TEST_REDIS_URL: state.redisUrl,
					KZ_TEST_RUN_ID: this.runId,
				},
				stdout: "inherit",
				stderr: "inherit",
			});
			const code = await child.exited;
			if (timedOut)
				throw new Error("Fixture command exceeded its 15-minute deadline");
			process.exitCode = interrupted ? 130 : code;
		} catch (error) {
			failures.push(error);
		} finally {
			try {
				// The POSIX group can still contain descendants after its leader exits.
				if (child && process.platform !== "win32")
					signalOwned(child, "SIGKILL");
			} catch (error) {
				failures.push(error);
			}
			clearTimeout(deadline);
			clearTimeout(killTimer);
			process.removeListener("SIGINT", interrupt);
			process.removeListener("SIGTERM", interrupt);
			try {
				await this.stop();
			} catch (error) {
				failures.push(error);
			}
		}
		if (failures.length)
			throw new AggregateError(failures, "Fixture command or cleanup failed");
	}
}

if (import.meta.main) {
	const args = Bun.argv.slice(2);
	if (args[0] !== "exec" || !args[1])
		throw new Error(
			"Use test-services.ts exec <command>; fixtures are owned and cleaned up by that invocation",
		);
	await new TestServices().run(args.slice(1));
}
