import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { SDK_VERSION } from "../src/version.js";

const sdkRoot = resolve(import.meta.dir, "..");
const repoRoot = resolve(sdkRoot, "../../..");
const distDir = join(sdkRoot, "dist");

function listFiles(dir: string): string[] {
	const files: string[] = [];
	for (const entry of readdirSync(dir)) {
		const full = join(dir, entry);
		if (statSync(full).isDirectory()) {
			files.push(...listFiles(full));
		} else {
			files.push(full);
		}
	}
	return files;
}

describe("SDK build output & lockstep version", () => {
	test("dist/index.js and dist/index.d.ts exist with JSDoc and zero server/Bun leaks", () => {
		const indexJs = readFileSync(join(distDir, "index.js"), "utf8");
		const indexDts = readFileSync(join(distDir, "index.d.ts"), "utf8");
		expect(indexJs.length).toBeGreaterThan(0);
		expect(indexDts.length).toBeGreaterThan(0);

		const dtsFiles = listFiles(distDir).filter((file) =>
			file.endsWith(".d.ts"),
		);
		const combinedDts = dtsFiles
			.map((file) => readFileSync(file, "utf8"))
			.join("\n");
		expect(combinedDts).toContain("/**");

		for (const file of listFiles(distDir)) {
			const content = readFileSync(file, "utf8");
			expect(content).not.toContain("@keyzori/server");
			expect(content).not.toContain("Bun.");
		}
	});

	test("SDK_VERSION matches both src/apps/sdk/package.json and root package.json", () => {
		const sdkManifest = JSON.parse(
			readFileSync(join(sdkRoot, "package.json"), "utf8"),
		) as { version: string };
		const rootManifest = JSON.parse(
			readFileSync(join(repoRoot, "package.json"), "utf8"),
		) as { version: string };
		expect(SDK_VERSION).toBe(sdkManifest.version);
		expect(SDK_VERSION).toBe(rootManifest.version);
	});
});
