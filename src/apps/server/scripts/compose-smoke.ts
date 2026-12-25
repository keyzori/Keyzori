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
	KZ_DATABASE_PASSWORD: secret(),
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
	assert.equal(sourceServices.migrate, undefined);
	const sourceServer = object(sourceServices.server);
	assert.equal(sourceServer.image, "keyzori-server:local");
	assert.equal(sourceServer.pull_policy, "never");
	const build = object(sourceServer.build);
	assert.equal(build.context, resolve("."));
	assert.equal(
		resolve(String(build.context), String(build.dockerfile)),
		resolve("src/apps/server/Dockerfile"),
	);
	const services = object(config.services);
	assert.deepEqual(Object.keys(services).sort(), [
		"postgres",
		"redis",
		"server",
	]);
	const postgres = object(services.postgres);
	assert.equal(postgres.ports, undefined);
	assert.ok(Array.isArray(postgres.volumes) && postgres.volumes.length === 1);
	assert.equal(
		object(postgres.volumes[0]).type,
		"volume",
		"One-click Compose must not require host bind mounts",
	);
	assert.equal(object(services.redis).ports, undefined);
	const server = object(services.server);
	assert.equal(server.read_only, true);
	assert.equal(server.image, env.KZ_IMAGE);
	assert.equal(server.build, undefined);
	assert.deepEqual(server.command, ["migrate-and-serve"]);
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
	services.server = server;
	config.services = services;
	await Bun.write(file, JSON.stringify(config));
	await compose(["up", "-d", "--wait", "--wait-timeout", "150"]);
	await assertHealthy(await compose(["ps", "-q", "server"]));
	const contract = new RuntimeContract(await origin(), master);
	const id = await contract.run();
	const hook = await contract.data("/webhooks", "POST", {
		url: "https://receiver.example/events",
		events: ["license.created"],
		allGroups: true,
	});
	assert.equal(
		typeof hook.secret,
		"string",
		"Webhooks must work out of the box using HKDF-derived encryption",
	);
	await contract.envelope("/webhooks", "DELETE", {
		ids: [hook.id],
		confirm: true,
		reason: "Compose smoke cleanup",
	});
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
	const runtimeConnections = await compose([
		"exec",
		"-T",
		"postgres",
		"psql",
		"-U",
		"keyzori",
		"-d",
		"keyzori",
		"-Atc",
		"select count(*) from pg_stat_activity where datname='keyzori' and usename='keyzori_server'",
	]);
	assert.ok(
		Number(runtimeConnections) > 0,
		"Server must serve using the auto-provisioned keyzori_server runtime role",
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
	await compose(["up", "-d", "--wait", "--wait-timeout", "60", "postgres"]);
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
	await compose(["up", "-d", "--wait", "--wait-timeout", "150"]);
	await assertHealthy(await compose(["ps", "-q", "server"]));
	const persisted = await new RuntimeContract(await origin(), master).data(
		`/licenses/${id}`,
	);
	assert.equal(persisted.id, id);
	assert.equal(persisted.enabled, false);
	console.log(
		"Compose smoke passed: one-click self-contained stack, auto-provisioned runtime role, persistence and disabled-key retention",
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
