import { expect, test } from "bun:test";
import {
	assertOperations,
	operationAuthority,
	operationFor,
	operations,
} from "../../core/http/operations";

test("an unclassified mounted operation fails composition", () => {
	expect(() =>
		assertOperations([{ method: "POST", path: "/new-unguarded-operation" }]),
	).toThrow("Undeclared HTTP operation");
	expect(() =>
		assertOperations([{ method: "GET", path: "/licenses/unguarded-export" }]),
	).toThrow("Undeclared HTTP operation");
	expect(operationFor("DELETE", "/validate")).toBeUndefined();
	expect(operationFor("POST", "/health")).toBeUndefined();
});

test("specific resource operations take precedence over parameterized reads", () => {
	expect(operationFor("GET", "/webhooks/deliveries")?.query).toBe("deliveries");
	expect(operationFor("GET", `/licenses/${Bun.randomUUIDv7()}`)?.access).toBe(
		"licenses:read",
	);
	expect(operationFor("HEAD", "/metrics")?.access).toBe("root");
	expect(
		new Set(operations.map((value) => `${value.method}:${value.path}`)).size,
	).toBe(operations.length);
});

test("POST /validate requires licenses:validate while OPTIONS /validate remains public preflight", () => {
	const postValidate = operationFor("POST", "/validate");
	const optionsValidate = operationFor("OPTIONS", "/validate");
	expect(postValidate?.access).toBe("licenses:validate");
	expect(optionsValidate?.access).toBe("public");
	expect(operationAuthority(postValidate!)).toEqual({
		required: ["licenses:validate"],
		conditional: [],
		allGroups: false,
	});
});
