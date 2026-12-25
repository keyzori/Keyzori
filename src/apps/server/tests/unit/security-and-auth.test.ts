import { describe, expect, spyOn, test } from "bun:test";
import {
	Config,
	ConfigError,
	deriveWebhookEncryptionKey,
} from "../../core/config/Config";
import {
	deriveRolePassword,
	localProvisionStatements,
	roleConnectionUrl,
} from "../../core/database/RoleProvisioner";
import { AuthService, requireUnexpired } from "../../core/auth/AuthService";
import {
	allowsHistoricalGroups,
	eventScope,
} from "../../core/auth/EventAuthorization";
import { ScopeService } from "../../core/auth/ScopeService";
import { KeyGenerator } from "../../core/security/KeyGenerator";
import { IdempotencyService } from "../../core/security/IdempotencyService";
import {
	authorizeReceipt,
	retainedAuthority,
} from "../../core/security/ReceiptAuthority";
import {
	checkAdminResult,
	checkIssuedIds,
	replayProjection,
} from "../../core/security/adminReceipts";
import { licenses } from "../../core/database/schema/licenses";
import { settingsDefaults } from "../../plugins/settings/defaults";
import type { $Principal } from "../../types/auth";

const sampleMaster = `kz_key_${"a1b2c3d4".repeat(8)}`;

function apiPrincipal(
	overrides: Partial<Extract<$Principal, { kind: "api" }>> = {},
): Extract<$Principal, { kind: "api" }> {
	return {
		kind: "api",
		id: "01950000-0000-7000-8000-000000000001",
		name: "Integration",
		scopes: ["groups:create", "groups:read"],
		credentialHash: "f".repeat(64),
		grantGeneration: "1",
		expiresAt: null,
		allGroups: true,
		groupIds: [],
		...overrides,
	};
}

describe("KeyGenerator entropy, modulo-bias rejection, and Bearer safety", () => {
	const generator = new KeyGenerator();

	test("enforces UUIDv7 on API keys and 128-bit entropy / 4096-char cap on licence formats", () => {
		expect(() => generator.api("550e8400-e29b-41d4-a716-446655440000")).toThrow(
			/UUIDv7/,
		);
		const validId = Bun.randomUUIDv7();
		const issued = generator.api(validId);
		expect(issued.credential).toBe(`kz_key_${validId}_${issued.secret}`);

		// hex = 4 bits/char: 31 chars = 124 bits (< 128), 32 chars = 128 bits.
		expect(() =>
			generator.validate({
				prefix: "KZ",
				separator: "-",
				groups: 1,
				length: 31,
				charset: "hex",
			}),
		).toThrow(/128 bits/);
		expect(
			generator.validate({
				prefix: "KZ",
				separator: "-",
				groups: 4,
				length: 8,
				charset: "hex",
			}).length,
		).toBe(8);

		// Output exceeding 4096 characters must be rejected.
		expect(() =>
			generator.validate({
				prefix: "K".repeat(16),
				separator: "--",
				groups: 32,
				length: 128,
				charset: "alphanumeric",
			}),
		).toThrow(/4096/);

		const key = generator.license();
		expect(
			new Headers({ Authorization: `Bearer ${key}` }).get("authorization"),
		).toBe(`Bearer ${key}`);
	});

	test("rejects bytes >= 256 - (256 % alphabet.length) to prevent modulo bias", () => {
		// uppercase alphabet has 36 chars -> threshold = 256 - (256 % 36) = 252.
		// Bytes 252..255 would otherwise double-weight indices 0..3 ('A'..'D').
		let call = 0;
		const randomSpy = spyOn(crypto, "getRandomValues").mockImplementation(
			<T extends ArrayBufferView | null>(array: T): T => {
				if (array instanceof Uint8Array) {
					for (let i = 0; i < array.length; i++) {
						array[i] = call === 0 && i < 4 ? 252 + i : i % 36;
					}
					call++;
				}
				return array;
			},
		);
		try {
			const license = generator.license({
				prefix: "",
				separator: "",
				groups: 1,
				length: 25,
				charset: "uppercase",
			});
			// Indices 4..28 mod 36 correspond to 'E'..'Z','0'..'2', proving 252..255 were discarded.
			expect(license.slice(0, 4)).toBe("EFGH");
		} finally {
			randomSpy.mockRestore();
		}
	});
});

