import { describe, expect, test } from "bun:test";
import { ClientVersionPolicy } from "../../core/http/ClientVersionPolicy";
import { HttpError } from "../../core/http/HttpError";
import { InputPolicy } from "../../core/http/InputPolicy";
import { ResourceQuery } from "../../core/http/ResourceQuery";
import { groups } from "../../core/database/schema/groups";
import { licenses } from "../../core/database/schema/licenses";
import { DecimalPolicy } from "../../plugins/licenses/DecimalPolicy";

function expectStatus(fn: () => unknown, status: number, code?: string) {
	try {
		fn();
		throw new Error("Expected function to throw HttpError");
	} catch (error) {
		expect(error).toBeInstanceOf(HttpError);
		if (error instanceof HttpError) {
			expect<number>(error.status).toBe(status);
			if (code) expect<string>(error.code).toBe(code);
		}
	}
}

describe("ClientVersionPolicy prerelease and stable SemVer lag enforcement", () => {
	test("distinguishes 400 malformed/missing headers from 426 unsupported versions on prerelease channels", () => {
		const beta = new ClientVersionPolicy("3.0.0-beta.6", 2);
		for (const bad of [
			null,
			undefined,
			"",
			" 3.0.0-beta.6",
			"v3.0.0-beta.6",
			"3.0.0-beta.06",
			"3.0.0-beta.6+build1",
		]) {
			expectStatus(
				() => beta.assertSupported(bad),
				400,
				"CLIENT_VERSION_REQUIRED",
			);
		}

		for (const allowed of ["3.0.0-beta.6", "3.0.0-beta.5", "3.0.0-beta.4"]) {
			expect(() => beta.assertSupported(allowed)).not.toThrow();
		}

		for (const unsupported of [
			"3.0.0-beta.3",
			"3.0.0-beta.7",
			"3.0.0-alpha.6",
			"3.0.0-rc.1",
			"3.0.0",
			"3.0.1-beta.6",
			"2.0.0-beta.6",
		]) {
			expectStatus(
				() => beta.assertSupported(unsupported),
				426,
				"CLIENT_VERSION_UNSUPPORTED",
			);
		}
	});

	test("computes stable minor/patch distance accurately and rejects prerelease clients against stable servers", () => {
		const stable = new ClientVersionPolicy("3.2.1", 2);
		for (const allowed of ["3.2.1", "3.2.0", "3.1.9"]) {
			expect(() => stable.assertSupported(allowed)).not.toThrow();
		}
		for (const unsupported of [
			"3.0.9",
			"3.2.2",
			"3.3.0",
			"3.2.1-beta.1",
			"2.2.1",
			"4.0.0",
		]) {
			expectStatus(
				() => stable.assertSupported(unsupported),
				426,
				"CLIENT_VERSION_UNSUPPORTED",
			);
		}
	});
});

describe("InputPolicy Unicode, prototype-pollution, metadata, and timestamp guards", () => {
	const policy = new InputPolicy();

	test("rejects NUL bytes and lone UTF-16 surrogates in values and keys at arbitrary depth", () => {
		expect(() =>
			policy.jsonText({ ok: "Astral 😀 cafés", nested: ["line"] }),
		).not.toThrow();

		for (const bad of [
			{ text: "bad\0byte" },
			{ nested: [{ deep: "high\ud800surrogate" }] },
			{ ["low\udfffkey"]: "value" },
		]) {
			expectStatus(() => policy.jsonText(bad), 400);
		}
	});

	test("enforces metadata prototype, depth, cardinality, non-enumerable, and cycle limits", () => {
		expect(() =>
			policy.metadata({ tier: "pro", seats: 10, flags: [true, null, "ok"] }),
		).not.toThrow();

		expectStatus(
			() => policy.metadata(JSON.parse('{"__proto__":{"polluted":true}}')),
			400,
		);
		expectStatus(() => policy.metadata({ constructor: "blocked" }), 400);
		expectStatus(() => policy.metadata({ prototype: "blocked" }), 400);
		expectStatus(() => policy.metadata({ bad: Number.NaN }), 400);
		expectStatus(() => policy.metadata({ bad: Number.POSITIVE_INFINITY }), 400);
		expectStatus(() => policy.metadata(new Date()), 400);

		const withGetter = {};
		Object.defineProperty(withGetter, "hidden", {
			enumerable: true,
			get: () => "boom",
		});
		expectStatus(() => policy.metadata(withGetter), 400);

		const cycle: Record<string, unknown> = {};
		cycle.self = cycle;
		expectStatus(() => policy.metadata(cycle), 400);

		// Depth > 16 rejected.
		let deep: unknown = "leaf";
		for (let i = 0; i < 17; i++) deep = { child: deep };
		expectStatus(() => policy.metadata(deep), 400);

		// > 64 keys in a single object and > 256 items in an array rejected.
		const wide = Object.fromEntries(
			Array.from({ length: 65 }, (_, i) => [`k${i}`, i]),
		);
		expectStatus(() => policy.metadata(wide), 400);
		expectStatus(() => policy.metadata({ list: new Array(257).fill(1) }), 400);
	});

	test("validates ISO timestamps and deduplicated UUID batches strictly", () => {
		expect(
			policy.timestamp("2026-12-25T20:30:00.000+11:00").toISOString(),
		).toBe("2026-12-25T09:30:00.000Z");
		for (const bad of [
			"0000-01-01T00:00:00Z",
			"2026-02-29T00:00:00Z",
			"2026-01-01T00:00:00+16:00",
			"2026-01-01T00:00:00",
		]) {
			expectStatus(() => policy.timestamp(bad), 400);
		}

		const idA = "01950000-0000-7000-8000-000000000002";
		const idB = "01950000-0000-7000-8000-000000000001";
		expect(policy.ids([idA.toUpperCase(), idB])).toEqual([idB, idA]);
		expectStatus(() => policy.ids([]), 400);
		expectStatus(() => policy.ids([idA, idA.toUpperCase()]), 400);
		expectStatus(
			() => policy.ids(Array.from({ length: 101 }, () => Bun.randomUUIDv7())),
			400,
		);
	});
});

