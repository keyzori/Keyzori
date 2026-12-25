import { execFile as nodeExecFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	mkdir as fsMkdir,
	readFile as fsReadFile,
	stat as fsStat,
	writeFile as fsWriteFile,
} from "node:fs/promises";
import { dirname } from "node:path";
import { promisify } from "node:util";
import { KeyzoriHwidError } from "./errors.js";

const PTERODACTYL_SEED_PATH = "/home/container/.keyzori-hwid";
const PTERODACTYL_HOME = "/home/container";
const PTERODACTYL_PREFIX = "pterodactyl:";
const CONTAINER_MARKER_PATHS = ["/.dockerenv", "/run/.containerenv"] as const;
const CONTAINER_PROC_PATHS = [
	"/proc/1/cgroup",
	"/proc/self/cgroup",
	"/proc/self/mountinfo",
] as const;
const CONTAINER_MARKERS = [
	"docker",
	"containerd",
	"kubepods",
	"lxc",
	"/docker/containers/",
] as const;
const LINUX_MACHINE_ID_PATHS = [
	"/etc/machine-id",
	"/var/lib/dbus/machine-id",
] as const;
const EXEC_TIMEOUT_MS = 5_000;
const execFileAsync = promisify(nodeExecFile);

/** Injectable runtime dependencies used for deterministic HWID tests. */
export interface HwidRuntimeDeps {
	/** Operating system platform identifier. */
	platform: NodeJS.Platform;
	/** Environment variables snapshot. */
	env: NodeJS.ProcessEnv;
	/** Reads a UTF-8 file. */
	readFile: (path: string, encoding: "utf8") => Promise<string>;
	/** Exclusively writes a UTF-8 file with explicit permissions. */
	writeFile: (
		path: string,
		data: string,
		options: { encoding: "utf8"; flag: "wx"; mode: number },
	) => Promise<void>;
	/** Recursively creates parent directories. */
	mkdir: (
		path: string,
		options: { recursive: true },
	) => Promise<string | undefined>;
	/** Reads filesystem metadata for a path. */
	stat: (path: string) => Promise<{ isDirectory(): boolean } | unknown>;
	/** Executes a system binary without a shell. */
	execFile: (
		file: string,
		args: readonly string[],
		options: { timeout: number; windowsHide?: boolean; encoding: "utf8" },
	) => Promise<{ stdout: string; stderr: string }>;
}

/** Input options for resolving a hardware ID. */
export interface ResolveHwidOptions {
	/** Explicit hardware ID override returned verbatim after validation. */
	hwid?: string;
	/** Persistent seed file path created on first use with mode `0600`. */
	hwidSeedPath?: string;
}

const defaultDeps: HwidRuntimeDeps = {
	platform: process.platform,
	env: process.env,
	readFile: (path, encoding) => fsReadFile(path, encoding),
	writeFile: (path, data, options) => fsWriteFile(path, data, options),
	mkdir: (path, options) => fsMkdir(path, options),
	stat: (path) => fsStat(path),
	execFile: (file, args, options) => execFileAsync(file, [...args], options),
};

function hashHwid(sourceTag: string, normalizedValue: string): string {
	return createHash("sha256")
		.update(`keyzori:hwid:v1:${sourceTag}:${normalizedValue}`, "utf8")
		.digest("hex");
}

function getErrorCode(error: unknown): string | undefined {
	if (
		error !== null &&
		typeof error === "object" &&
		"code" in error &&
		typeof error.code === "string"
	) {
		return error.code;
	}
	return undefined;
}

function isValidSeed(value: string): boolean {
	return value.length >= 16 && value.length <= 512 && !value.includes("\0");
}

function isValidMachineId(value: string): boolean {
	return value.length >= 16 && !/^0+$/.test(value);
}

function isValidUuidLike(value: string): boolean {
	return value.length > 0 && !/^[0-]+$/.test(value);
}