describe("Config, HKDF key derivation, and RoleProvisioner SQL boundaries", () => {
	test("derives case-normalized HKDF webhook keys domain-separated from PostgreSQL role secrets", () => {
		expect(() => deriveWebhookEncryptionKey("kz_key_short")).toThrow(
			ConfigError,
		);
		const lower = deriveWebhookEncryptionKey(sampleMaster.toLowerCase());
		const upper = deriveWebhookEncryptionKey(
			`kz_key_${sampleMaster.slice(7).toUpperCase()}`,
		);
		expect(lower).toBe(upper);
		expect(lower).toMatch(/^[a-f0-9]{64}$/);

		const roleSecret = deriveRolePassword(
			sampleMaster.slice(7),
			"keyzori",
			"keyzori_server",
		);
		const migratorSecret = deriveRolePassword(
			sampleMaster.slice(7),
			"keyzori",
			"keyzori_migrator",
		);
		expect(roleSecret).not.toBe(lower);
		expect(roleSecret).not.toBe(migratorSecret);
	});

	test("rejects zone IDs, bad CIDR masks, URL fragments, and missing restore migration URLs", () => {
		const base = {
			KZ_DATABASE_URL: "postgresql://user:pass@127.0.0.1:5432/keyzori",
			KZ_REDIS_URL: "redis://127.0.0.1:6379",
			KZ_MASTER_KEY: sampleMaster,
		};
		expect(() => new Config({ ...base, KZ_API_HOST: "fe80::1%eth0" })).toThrow(
			ConfigError,
		);
		expect(
			() => new Config({ ...base, KZ_TRUSTED_PROXIES: "10.0.0.1/33" }),
		).toThrow(ConfigError);
		expect(
			() => new Config({ ...base, KZ_TRUSTED_PROXIES: "2001:db8::/129" }),
		).toThrow(ConfigError);
		expect(
			() => new Config({ ...base, KZ_TRUSTED_PROXIES: "10.0.0.1, " }),
		).toThrow(ConfigError);
		expect(
			() =>
				new Config({
					...base,
					KZ_DATABASE_URL: "postgresql://127.0.0.1:5432/keyzori#frag",
				}),
		).toThrow(ConfigError);

		// Restore and startup modes must never fall back to the runtime KZ_DATABASE_URL.
		expect(() => Config.database(base, "restore")).toThrow(ConfigError);
		expect(() => Config.database(base, "startup")).toThrow(ConfigError);
	});

	test("RoleProvisioner helpers reject unsafe identifiers and quote database names", () => {
		expect(() =>
			localProvisionStatements({
				database: "keyzori",
				runtimeLogin: "bad-role;drop",
				schemaOwner: "keyzori_migrator",
			}),
		).toThrow(/Invalid PostgreSQL role name/);
		expect(() =>
			roleConnectionUrl(
				"postgresql://postgres:secret@127.0.0.1:5432/keyzori",
				"UPPERCASE",
				"a".repeat(64),
			),
		).toThrow(/Invalid PostgreSQL role name/);

		const statements = localProvisionStatements({
			database: 'db"quoted',
			runtimeLogin: "kz_runtime",
			schemaOwner: "kz_owner",
		});
		expect(statements[0]).toBe(
			'REVOKE ALL ON DATABASE "db""quoted" FROM PUBLIC',
		);
	});
});

describe("ScopeService, AuthService, and historical group authorization", () => {
	const scopes = new ScopeService();

	test("expands wildcards on write, forbids overlaps, and fails closed on unexpanded stored wildcards", () => {
		const expanded = scopes.validate(["licenses:*"]);
		expect(expanded).toContain("licenses:validate");
		expect(expanded).toContain("licenses:rotate");

		expect(() => scopes.validate(["licenses:read", "licenses:read"])).toThrow();
		expect(() => scopes.validate(["licenses:read", "licenses:*"])).toThrow();
		expect(() => scopes.validate(["unknown:read"])).toThrow();

		// Stored arrays containing wildcards or duplicates must fail closed.
		expect(scopes.validStored(["licenses:*"])).toBe(false);
		expect(scopes.allows(["licenses:*"], "licenses:read")).toBe(false);
		expect(scopes.validStored(["licenses:read", "licenses:read"])).toBe(false);
	});

	test("AuthService enforces exact expiry, fails closed on empty group grants, and blocks malformed tokens before DB", async () => {
		const now = new Date("2026-12-25T00:00:00.000Z");
		expect(() =>
			requireUnexpired(apiPrincipal({ expiresAt: now }), now),
		).toThrow();
		expect(() =>
			requireUnexpired(
				apiPrincipal({ expiresAt: new Date(now.getTime() + 1) }),
				now,
			),
		).not.toThrow();

		let dbCalls = 0;
		const auth = new AuthService(
			{
				transaction: async () => {
					dbCalls++;
					throw new Error("Unexpected database call");
				},
			},
			sampleMaster,
		);

		// Root authenticates in memory; malformed / newline / non-v7 tokens fail before DB.
		expect((await auth.authenticate(`Bearer ${sampleMaster}`)).kind).toBe(
			"root",
		);
		for (const bad of [
			null,
			`Bearer ${sampleMaster}\nextra`,
			`Bearer ${"a".repeat(4097)}`,
			`Bearer kz_key_550e8400-e29b-41d4-a716-446655440000_${"a".repeat(64)}`,
		]) {
			await expect(auth.authenticate(bad)).rejects.toMatchObject({
				status: 401,
			});
		}
		expect(dbCalls).toBe(0);

		const emptyScoped = apiPrincipal({ allGroups: false, groupIds: [] });
		expect(() => auth.requireGroup(emptyScoped, null)).toThrow();
		const predicate = auth.groupFilter(emptyScoped, licenses.groupId);
		expect(predicate).toBeDefined();
		expect(
			auth.groupFilter(apiPrincipal({ allGroups: true }), licenses.groupId),
		).toBeUndefined();
	});

	test("conjunctive historical group checks and unknown event scope fail closed", () => {
		const groupA = "01950000-0000-7000-8000-000000000010";
		const groupB = "01950000-0000-7000-8000-000000000011";
		const singleGroup = apiPrincipal({ allGroups: false, groupIds: [groupA] });
		const bothGroups = apiPrincipal({
			allGroups: false,
			groupIds: [groupA, groupB],
		});

		expect(
			allowsHistoricalGroups(singleGroup, {
				requiredGroupIds: [groupA, groupB],
			}),
		).toBe(false);
		expect(
			allowsHistoricalGroups(bothGroups, {
				requiredGroupIds: [groupA, groupB],
			}),
		).toBe(true);
		expect(
			allowsHistoricalGroups(bothGroups, {
				requiredGroupIds: [groupA],
				requiresAllGroups: true,
			}),
		).toBe(false);
		expect(eventScope("unknown.event")).toBeUndefined();
	});
});

