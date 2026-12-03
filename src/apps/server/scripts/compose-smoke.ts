import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { KeyGenerator } from "../core/security/KeyGenerator";
import { RuntimeContract } from "../tests/fixtures/RuntimeContract";
import { command } from "./command";
import { smokeImage } from "./smoke-image";

const project = `keyzori-compose-${Bun.randomUUIDv7()}`;
const scratch = await mkdtemp(join(tmpdir(), "keyzori-compose-"));
if (
	!relative(tmpdir(), scratch).startsWith("keyzori-compose-") ||
	!/^keyzori-compose-[0-9a-f-]{36}$/.test(project)
)
	throw new Error("Unsafe temporary Compose identity");
const file = join(scratch, "compose.json");
const master = new KeyGenerator().master();
const secret = () =>
	Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
const env = {
	...Object.fromEntries(
		Object.entries(Bun.env).filter(([key]) => !/^(KZ_|COMPOSE_)/i.test(key)),
	),
	COMPOSE_DISABLE_ENV_FILE: "true",
	KZ_MASTER_KEY: master,
	KZ_POSTGRES_PASSWORD: secret(),
	KZ_SERVER_DATABASE_PASSWORD: secret(),
	KZ_MIGRATION_DATABASE_PASSWORD: secret(),
	KZ_WEBHOOK_ENCRYPTION_KEY: secret(),
	KZ_IMAGE: "",
};
const cancellation = new AbortController();
let phaseSignal = cancellation.signal;
const interrupt = () =>
	cancellation.abort(new Error("Compose smoke interrupted"));
process.once("SIGINT", interrupt);
process.once("SIGTERM", interrupt);
const docker = async (args: string[]) =>
	(
		await command(["docker", ...args], {
			env,
			timeoutMs: 180000,
			signal: phaseSignal,
		})
	).output;
const compose = (args: string[]) =>
	docker(["compose", "-p", project, "-f", file, ...args]);
const object = (value: unknown): Record<string, unknown> => {
	assert.ok(value && typeof value === "object" && !Array.isArray(value));
	return Object.fromEntries(Object.entries(value));
};
async function origin() {
	const port = (await compose(["port", "server", "6284"])).split(":").at(-1);
	assert.ok(port && /^\d+$/.test(port));
	return new URL(`http://127.0.0.1:${port}`);
}
const assertHealthy = async (container: string) =>
	assert.equal(
		await docker([
			"inspect",
			"--format",
			"{{if .State.Health}}{{.State.Health.Status}}{{end}}",
			container,
		]),
		"healthy",
		"Server image must supply a working healthcheck",
	);
