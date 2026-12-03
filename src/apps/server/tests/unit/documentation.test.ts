import { expect, test } from "bun:test";
import { stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const root = resolve(import.meta.dir, "../../../../..");

test("The server deployment guide names every required Compose input", async () => {
	const compose = await Bun.file(resolve(root, "compose.yml")).text();
	const guide = await Bun.file(
		resolve(root, "src/apps/server/README.md"),
	).text();
	const run = guide.split(/^## Run\r?$/m)[1]?.split(/^## /m)[0] ?? "";
	const required = new Set(
		Array.from(
			compose.matchAll(/\$\{(KZ_[A-Z0-9_]+):\?/g),
			(match) => match[1],
		),
	);
	expect(required.size).toBeGreaterThan(0);
	expect(
		Array.from(required).filter((name) => !run.includes(`\`${name}\``)),
	).toEqual([]);
});

test("local README links resolve", async () => {
	const missing: string[] = [];
	for (const source of ["README.md", "src/apps/server/README.md"]) {
		const path = resolve(root, source);
		const content = await Bun.file(path).text();
		const links = Array.from(content.matchAll(/\[[^\]]*\]\(([^\s)]+)\)/g));
		expect(links.length).toBeGreaterThan(0);
		for (const match of links) {
			const target = match[1];
			if (!target || /^(?:[a-z][a-z0-9+.-]*:|#|\/\/)/i.test(target)) continue;
			const local = decodeURIComponent(target.split("#")[0] ?? "");
			if (!(await stat(resolve(dirname(path), local)).catch(() => null)))
				missing.push(`${source}: ${target}`);
		}
	}
	expect(missing).toEqual([]);
});