describe("Idempotency fingerprinting, ReceiptAuthority, and dynamic replay projection", () => {
	const idem = new IdempotencyService(
		{
			transaction: async () => {
				throw new Error("unused");
			},
			idempotentTransaction: async () => {
				throw new Error("unused");
			},
		},
		{ read: async () => structuredClone(settingsDefaults) },
	);

	test("canonical fingerprints use UTF-16 code-point key ordering and distinguish NFC from NFD", () => {
		expect(idem.fingerprint({ z: 1, nested: { b: true, a: false } })).toBe(
			idem.fingerprint({ nested: { a: false, b: true }, z: 1 }),
		);

		// Ensure 'B' (0x42) and 'a' (0x61) never collide or depend on locale collation,
		// and NFC "\u00e9" stays distinct from NFD "e\u0301".
		expect(idem.fingerprint({ "\u00e9": 1 })).not.toBe(
			idem.fingerprint({ "e\u0301": 1 }),
		);
		expect(idem.fingerprint({ B: "1", a: "2" })).toBe(
			idem.fingerprint({ a: "2", B: "1" }),
		);
	});

	test("authorizeReceipt rejects tampered shapes, owner mismatches, and lost group/secondary grants", () => {
		const groupA = "01950000-0000-7000-8000-000000000010";
		const groupB = "01950000-0000-7000-8000-000000000011";
		const caller = apiPrincipal({
			scopes: ["licenses:update", "usage:adjust"],
			allGroups: false,
			groupIds: [groupA, groupB],
		});

		const authority = retainedAuthority(
			"licenses:update",
			{ groupIds: [groupB, groupA], scopes: ["usage:adjust"] },
			caller,
		);
		expect(authority.groupIds).toEqual([groupA, groupB]);

		// Losing destination group B or secondary scope usage:adjust invalidates replay.
		expect(() =>
			authorizeReceipt(
				apiPrincipal({ ...caller, groupIds: [groupA] }),
				authority,
				"licenses:update",
			),
		).toThrow();
		expect(() =>
			authorizeReceipt(
				apiPrincipal({ ...caller, scopes: ["licenses:update"] }),
				authority,
				"licenses:update",
			),
		).toThrow();

		// Untrusted extra JSON keys or ungrouped null IDs on group-scoped callers fail closed.
		expect(() =>
			authorizeReceipt(
				caller,
				Object.assign({}, authority, { extra: true }),
				"licenses:update",
			),
		).toThrow();
		expect(() =>
			authorizeReceipt(
				caller,
				{ ...authority, groupIds: [null] },
				"licenses:update",
			),
		).toThrow();
	});

	test("replayProjection downgrades cached rich results when read scope is revoked and blocks malformed receipts", () => {
		const groupId = Bun.randomUUIDv7();
		const now = new Date().toISOString();
		const richGroup = {
			data: {
				id: groupId,
				name: "Enterprise",
				enabled: false,
				metadata: {},
				notes: "confidential-internal-note",
				disabledReason: null,
				keyFormat: null,
				createdBy: "root",
				updatedBy: "root",
				createdAt: now,
				updatedAt: now,
			},
		};

		const writerWithRead = apiPrincipal({
			scopes: ["groups:create", "groups:read"],
		});
		const writerOnly = apiPrincipal({ scopes: ["groups:create"] });

		expect(() =>
			checkAdminResult("group.create", richGroup, writerOnly),
		).toThrow();
		expect(replayProjection("group.create", richGroup, writerWithRead)).toEqual(
			richGroup,
		);
		expect(replayProjection("group.create", richGroup, writerOnly)).toEqual({
			data: { id: groupId },
		});

		expect(() => checkIssuedIds(["not-a-uuid"])).toThrow();
	});
});