async function resolveSeedFile(
	seedPath: string,
	deps: HwidRuntimeDeps,
): Promise<string> {
	if (
		typeof seedPath !== "string" ||
		seedPath.trim().length === 0 ||
		seedPath.includes("\0")
	) {
		throw new KeyzoriHwidError(
			"SEED_IO_ERROR",
			"hwidSeedPath must be a non-empty file path without NUL bytes.",
		);
	}
	try {
		const raw = await deps.readFile(seedPath, "utf8");
		const trimmed = raw.trim();
		if (!isValidSeed(trimmed)) {
			throw new KeyzoriHwidError(
				"SEED_IO_ERROR",
				`Hardware ID seed file at ${seedPath} is empty or invalid (expected 16–512 characters).`,
			);
		}
		return hashHwid("seed", trimmed);
	} catch (error) {
		if (error instanceof KeyzoriHwidError) throw error;
		if (getErrorCode(error) !== "ENOENT") {
			throw new KeyzoriHwidError(
				"SEED_IO_ERROR",
				`Failed to read hardware ID seed file at ${seedPath}.`,
				error,
			);
		}
	}

	const generated = randomBytes(32).toString("hex");
	try {
		await deps.mkdir(dirname(seedPath), { recursive: true });
		await deps.writeFile(seedPath, generated, {
			encoding: "utf8",
			flag: "wx",
			mode: 0o600,
		});
		return hashHwid("seed", generated);
	} catch (error) {
		if (getErrorCode(error) === "EEXIST") {
			try {
				const existing = (await deps.readFile(seedPath, "utf8")).trim();
				if (!isValidSeed(existing)) {
					throw new KeyzoriHwidError(
						"SEED_IO_ERROR",
						`Hardware ID seed file at ${seedPath} is empty or invalid (expected 16–512 characters).`,
					);
				}
				return hashHwid("seed", existing);
			} catch (reReadError) {
				if (reReadError instanceof KeyzoriHwidError) throw reReadError;
				throw new KeyzoriHwidError(
					"SEED_IO_ERROR",
					`Failed to read existing hardware ID seed file at ${seedPath}.`,
					reReadError,
				);
			}
		}
		throw new KeyzoriHwidError(
			"SEED_IO_ERROR",
			`Failed to create hardware ID seed file at ${seedPath}.`,
			error,
		);
	}
}

async function persistPterodactylBestEffort(
	canonical: string,
	deps: HwidRuntimeDeps,
): Promise<void> {
	try {
		const info = await deps.stat(PTERODACTYL_HOME);
		if (
			info !== null &&
			typeof info === "object" &&
			"isDirectory" in info &&
			typeof info.isDirectory === "function" &&
			!info.isDirectory()
		) {
			return;
		}
	} catch {
		return;
	}
	try {
		await deps.writeFile(
			PTERODACTYL_SEED_PATH,
			`${PTERODACTYL_PREFIX}${canonical}`,
			{
				encoding: "utf8",
				flag: "wx",
				mode: 0o600,
			},
		);
	} catch (error) {
		const code = getErrorCode(error);
		if (code === "EEXIST" || code === "EROFS" || code === "EACCES") {
			return;
		}
	}
}

async function resolvePterodactyl(
	deps: HwidRuntimeDeps,
): Promise<string | null> {
	const rawUuid = deps.env.P_SERVER_UUID?.trim();
	if (rawUuid && rawUuid.length > 0) {
		const canonical = rawUuid.toLowerCase();
		await persistPterodactylBestEffort(canonical, deps);
		return hashHwid("pterodactyl", canonical);
	}
	try {
		const persisted = (
			await deps.readFile(PTERODACTYL_SEED_PATH, "utf8")
		).trim();
		if (persisted.startsWith(PTERODACTYL_PREFIX)) {
			const suffix = persisted.slice(PTERODACTYL_PREFIX.length).trim();
			if (suffix.length >= 16) {
				return hashHwid("pterodactyl", suffix.toLowerCase());
			}
		}
	} catch {
		// Fall through when no Pterodactyl seed file exists or cannot be read.
	}
	return null;
}

async function isGenericContainer(deps: HwidRuntimeDeps): Promise<boolean> {
	if (deps.platform !== "linux") return false;
	if (deps.env.KUBERNETES_SERVICE_HOST) return true;

	for (const markerPath of CONTAINER_MARKER_PATHS) {
		try {
			await deps.stat(markerPath);
			return true;
		} catch {
			// Marker not present.
		}
	}

	for (const procPath of CONTAINER_PROC_PATHS) {
		try {
			const content = (await deps.readFile(procPath, "utf8")).toLowerCase();
			if (CONTAINER_MARKERS.some((marker) => content.includes(marker))) {
				return true;
			}
		} catch {
			// Proc entry unavailable.
		}
	}

	return false;
}

async function resolveLinuxMachineId(deps: HwidRuntimeDeps): Promise<string> {
	for (const path of LINUX_MACHINE_ID_PATHS) {
		try {
			const id = (await deps.readFile(path, "utf8")).trim().toLowerCase();
			if (isValidMachineId(id)) {
				return hashHwid("linux-machine-id", id);
			}
		} catch {
			// Try fallback path.
		}
	}
	throw new KeyzoriHwidError(
		"MACHINE_ID_UNAVAILABLE",
		"Could not read a valid Linux machine ID from /etc/machine-id or /var/lib/dbus/machine-id.",
	);
}