describe("DecimalPolicy and ResourceQuery SQL/cursor boundaries", () => {
	const decimal = new DecimalPolicy();

	test("enforces 15-digit total precision budget, trims trailing zeros, and rejects non-positive deltas", () => {
		expect(decimal.value("999999999999999", 0)).toBe("999999999999999");
		expectStatus(() => decimal.value("1000000000000000", 0), 400);

		expect(decimal.value("999999999.123400", 6)).toBe("999999999.1234");
		expect(decimal.value("42.000", 3)).toBe("42");
		expectStatus(() => decimal.value("1000000000.1", 6), 400);
		expectStatus(() => decimal.value("1.234", 2), 400);
		expectStatus(() => decimal.value("0.000", 3, true), 400);
		expectStatus(() => decimal.value("-1", 0), 400);
		expectStatus(() => decimal.value("1e2", 0), 400);
		expectStatus(() => decimal.value("01", 0), 400);
	});

	test("binds pagination cursors to canonical filterHash/sort/direction and guards PostgreSQL numeric bounds", () => {
		const q1 = new ResourceQuery(
			new URLSearchParams(
				"enabled=true&metadataNumber.tier=10&sort=expiresAt&direction=asc",
			),
			licenses,
		);
		const row = {
			id: Bun.randomUUIDv7(),
			createdAt: new Date("2026-01-01T00:00:00.000Z"),
			updatedAt: new Date("2026-01-01T00:00:00.000Z"),
			expiresAt: null,
		};
		const cursor = q1.cursor(row);

		// Reordered identical filters accept the cursor; changed filter, sort, or direction rejects it.
		expect(
			() =>
				new ResourceQuery(
					new URLSearchParams(
						`direction=asc&sort=expiresAt&metadataNumber.tier=10&enabled=true&cursor=${cursor}`,
					),
					licenses,
				),
		).not.toThrow();
		expectStatus(
			() =>
				new ResourceQuery(
					new URLSearchParams(
						`enabled=false&metadataNumber.tier=10&sort=expiresAt&direction=asc&cursor=${cursor}`,
					),
					licenses,
				),
			400,
		);
		expectStatus(
			() =>
				new ResourceQuery(
					new URLSearchParams(
						`enabled=true&metadataNumber.tier=10&sort=expiresAt&direction=desc&cursor=${cursor}`,
					),
					licenses,
				),
			400,
		);

		// Null cursor value is invalid on non-nullable createdAt sort, and groups lack expiresAt.
		const forgedNullCreated = Buffer.from(
			JSON.stringify({
				...JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")),
				sort: "createdAt",
			}),
		).toString("base64url");
		expectStatus(
			() =>
				new ResourceQuery(
					new URLSearchParams(
						`sort=createdAt&direction=asc&cursor=${forgedNullCreated}`,
					),
					licenses,
				),
			400,
		);
		expectStatus(
			() => new ResourceQuery(new URLSearchParams("sort=expiresAt"), groups),
			400,
		);

		// Duplicate params and extreme numeric exponents that would crash PostgreSQL ::numeric fail with 400.
		expectStatus(
			() =>
				new ResourceQuery(
					new URLSearchParams("enabled=true&enabled=false"),
					licenses,
				),
			400,
		);
		expectStatus(
			() =>
				new ResourceQuery(
					new URLSearchParams("metadataNumber.score=1e131072"),
					licenses,
				),
			400,
		);
		expectStatus(
			() =>
				new ResourceQuery(
					new URLSearchParams("metadataNumber.score=1e-16384"),
					licenses,
				),
			400,
		);
	});
});
