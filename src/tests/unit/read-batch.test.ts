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

test("a slow database coalesces queued readers instead of consuming more pool slots", async () => {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let active = 0;
	let peak = 0;
	const sizes: number[] = [];
	const reads = new ReadBatch<number, number>(async (keys) => {
		sizes.push(keys.length);
		peak = Math.max(peak, ++active);
		if (active === 2) started.resolve();
		await release.promise;
		active--;
		return keys;
	});
	const keys = Array.from({ length: 129 }, (_, i) => i);
	const work = keys.map((key) => reads.get(key));
	try {
		await started.promise;
		expect(active).toBe(2);
	} finally {
		release.resolve();
	}
	expect(await Promise.all(work)).toEqual(keys);
	expect(peak).toBe(2);
	expect(Math.max(...sizes)).toBeLessThanOrEqual(32);
});

test("expired queued readers leave a full batch available to surviving requests", async () => {
	const release = Promise.withResolvers<void>();
	const sizes: number[] = [];
	const reads = new ReadBatch<number, number>(async (keys) => {
		sizes.push(keys.length);
		await release.promise;
		return keys;
	});
	const keys = Array.from({ length: 32 }, (_, i) => i);
	const occupied = [...keys, ...keys].map((key) => reads.get(key));
	const expired = keys.slice(1).map((key) => reads.get(key, Date.now() + 40));
	const surviving = keys.map((key) => reads.get(key));
	try {
		const results = await Promise.allSettled(expired);
		expect(results.every((entry) => entry.status === "rejected")).toBe(true);
	} finally {
		release.resolve();
	}
	await Promise.all(occupied);
	expect(await Promise.all(surviving)).toEqual(keys);
	expect(sizes).toEqual([32, 32, 32]);
});
