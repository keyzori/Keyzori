import { Config, ConfigError } from "./core/config/Config";
import { KeyGenerator } from "./core/security/KeyGenerator";
import { healthcheckUrl } from "./core/http/healthcheckUrl";
import { version } from "./version";
import { Logger } from "./core/observability/Logger";
import { healthBudgets } from "./plugins/health/budgets";

async function runDatabaseCommand(
	command: "migrate" | "prepare-restore",
	config: ReturnType<typeof Config.database>,
) {
	const { Database } = await import("./core/database/Database");
	const database = new Database(config.databaseUrl, config.poolSize);
	try {
		if (command === "migrate") {
			const { MigrationService } =
				await import("./core/database/MigrationService");
			await new MigrationService(database).run();
		} else {
			const { RestoreService } = await import("./core/database/RestoreService");
			console.log(
				JSON.stringify({
					event: "restore.prepared",
					...(await new RestoreService(database).prepare()),
				}),
			);
		}
	} catch (error) {
		await database.close().catch((cleanup: unknown) => {
			console.error(
				JSON.stringify({
					event: "command.cleanup.failed",
					phase: command === "migrate" ? "migration" : "restore",
					cause: Logger.cause(cleanup),
				}),
			);
		});
		throw error;
	}
	await database.close();
}

async function runProvisionCommand(bootstrapUrl: string) {
	const { Database } = await import("./core/database/Database");
	const { RoleProvisioner } = await import("./core/database/RoleProvisioner");
	const database = new Database(bootstrapUrl, 1);
	let provisioned: Awaited<
		ReturnType<InstanceType<typeof RoleProvisioner>["provision"]>
	>;
	try {
		provisioned = await new RoleProvisioner(database).provision(bootstrapUrl);
	} catch (error) {
		await database.close().catch((cleanup: unknown) => {
			console.error(
				JSON.stringify({
					event: "command.cleanup.failed",
					phase: "migration",
					cause: Logger.cause(cleanup),
				}),
			);
		});
		throw error;
	}
	await database.close();
	return provisioned;
}

async function run() {
	const command = Bun.argv[2] ?? "serve";
	const serving = command === "serve" || command === "migrate-and-serve";
	let phase = "configuration";
	let signalled = false;
	try {
		if (command === "version" || command === "--version") console.log(version);
		else if (command === "master-key") console.log(new KeyGenerator().master());
		else if (command === "healthcheck") {
			const listener = Config.listener();
			phase = "healthcheck";
			const response = await fetch(healthcheckUrl(listener), {
				signal: AbortSignal.timeout(healthBudgets.cliMs),
				redirect: "error",
			});
			if (!response.ok) process.exitCode = 1;
		} else if (command === "migrate" || command === "prepare-restore") {
			if (
				command === "prepare-restore" &&
				(Bun.argv[3] !== "--confirm-restored-database" || Bun.argv.length !== 4)
			)
				throw new Error(
					"Restore preparation requires explicit restored-database confirmation",
				);
			const config = Config.database(
				Bun.env,
				command === "prepare-restore" ? "restore" : true,
			);
			phase = command === "migrate" ? "migration" : "restore";
			await runDatabaseCommand(command, config);
		} else if (serving) {
			let config = new Config();
			if (command === "migrate-and-serve") {
				if (Bun.env.KZ_MIGRATION_DATABASE_URL) {
					const migration = Config.database(Bun.env, "startup");
					delete Bun.env.KZ_MIGRATION_DATABASE_URL;
					phase = "migration";
					await runDatabaseCommand("migrate", migration);
				} else {
					const bootstrapUrl = config.databaseUrl;
					delete Bun.env.KZ_DATABASE_URL;
					phase = "migration";
					const provisioned = await runProvisionCommand(bootstrapUrl);
					await runDatabaseCommand("migrate", {
						databaseUrl: provisioned.migrationUrl,
						poolSize: config.poolSize,
					});
					config = config.withDatabaseUrl(provisioned.runtimeUrl);
				}
				console.log(JSON.stringify({ event: "migration.completed" }));
			}
			const { ServerLifecycle, ShutdownError } =
				await import("./core/ServerLifecycle");
			const lifecycle = new ServerLifecycle(config);
			const shutdown = () => {
				if (signalled) return;
				signalled = true;
				void lifecycle.stop().then(
					() => process.exit(0),
					(error: unknown) =>
						process.exit(
							error instanceof ShutdownError && error.code === "FORCED_SHUTDOWN"
								? 2
								: 1,
						),
				);
			};
			process.on("SIGINT", shutdown);
			process.on("SIGTERM", shutdown);
			phase = "startup";
			try {
				await lifecycle.start();
			} catch (error) {
				if (signalled) return; // The signal handler owns the bounded shutdown result.
				phase = lifecycle.startupPhase;
				throw error;
			}
			return lifecycle.app;
		} else throw new Error("Unknown command");
	} catch (error) {
		const cause = Logger.cause(error);
		const setting = error instanceof ConfigError ? error.setting : undefined;
		const category = cause === "UNEXPECTED_ERROR" ? "COMMAND_FAILED" : cause;
		const sqlState = cause.startsWith("SQLSTATE_") ? cause.slice(9) : undefined;
		console.error(
			JSON.stringify({
				event: "command.failed",
				command: [
					"version",
					"--version",
					"master-key",
					"healthcheck",
					"migrate",
					"migrate-and-serve",
					"prepare-restore",
					"serve",
				].includes(command)
					? command
					: "unknown",
				phase,
				category,
				setting,
				sqlState,
				message:
					"Check configuration, database migration history and dependency availability.",
			}),
		);
		process.exitCode = 1;
		if (serving) process.exit(1);
	}
}

export const app = await run();