const provision = [
	"exec",
	"-T",
	"postgres",
	"sh",
	"/docker-entrypoint-initdb.d/01-roles.sh",
];
async function verifyFirstStartRollback(
	config: Record<string, unknown>,
	services: Record<string, unknown>,
) {
	const postgres = object(services.postgres);
	assert.ok(Array.isArray(postgres.volumes));
	const target = "/docker-entrypoint-initdb.d/01-roles.sh";
	const volumes = postgres.volumes.map(object);
	const hook = volumes.find((volume) => volume.target === target);
	assert.equal(hook?.type, "bind");
	assert.equal(hook?.source, resolve("deploy/postgres/01-roles.sh"));
	const script = (await Bun.file(String(hook.source)).text()).replaceAll(
		"\r\n",
		"\n",
	);
	// Fail after the role and grant changes, while psql still owns the transaction.
	assert.match(script, /\nSQL\s*$/);
	const failing = join(scratch, "first-start.sh");
	await Bun.write(
		failing,
		script.replace(/\nSQL\s*$/, "\nSELECT 1 / 0;\nSQL\n"),
	);
	hook.source = failing;
	const initial = { ...postgres, volumes, restart: "no" };
	const writePostgres = (service: Record<string, unknown>) =>
		Bun.write(
			file,
			JSON.stringify({
				...config,
				services: { ...services, postgres: service },
			}),
		);
	await writePostgres(initial);
	await compose(["up", "-d", "postgres"]);
	const container = await compose(["ps", "--all", "-q", "postgres"]);
	assert.notEqual(await docker(["wait", container]), "0");
	const logs = await command(["docker", "logs", container], {
		env,
		signal: phaseSignal,
	});
	assert.ok(
		(logs.output + logs.diagnostic).includes("division by zero"),
		"The failure must come from the injected SQL",
	);

	// Boot the stock hook on the same initialised volume. Docker skips init scripts here.
	await writePostgres({
		...postgres,
		healthcheck: {
			...object(postgres.healthcheck),
			interval: "1s",
			retries: 3,
		},
	});
	await assert.rejects(
		compose(["up", "-d", "--wait", "--wait-timeout", "30", "postgres"]),
		/docker compose failed/,
	);
	const restarted = await compose(["ps", "-q", "postgres"]);
	assert.equal(
		await docker([
			"inspect",
			"--format",
			"{{.State.Health.Status}}",
			restarted,
		]),
		"unhealthy",
	);
	assert.equal(
		await compose([
			"exec",
			"-T",
			"postgres",
			"psql",
			"-U",
			"keyzori",
			"-d",
			"keyzori",
			"-Atc",
			"SELECT count(*) FROM pg_roles WHERE rolname IN ('keyzori_server','keyzori_migrator')",
		]),
		"0",
	);
	await compose(provision);
	await compose([...provision, "--check"]);
}
const failures: unknown[] = [];
try {
	env.KZ_IMAGE = await smokeImage(cancellation.signal);
	const config = object(
		JSON.parse(
			await docker([
				"compose",
				"-p",
				project,
				"-f",
				resolve("compose.yml"),
				"config",
				"--format",
				"json",
			]),
		),
	);
	const source = object(
		JSON.parse(
			await docker([
				"compose",
				"-p",
				project,
				"-f",
				resolve("compose.yml"),
				"-f",
				resolve("compose.build.yml"),
				"config",
				"--format",
				"json",
			]),
		),
	);
	const sourceServices = object(source.services);
	const sourceMigrator = object(sourceServices.migrate);
	const sourceServer = object(sourceServices.server);
	assert.equal(sourceMigrator.image, "keyzori-server:local");
	assert.equal(sourceServer.image, sourceMigrator.image);
	assert.equal(sourceMigrator.pull_policy, "never");
	assert.equal(sourceServer.pull_policy, "never");
	const build = object(sourceMigrator.build);
	assert.equal(build.context, resolve("."));
	assert.equal(
		resolve(String(build.context), String(build.dockerfile)),
		resolve("src/apps/server/Dockerfile"),
	);
	assert.equal(sourceServer.build, undefined);
	const services = object(config.services);
	assert.equal(object(services.postgres).ports, undefined);
	assert.equal(object(services.redis).ports, undefined);
	const server = object(services.server);
	assert.equal(server.read_only, true);
	assert.equal(server.image, env.KZ_IMAGE);
	assert.equal(server.build, undefined);
	assert.ok(Array.isArray(server.ports) && server.ports.length === 1);
	const binding = object(server.ports[0]);
	assert.equal(binding.host_ip, "127.0.0.1");
	assert.equal(binding.target, 6284);
	assert.equal(String(binding.published), "6284");
	assert.equal(binding.protocol, "tcp");
	server.pull_policy = "never";
	server.ports = [
		{ target: 6284, published: "0", host_ip: "127.0.0.1", protocol: "tcp" },
	];
	const migrator = object(services.migrate);
	assert.equal(migrator.image, env.KZ_IMAGE);
	assert.equal(migrator.build, undefined);
	migrator.pull_policy = "never";
	services.server = server;
	services.migrate = migrator;
	config.services = services;
	await verifyFirstStartRollback(config, services);
	await Bun.write(file, JSON.stringify(config));
	await compose(["up", "-d", "--wait", "--wait-timeout", "150"]);
	await assertHealthy(await compose(["ps", "-q", "server"]));
	const contract = new RuntimeContract(await origin(), master);
	const id = await contract.run();
	const privileges = await compose([
		"exec",
		"-T",
		"postgres",
		"psql",
		"-U",
		"keyzori",
		"-d",
		"keyzori",
		"-Atc",
		"select has_schema_privilege('keyzori_server','public','CREATE'), has_table_privilege('keyzori_server','drizzle.__drizzle_migrations','UPDATE'), has_table_privilege('keyzori_server','audit_logs','UPDATE'), has_table_privilege('keyzori_server','audit_logs','DELETE'), has_table_privilege('keyzori_server','usage_operations','UPDATE'), has_table_privilege('keyzori_server','usage_operations','DELETE')",
	]);
	assert.equal(
		privileges,
		"f|f|f|f|f|f",
		"Runtime role must not own schema, migration history, or mutate append-only history",
	);
	const container = await compose(["ps", "-q", "server"]);
	assert.equal(
		await docker(["inspect", "--format", "{{.Image}}", container]),
		env.KZ_IMAGE,
	);
	assert.equal(
		await docker([
			"inspect",
			"--format",
			"{{.Config.User}} {{.HostConfig.ReadonlyRootfs}}",
			container,
		]),
		"65532:65532 true",
	);
	const stream = await contract.prepareShutdown();
	try {
		await compose(["down", "--timeout", "30"]);
		assert.equal(await stream.closeCode(), 1012);
	} finally {
		stream.close();
	}
	await compose(["up", "-d", "postgres"]);
	await compose([
		"exec",
		"-T",
		"postgres",
		"sh",
		"-ec",
		'until pg_isready -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"; do sleep 1; done',
	]);
	await compose([
		"exec",
		"-T",
		"postgres",
		"psql",
		"-U",
		"keyzori",
		"-d",
		"keyzori",
		"-v",
		"ON_ERROR_STOP=1",
		"-c",
		"REVOKE USAGE ON SCHEMA drizzle FROM keyzori_server",
	]);
	await assert.rejects(
		compose([...provision, "--check"]),
		/docker compose failed/,
	);
	await compose(provision);
	await compose([...provision, "--check"]);
	await compose(["up", "-d", "--wait", "--wait-timeout", "150"]);
	await assertHealthy(await compose(["ps", "-q", "server"]));
	const persisted = await new RuntimeContract(await origin(), master).data(
		`/licenses/${id}`,
	);
	assert.equal(persisted.id, id);
	assert.equal(persisted.enabled, false);
	console.log(
		"Compose smoke passed: migration/runtime roles, source image, persistence and disabled-key retention",
	);
} catch (error) {
	failures.push(error);
} finally {
	process.removeListener("SIGINT", interrupt);
	process.removeListener("SIGTERM", interrupt);
	phaseSignal = AbortSignal.timeout(60000);
	try {
		if (await Bun.file(file).exists())
			await compose(["down", "--volumes", "--timeout", "30"]);
	} catch (error) {
		failures.push(error);
	} finally {
		await rm(scratch, { recursive: true, force: true }).catch((error) =>
			failures.push(error),
		);
	}
}
if (failures.length)
	throw new AggregateError(failures, "Compose smoke or cleanup failed");
