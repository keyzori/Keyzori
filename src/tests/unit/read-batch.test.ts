import { expect, test } from "bun:test";
import { ReadBatch } from "../../core/database/ReadBatch";

test("overlapping readers share a fresh lookup only before it starts", async () => {
	let revision = 0;
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const reads = new ReadBatch<string, string>(async (keys) => {
		const snapshot = ++revision;
		started.resolve();
		await release.promise;
		return keys.map((key) => `${key}-${snapshot}`);
	});
	const first = reads.get("a");
	const second = reads.get("b");
	await started.promise;
	const later = reads.get("a");
	release.resolve();
	expect(await Promise.all([first, second, later])).toEqual([
		"a-1",
		"b-1",
		"a-2",
	]);
});

test("one expired reader can leave a blocked batch while another awaits its own result", async () => {
	const release = Promise.withResolvers<void>();
	const reads = new ReadBatch<string, string>(async (keys) => {
		await release.promise;
		return keys;
	});
	const short = reads.get("a", Date.now() + 40);
	const other = reads.get("b", Date.now() + 2000);
	try {
		await expect(short).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
	} finally {
		release.resolve();
	}
	expect(await other).toBe("b");
});
