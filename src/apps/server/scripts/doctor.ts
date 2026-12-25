import { stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";

const exactVersion =
	/^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const packageName = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function workspacePatterns(manifest: Record<string, unknown>): string[] {
	const raw = manifest.workspaces;
	if (raw === undefined) return [];
	const list = Array.isArray(raw)
		? raw
		: record(raw) && Array.isArray(raw.packages)
			? raw.packages
			: undefined;
	if (!list || list.some((entry) => typeof entry !== "string" || !entry.trim()))
		throw new Error(
			"package.json workspaces must be an array of glob strings or { packages: string[] }",
		);
	return list.map((entry: string) => entry.replace(/\/+$/, ""));
}

async function discoverWorkspaces(
	root: string,
	manifest: Record<string, unknown>,
) {
	const patterns = workspacePatterns(manifest);
	const resolvedRoot = resolve(root);
	const workspaces = new Map<
		string,
		{ dir: string; manifest: Record<string, unknown> }
	>();
	const seenDirs = new Set<string>();
	for (const pattern of patterns) {
		if (
			!pattern ||
			isAbsolute(pattern) ||
			pattern.split(/[\\/]/).includes("..")
		)
			throw new Error(`Invalid workspace pattern: ${pattern}`);
		const glob = new Bun.Glob(`${pattern}/package.json`);
		for await (const match of glob.scan({ cwd: resolvedRoot })) {
			const rel = relative(resolvedRoot, resolve(resolvedRoot, match));
			const parts = rel.split(/[\\/]/);
			if (rel.startsWith("..") || parts.includes("node_modules")) continue;
			const dir = resolve(resolvedRoot, match, "..");
			if (seenDirs.has(dir)) continue;
			seenDirs.add(dir);
			const loaded: unknown = await Bun.file(
				resolve(dir, "package.json"),
			).json();
			if (!record(loaded))
				throw new Error(`Workspace manifest at ${rel} must contain an object`);
			if (
				typeof loaded.name !== "string" ||
				loaded.name.length > 214 ||
				!packageName.test(loaded.name)
			)
				throw new Error(`Workspace manifest at ${rel} has an invalid name`);
			if (workspaces.has(loaded.name))
				throw new Error(`Duplicate workspace package name: ${loaded.name}`);
			workspaces.set(loaded.name, { dir, manifest: loaded });
		}
	}
	return workspaces;
}

/** Reads direct installed manifests, catching stale root packages despite a current lockfile. */
export async function verifyInstalledDependencies(
	root: string,
	manifest: unknown,
) {
	if (!record(manifest)) throw new Error("package.json must contain an object");
	const resolvedRoot = resolve(root);
	const workspaces = await discoverWorkspaces(resolvedRoot, manifest);
	const manifests: Array<{
		label: string;
		dir: string;
		manifest: Record<string, unknown>;
	}> = [
		{ label: "package.json", dir: resolvedRoot, manifest },
		...Array.from(workspaces.entries()).map(([name, entry]) => ({
			label: `${name} package.json`,
			dir: entry.dir,
			manifest: entry.manifest,
		})),
	];
	const pins = new Map<string, string>();
	const checks = new Map<
		string,
		{ name: string; expected: string; dir: string; override: boolean }
	>();
	for (const source of manifests) {
		for (const field of ["dependencies", "devDependencies", "overrides"]) {
			const entries = source.manifest[field];
			if (entries === undefined) continue;
			if (!record(entries))
				throw new Error(
					`${source.label} ${field} must contain exact dependency versions`,
				);
			for (const [name, version] of Object.entries(entries)) {
				if (name.length > 214 || !packageName.test(name))
					throw new Error(
						`${source.label} contains an invalid dependency name`,
					);
				if (typeof version !== "string")
					throw new Error(`${name}: expected an exact dependency version`);
				if (version === "workspace:*") {
					const target = workspaces.get(name);
					if (!target)
						throw new Error(
							`${name}: workspace:* references an unknown workspace package`,
						);
					const info = await stat(target.dir).catch(() => null);
					if (!info?.isDirectory())
						throw new Error(`${name}: workspace directory is missing on disk`);
				} else if (!exactVersion.test(version)) {
					throw new Error(`${name}: expected an exact dependency version`);
				}
				if (pins.has(name) && pins.get(name) !== version)
					throw new Error(`${name}: conflicting dependency versions`);
				pins.set(name, version);
				if (version !== "workspace:*") {
					const key = `${source.dir}\0${name}`;
					const existing = checks.get(key);
					if (!existing)
						checks.set(key, {
							name,
							expected: version,
							dir: source.dir,
							override: field === "overrides",
						});
					else if (field !== "overrides") existing.override = false;
				}
			}
		}
	}
	const mismatches: string[] = [];
	for (const { name, expected, dir, override } of checks.values()) {
		const candidates = [
			...(dir !== resolvedRoot
				? [resolve(dir, "node_modules", name, "package.json")]
				: []),
			resolve(resolvedRoot, "node_modules", name, "package.json"),
			...(override
				? [
						resolve(
							resolvedRoot,
							"node_modules/.bun/node_modules",
							name,
							"package.json",
						),
					]
				: []),
		];
		let file = Bun.file(candidates[0]!);
		for (const candidate of candidates) {
			const current = Bun.file(candidate);
			if (await current.exists()) {
				file = current;
				break;
			}
		}
		let actual = "<missing>";
		if (await file.exists()) {
			actual = "<invalid>";
			try {
				const installed: unknown = await file.json();
				if (
					record(installed) &&
					typeof installed.version === "string" &&
					exactVersion.test(installed.version)
				)
					actual = installed.version;
			} catch {
				/* Report only package identity/version, never manifest contents. */
			}
		}
		if (actual !== expected)
			mismatches.push(`${name}: expected ${expected}; installed ${actual}`);
	}
	if (mismatches.length) throw new Error(mismatches.join("\n"));
	return pins.size;
}

/** Checks the selected runtime without installing or changing it. */
export async function doctor() {
	const root = resolve(import.meta.dir, "../../../..");
	const expected = (
		await Bun.file(resolve(root, ".bun-revision")).text()
	).trim();
	const version = (await Bun.file(resolve(root, ".bun-version")).text()).trim();
	const manifest: unknown = await Bun.file(
		resolve(root, "package.json"),
	).json();
	const actual = `${Bun.version}+${Bun.revision}`;
	const child = Bun.spawn([process.execPath, "--revision"], {
		stdout: "pipe",
		stderr: "pipe",
	});
	const reported = (await new Response(child.stdout).text()).trim();
	const exit = await child.exited;
	if (exit !== 0) throw new Error(`Cannot inspect Bun runtime (${actual})`);
	console.log(`Bun expected: ${expected}; selected: ${reported}`);
	if (!record(manifest) || manifest.packageManager !== `bun@${version}`)
		throw new Error("packageManager and .bun-version disagree");
	if (reported !== expected)
		throw new Error(
			"The selected Bun revision differs from the repository pin",
		);
	console.log(
		`Installed direct dependency and override pins verified: ${await verifyInstalledDependencies(root, manifest)}`,
	);
}

if (import.meta.main) await doctor();
