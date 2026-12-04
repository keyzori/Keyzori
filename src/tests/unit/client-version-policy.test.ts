import { describe, expect, test } from "bun:test";
import { ClientVersionPolicy } from "../../core/http/ClientVersionPolicy";
import { HttpError } from "../../core/http/HttpError";

function errorOf(run: () => void) {
	try {
		run();
		throw new Error("Expected ClientVersionPolicy to throw");
	} catch (error) {
		expect(error).toBeInstanceOf(HttpError);
		return error as HttpError;
	}
}

describe("client version policy", () => {
	test("rejects missing, whitespace-padded, overlong and malformed headers with 400", () => {
		const policy = new ClientVersionPolicy("3.0.0-beta.5", 2);
		for (const header of [
			null,
			undefined,
			"",
			"   ",
			" 3.0.0-beta.5",
			"3.0.0-beta.5 ",
			"v3.0.0-beta.5",
			"3.0",
			"03.0.0",
			"3.0.0-beta",
			"3.0.0-beta.01",
			"3.0.0+build.1",
			"3.0.0-beta.5+build.1",
			`3.0.0-${"a".repeat(60)}.1`,
		]) {
			const error = errorOf(() => policy.assertSupported(header));
			expect(error.status).toBe(400);
			expect(error.code).toBe("CLIENT_VERSION_REQUIRED");
		}
	});

	test("enforces prerelease channel and counter lag boundaries", () => {
		const policy = new ClientVersionPolicy("3.0.0-beta.5", 2);
		for (const allowed of ["3.0.0-beta.5", "3.0.0-beta.4", "3.0.0-beta.3"]) {
			expect(() => policy.assertSupported(allowed)).not.toThrow();
		}
		for (const rejected of [
			"3.0.0-beta.2",
			"3.0.0-beta.0",
			"3.0.0-beta.6",
			"3.0.0-alpha.5",
			"3.0.0-rc.5",
			"3.0.0",
			"2.0.0-beta.5",
			"4.0.0-beta.5",
			"3.1.0-beta.5",
			"3.0.1-beta.5",
		]) {
			const error = errorOf(() => policy.assertSupported(rejected));
			expect(error.status).toBe(426);
			expect(error.code).toBe("CLIENT_VERSION_UNSUPPORTED");
		}
	});

	test("maxLag=0 enforces exact lockstep for both prerelease and stable servers", () => {
		const beta = new ClientVersionPolicy("3.0.0-beta.5", 0);
		expect(() => beta.assertSupported("3.0.0-beta.5")).not.toThrow();
		expect(errorOf(() => beta.assertSupported("3.0.0-beta.4"))).toMatchObject({
			status: 426,
			code: "CLIENT_VERSION_UNSUPPORTED",
		});

		const stable = new ClientVersionPolicy("3.2.4", 0);
		expect(() => stable.assertSupported("3.2.4")).not.toThrow();
		expect(errorOf(() => stable.assertSupported("3.2.3"))).toMatchObject({
			status: 426,
			code: "CLIENT_VERSION_UNSUPPORTED",
		});
	});

	test("enforces stable minor and patch distance rules and rejects prerelease or ahead clients", () => {
		const patchServer = new ClientVersionPolicy("3.2.4", 2);
		for (const allowed of ["3.2.4", "3.2.3", "3.2.2"]) {
			expect(() => patchServer.assertSupported(allowed)).not.toThrow();
		}
		for (const rejected of [
			"3.2.1",
			"3.2.5",
			"3.1.9",
			"3.3.0",
			"3.2.4-beta.1",
			"2.2.4",
			"4.2.4",
		]) {
			const error = errorOf(() => patchServer.assertSupported(rejected));
			expect(error.status).toBe(426);
			expect(error.code).toBe("CLIENT_VERSION_UNSUPPORTED");
		}

		const minorZeroServer = new ClientVersionPolicy("3.2.0", 2);
		for (const allowed of ["3.2.0", "3.1.9", "3.0.42"]) {
			expect(() => minorZeroServer.assertSupported(allowed)).not.toThrow();
		}
		for (const rejected of ["3.2.1", "3.2.0-beta.1", "2.9.0"]) {
			const error = errorOf(() => minorZeroServer.assertSupported(rejected));
			expect(error.status).toBe(426);
			expect(error.code).toBe("CLIENT_VERSION_UNSUPPORTED");
		}

		const minorOneServer = new ClientVersionPolicy("3.2.1", 2);
		for (const allowed of ["3.2.1", "3.2.0", "3.1.99"]) {
			expect(() => minorOneServer.assertSupported(allowed)).not.toThrow();
		}
		expect(
			errorOf(() => minorOneServer.assertSupported("3.0.99")),
		).toMatchObject({
			status: 426,
			code: "CLIENT_VERSION_UNSUPPORTED",
		});
	});
});
