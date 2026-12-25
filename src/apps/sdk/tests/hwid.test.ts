import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { KeyzoriHwidError } from "../src/errors.js";
import { resolveHwid, type HwidRuntimeDeps } from "../src/hwid.js";

function expectedHash(tag: string, value: string): string {
	return createHash("sha256")
		.update(`keyzori:hwid:v1:${tag}:${value}`, "utf8")
		.digest("hex");
}

function makeErrno(code: string): Error & { code: string } {
	return Object.assign(new Error(`errno ${code}`), { code });
}

function createMockDeps(
	overrides: Partial<HwidRuntimeDeps> = {},
): HwidRuntimeDeps {
	return {
		platform: "linux",
		env: {},
		readFile: async () => {
			throw makeErrno("ENOENT");
		},
		writeFile: async () => {
			throw makeErrno("EACCES");
		},
		mkdir: async () => undefined,
		stat: async () => {
			throw makeErrno("ENOENT");
		},
		execFile: async () => {
			throw makeErrno("ENOENT");
		},
		...overrides,
	};
}

describe("resolveHwid", () => {
	test("returns explicit hwid verbatim when valid", async () => {
		const id = "  custom-device-id-123  ";
		expect(await resolveHwid({ hwid: id }, createMockDeps())).toBe(id);
	});

	test("rejects invalid explicit hwid values", async () => {
		const cases = ["", "   \t\n ", "a\0b", "x".repeat(513)];
		for (const hwid of cases) {
			await expect(
				resolveHwid({ hwid }, createMockDeps()),
			).rejects.toMatchObject({
				name: "KeyzoriHwidError",
				code: "INVALID_HWID",
			});
		}
	});

	test("reads and hashes existing hwidSeedPath", async () => {
		const seed = "0123456789abcdef0123456789abcdef";
		const deps = createMockDeps({
			readFile: async (path) => {
				if (path === "/data/hwid.seed") return `${seed}\n`;
				throw makeErrno("ENOENT");
			},
		});
		expect(await resolveHwid({ hwidSeedPath: "/data/hwid.seed" }, deps)).toBe(
			expectedHash("seed", seed),
		);
	});

	test("creates missing hwidSeedPath with mode 0600 and wx flag", async () => {
		let createdDir = "";
		let writtenPath = "";
		let writtenData = "";
		let writtenOptions:
			{ encoding: "utf8"; flag: "wx"; mode: number } | undefined;
		const deps = createMockDeps({
			mkdir: async (dir) => {
				createdDir = dir;
				return undefined;
			},
			writeFile: async (path, data, options) => {
				writtenPath = path;
				writtenData = data;
				writtenOptions = options;
			},
		});
		const result = await resolveHwid({ hwidSeedPath: "/data/sub/seed" }, deps);
		expect(createdDir).toContain("sub");
		expect(writtenPath).toBe("/data/sub/seed");
		expect(writtenData).toMatch(/^[a-f0-9]{64}$/);
		expect(writtenOptions).toEqual({
			encoding: "utf8",
			flag: "wx",
			mode: 0o600,
		});
		expect(result).toBe(expectedHash("seed", writtenData));
	});

	test("handles concurrent EEXIST race by re-reading seed file", async () => {
		const winningSeed = "fedcba9876543210fedcba9876543210";
		let reads = 0;
		const deps = createMockDeps({
			readFile: async () => {
				reads++;
				if (reads === 1) throw makeErrno("ENOENT");
				return `${winningSeed}\n`;
			},
			writeFile: async () => {
				throw makeErrno("EEXIST");
			},
		});
		expect(await resolveHwid({ hwidSeedPath: "/data/seed" }, deps)).toBe(
			expectedHash("seed", winningSeed),
		);
		expect(reads).toBe(2);
	});

	test("rejects empty/corrupt or unreadable seed files with SEED_IO_ERROR", async () => {
		for (const content of [
			"",
			"   ",
			"too-short",
			"a".repeat(513),
			`${"a".repeat(20)}\0b`,
		]) {
			const deps = createMockDeps({
				readFile: async () => content,
			});
			await expect(
				resolveHwid({ hwidSeedPath: "/data/seed" }, deps),
			).rejects.toMatchObject({
				code: "SEED_IO_ERROR",
			});
		}

		const ioFail = createMockDeps({
			readFile: async () => {
				throw makeErrno("EACCES");
			},
		});
		await expect(
			resolveHwid({ hwidSeedPath: "/data/seed" }, ioFail),
		).rejects.toMatchObject({
			code: "SEED_IO_ERROR",
		});

		const writeFail = createMockDeps({
			writeFile: async () => {
				throw makeErrno("EROFS");
			},
		});
		await expect(
			resolveHwid({ hwidSeedPath: "/data/seed" }, writeFail),
		).rejects.toMatchObject({
			code: "SEED_IO_ERROR",
		});
	});

	test("uses Pterodactyl P_SERVER_UUID and best-effort persists to /home/container", async () => {
		const uuid = "AABBCCDD-1122-3344-5566-778899AABBCC";
		const canonical = uuid.toLowerCase();
		let persisted = "";
		const deps = createMockDeps({
			env: { P_SERVER_UUID: `  ${uuid}  ` },
			stat: async (path) => {
				if (path === "/home/container") return { isDirectory: () => true };
				throw makeErrno("ENOENT");
			},
			writeFile: async (path, data, options) => {
				expect(path).toBe("/home/container/.keyzori-hwid");
				expect(options).toEqual({
					encoding: "utf8",
					flag: "wx",
					mode: 0o600,
				});
				persisted = data;
			},
		});
		expect(await resolveHwid({}, deps)).toBe(
			expectedHash("pterodactyl", canonical),
		);
		expect(persisted).toBe(`pterodactyl:${canonical}`);
	});

	test("ignores EEXIST/EROFS/EACCES when persisting Pterodactyl marker", async () => {
		const uuid = "11111111-2222-3333-4444-555555555555";
		for (const errCode of ["EEXIST", "EROFS", "EACCES"]) {
			const deps = createMockDeps({
				env: { P_SERVER_UUID: uuid },
				stat: async (path) => {
					if (path === "/home/container") return { isDirectory: () => true };
					throw makeErrno("ENOENT");
				},
				writeFile: async () => {
					throw makeErrno(errCode);
				},
			});
			expect(await resolveHwid({}, deps)).toBe(
				expectedHash("pterodactyl", uuid),
			);
		}
	});

	test("recovers Pterodactyl ID from persisted marker when P_SERVER_UUID is unset", async () => {
		const persistedUuid = "99999999-8888-7777-6666-555555555555";
		const deps = createMockDeps({
			readFile: async (path) => {
				if (path === "/home/container/.keyzori-hwid") {
					return `pterodactyl:${persistedUuid.toUpperCase()}\n`;
				}
				throw makeErrno("ENOENT");
			},
		});
		expect(await resolveHwid({}, deps)).toBe(
			expectedHash("pterodactyl", persistedUuid),
		);
	});

	test("throws CONTAINER_SEED_REQUIRED for every Linux container indicator", async () => {
		const cases: Partial<HwidRuntimeDeps>[] = [
			{
				stat: async (path) => {
					if (path === "/.dockerenv") return { isDirectory: () => false };
					throw makeErrno("ENOENT");
				},
			},
			{
				stat: async (path) => {
					if (path === "/run/.containerenv") {
						return { isDirectory: () => false };
					}
					throw makeErrno("ENOENT");
				},
			},
			{
				env: { KUBERNETES_SERVICE_HOST: "10.0.0.1" },
			},
			{
				readFile: async (path) => {
					if (path === "/proc/1/cgroup") return "0::/docker/abcdef\n";
					throw makeErrno("ENOENT");
				},
			},
			{
				readFile: async (path) => {
					if (path === "/proc/self/cgroup") {
						return "12:memory:/kubepods/pod1\n";
					}
					throw makeErrno("ENOENT");
				},
			},
			{
				readFile: async (path) => {
					if (path === "/proc/self/mountinfo") {
						return "1 2 0:1 / /var/lib/docker/containers/abc\n";
					}
					throw makeErrno("ENOENT");
				},
			},
		];
		for (const override of cases) {
			const err = await resolveHwid({}, createMockDeps(override)).catch(
				(e: unknown) => e,
			);
			expect(err).toBeInstanceOf(KeyzoriHwidError);
			expect((err as KeyzoriHwidError).code).toBe("CONTAINER_SEED_REQUIRED");
		}
	});

	test("reads Linux /etc/machine-id and falls back to /var/lib/dbus/machine-id", async () => {
		const id = "abcdef0123456789abcdef0123456789";
		const primary = createMockDeps({
			readFile: async (path) => {
				if (path === "/etc/machine-id") return `${id.toUpperCase()}\n`;
				throw makeErrno("ENOENT");
			},
		});
		expect(await resolveHwid({}, primary)).toBe(
			expectedHash("linux-machine-id", id),
		);

		const fallback = createMockDeps({
			readFile: async (path) => {
				if (path === "/etc/machine-id") return "0".repeat(32);
				if (path === "/var/lib/dbus/machine-id") return `${id}\n`;
				throw makeErrno("ENOENT");
			},
		});
		expect(await resolveHwid({}, fallback)).toBe(
			expectedHash("linux-machine-id", id),
		);

		const invalid = createMockDeps({
			readFile: async (path) => {
				if (path === "/etc/machine-id") return "short";
				if (path === "/var/lib/dbus/machine-id") return "0".repeat(32);
				throw makeErrno("ENOENT");
			},
		});
		await expect(resolveHwid({}, invalid)).rejects.toMatchObject({
			code: "MACHINE_ID_UNAVAILABLE",
		});
	});

	test("reads Windows MachineGuid with /reg:64 fallback", async () => {
		const guid = "A1B2C3D4-E5F6-7890-ABCD-EF0123456789";
		const calls: string[][] = [];
		const deps = createMockDeps({
			platform: "win32",
			env: { SystemRoot: "D:\\Win" },
			execFile: async (file, args, options) => {
				expect(file).toBe("D:\\Win\\System32\\reg.exe");
				expect(options.timeout).toBe(5_000);
				expect(options.windowsHide).toBe(true);
				calls.push([...args]);
				if (!args.includes("/reg:64")) {
					throw new Error("not found in default view");
				}
				return {
					stdout: `\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography\r\n    MachineGuid    REG_SZ    ${guid}\r\n`,
					stderr: "",
				};
			},
		});
		expect(await resolveHwid({}, deps)).toBe(
			expectedHash("win32-machine-guid", guid.toLowerCase()),
		);
		expect(calls).toHaveLength(2);
		expect(calls[1]).toContain("/reg:64");

		const allZeros = createMockDeps({
			platform: "win32",
			execFile: async () => ({
				stdout:
					"    MachineGuid    REG_SZ    00000000-0000-0000-0000-000000000000\r\n",
				stderr: "",
			}),
		});
		await expect(resolveHwid({}, allZeros)).rejects.toMatchObject({
			code: "MACHINE_ID_UNAVAILABLE",
		});
	});

	test("reads macOS IOPlatformUUID from ioreg", async () => {
		const uuid = "12345678-90AB-CDEF-1234-567890ABCDEF";
		const deps = createMockDeps({
			platform: "darwin",
			execFile: async (file, args, options) => {
				expect(file).toBe("/usr/sbin/ioreg");
				expect(args).toEqual(["-rd1", "-c", "IOPlatformExpertDevice"]);
				expect(options.timeout).toBe(5_000);
				return {
					stdout: `  "IOPlatformUUID" = "${uuid}"\n`,
					stderr: "",
				};
			},
		});
		expect(await resolveHwid({}, deps)).toBe(
			expectedHash("darwin-platform-uuid", uuid.toLowerCase()),
		);

		const missing = createMockDeps({
			platform: "darwin",
			execFile: async () => ({ stdout: "", stderr: "" }),
		});
		await expect(resolveHwid({}, missing)).rejects.toMatchObject({
			code: "MACHINE_ID_UNAVAILABLE",
		});
	});

	test("rejects unsupported platforms with MACHINE_ID_UNAVAILABLE", async () => {
		await expect(
			resolveHwid({}, createMockDeps({ platform: "freebsd" })),
		).rejects.toMatchObject({
			code: "MACHINE_ID_UNAVAILABLE",
		});
	});
});