function parseWindowsMachineGuid(output: string): string | null {
	const match = /MachineGuid\s+REG_SZ\s+([^\r\n]+)/i.exec(output);
	const guid = match?.[1]?.trim().toLowerCase();
	return guid && isValidUuidLike(guid) ? guid : null;
}

async function resolveWindowsMachineGuid(
	deps: HwidRuntimeDeps,
): Promise<string> {
	const systemRoot = deps.env.SystemRoot || "C:\\Windows";
	const regExe = `${systemRoot}\\System32\\reg.exe`;
	const baseArgs = [
		"QUERY",
		"HKLM\\SOFTWARE\\Microsoft\\Cryptography",
		"/v",
		"MachineGuid",
	] as const;

	let lastError: unknown;
	for (const args of [baseArgs, [...baseArgs, "/reg:64"] as const]) {
		try {
			const { stdout } = await deps.execFile(regExe, args, {
				timeout: EXEC_TIMEOUT_MS,
				windowsHide: true,
				encoding: "utf8",
			});
			const guid = parseWindowsMachineGuid(stdout);
			if (guid) {
				return hashHwid("win32-machine-guid", guid);
			}
		} catch (error) {
			lastError = error;
		}
	}
	throw new KeyzoriHwidError(
		"MACHINE_ID_UNAVAILABLE",
		"Could not read a valid Windows MachineGuid from the registry.",
		lastError,
	);
}

async function resolveDarwinPlatformUuid(
	deps: HwidRuntimeDeps,
): Promise<string> {
	try {
		const { stdout } = await deps.execFile(
			"/usr/sbin/ioreg",
			["-rd1", "-c", "IOPlatformExpertDevice"],
			{
				timeout: EXEC_TIMEOUT_MS,
				encoding: "utf8",
			},
		);
		const match = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(stdout);
		const uuid = match?.[1]?.trim().toLowerCase();
		if (uuid && isValidUuidLike(uuid)) {
			return hashHwid("darwin-platform-uuid", uuid);
		}
	} catch (error) {
		throw new KeyzoriHwidError(
			"MACHINE_ID_UNAVAILABLE",
			"Could not read a valid macOS IOPlatformUUID via /usr/sbin/ioreg.",
			error,
		);
	}
	throw new KeyzoriHwidError(
		"MACHINE_ID_UNAVAILABLE",
		"Could not find a valid macOS IOPlatformUUID in /usr/sbin/ioreg output.",
	);
}

/**
 * Resolves a stable, domain-separated hardware ID without inspecting MAC
 * addresses, CPU/RAM counts, or root-only DMI tables.
 */
export async function resolveHwid(
	options: ResolveHwidOptions = {},
	deps: HwidRuntimeDeps = defaultDeps,
): Promise<string> {
	if (options.hwid !== undefined) {
		if (
			typeof options.hwid !== "string" ||
			options.hwid.trim().length === 0 ||
			options.hwid.length > 512 ||
			options.hwid.includes("\0")
		) {
			throw new KeyzoriHwidError(
				"INVALID_HWID",
				"Explicit hwid must be a non-empty string up to 512 characters without NUL bytes.",
			);
		}
		return options.hwid;
	}

	if (options.hwidSeedPath !== undefined) {
		return resolveSeedFile(options.hwidSeedPath, deps);
	}

	const pterodactyl = await resolvePterodactyl(deps);
	if (pterodactyl !== null) {
		return pterodactyl;
	}

	if (await isGenericContainer(deps)) {
		throw new KeyzoriHwidError(
			"CONTAINER_SEED_REQUIRED",
			"Cannot derive a stable hardware ID inside a generic container because /etc/machine-id is ephemeral or shared across image layers. Pass `hwidSeedPath` (pointing to a persistent volume) or `hwid` in KeyzoriClientOptions.",
		);
	}

	switch (deps.platform) {
		case "linux":
			return resolveLinuxMachineId(deps);
		case "win32":
			return resolveWindowsMachineGuid(deps);
		case "darwin":
			return resolveDarwinPlatformUuid(deps);
		default:
			throw new KeyzoriHwidError(
				"MACHINE_ID_UNAVAILABLE",
				`Automatic hardware ID derivation is not supported on platform "${deps.platform}". Pass \`hwid\` or \`hwidSeedPath\`.`,
			);
	}
}
