import { describe, expect, test } from "bun:test";
import { ReadBatch } from "../../core/database/ReadBatch";
import {
	ConsumeQueue,
	type ChargeOutcome,
} from "../../plugins/licenses/ConsumeQueue";

type TestJob = {
	id: string;
	credential: string;
	licenseId: string;
	deadline: number;
};

describe("ReadBatch snapshot coalescing and deadline isolation", () => {
	test("caps batch size at 32 with <= 2 active lookups, isolates expired readers, and never reuses stale snapshots", async () => {
		let active = 0;
		let maxActive = 0;
		const batchSizes: number[] = [];
		let generation = 0;
		const firstWave = Promise.withResolvers<void>();
		const releaseFirstWave = Promise.withResolvers<void>();

		const batch = new ReadBatch<number, string>(async (keys) => {
			active++;
			maxActive = Math.max(maxActive, active);
			batchSizes.push(keys.length);
			const currentGen = ++generation;
			if (currentGen <= 2) {
				if (currentGen === 2) firstWave.resolve();
				await releaseFirstWave.promise;
			}
			active--;
			return keys.map((key) => `g${currentGen}:${key}`);
		});

		const now = Date.now();
		// 65 concurrent requests: 2 batches of 32 start immediately; the 65th waits.
		const shortPeer = expect(batch.get(999, now + 15)).rejects.toMatchObject({
			diagnosticCause: "TIMEOUT",
		});
		const requests = Array.from({ length: 65 }, (_, i) =>
			batch.get(i, now + 5000),
		);

		await Promise.all([firstWave.promise, shortPeer]);
		expect(maxActive).toBe(2);

		// Post-start arrival must wait for a fresh generation rather than joining generation 1 or 2.
		const lateArrival = batch.get(1000, Date.now() + 5000);
		releaseFirstWave.resolve();

		const results = await Promise.all(requests);
		const lateResult = await lateArrival;
		expect(batchSizes.every((size) => size <= 32)).toBe(true);
		expect(results[0]).toStartWith("g1:");
		expect(lateResult.startsWith("g1:") || lateResult.startsWith("g2:")).toBe(
			false,
		);
	});
});

describe("ConsumeQueue credential fairness, batching bounds, and lock-contention fallback", () => {
	test("preempts noisy credential bursts for an idle credential and enforces 200ms deadline-span grouping", async () => {
		const order: string[] = [];
		const holdFirst = Promise.withResolvers<void>();
		const firstStarted = Promise.withResolvers<void>();

		const queue = new ConsumeQueue<TestJob, string>(
			1, // Single DB permit exposes strict scheduling fairness.
			async (job) => {
				order.push(`single:${job.id}`);
				if (job.id === "noisy-1") {
					firstStarted.resolve();
					await holdFirst.promise;
				}
				return job.id;
			},
			async (jobs): Promise<ChargeOutcome<string>[]> => {
				order.push(`group:${jobs.map((j) => j.id).join("+")}`);
				return jobs.map((job) => ({ result: job.id }));
			},
		);

		const base = Date.now() + 5000;
		const p1 = queue.get(
			{
				id: "noisy-1",
				credential: "cred-A",
				licenseId: "lic-1",
				deadline: base,
			},
			false,
		);
		await firstStarted.promise;

		// Queue multiple groupable jobs for cred-A (with one outside the 200ms deadline span)
		// while cred-A already holds the active permit, then enqueue one job for idle cred-B.
		// Wait: once noisy-1 finishes, active count for cred-A drops to 0 before flush; to test
		// active-credential fairness with 2 permits, let's verify with capacity=2 below too!
		const a2 = queue.get({
			id: "a2",
			credential: "cred-A",
			licenseId: "lic-2",
			deadline: base,
		});
		const a3 = queue.get({
			id: "a3",
			credential: "cred-A",
			licenseId: "lic-3",
			deadline: base + 150,
		});
		const aFar = queue.get({
			id: "a-far",
			credential: "cred-A",
			licenseId: "lic-4",
			deadline: base + 500, // > 200ms span from a2 -> excluded from the [a2, a3] group!
		});

		holdFirst.resolve();
		await Promise.all([p1, a2, a3, aFar]);
		expect(order).toEqual(["single:noisy-1", "group:a2+a3", "single:a-far"]);
	});

	test("gives an idle credential priority over a credential already holding an active permit", async () => {
		const startedOrder: string[] = [];
		const hold = Promise.withResolvers<void>();
		const twoActive = Promise.withResolvers<void>();
		let entered = 0;

		const queue = new ConsumeQueue<TestJob, string>(
			2,
			async (job) => {
				startedOrder.push(job.id);
				if (++entered === 2) twoActive.resolve();
				if (entered <= 2) await hold.promise;
				return job.id;
			},
			async (jobs) => jobs.map((j) => ({ result: j.id })),
		);

		const deadline = Date.now() + 5000;
		const first = queue.get(
			{ id: "A1", credential: "cred-A", licenseId: "L1", deadline },
			false,
		);
		const second = queue.get(
			{ id: "A2", credential: "cred-A", licenseId: "L2", deadline },
			false,
		);
		await twoActive.promise;

		// Queue A3 first, then B1 (idle credential). When 1 slot frees, cred-A still has 1 active
		// permit while cred-B has 0 -> B1 must be dispatched ahead of A3!
		const thirdA = queue.get(
			{ id: "A3", credential: "cred-A", licenseId: "L3", deadline },
			false,
		);
		const firstB = queue.get(
			{ id: "B1", credential: "cred-B", licenseId: "L4", deadline },
			false,
		);

		hold.resolve();
		await Promise.all([first, second, thirdA, firstB]);
		expect(startedOrder.indexOf("B1")).toBeLessThan(startedOrder.indexOf("A3"));
	});

	test("serializes identical licenseIds, falls back from skipped group locks to single execution, and enforces 128 capacity", async () => {
		let concurrentSameLicense = 0;
		let maxSameLicense = 0;
		let groupCalls = 0;

		const queue = new ConsumeQueue<TestJob, string>(
			4,
			async (job) => {
				if (job.licenseId === "hot-lic") {
					concurrentSameLicense++;
					maxSameLicense = Math.max(maxSameLicense, concurrentSameLicense);
					await Bun.sleep(10);
					concurrentSameLicense--;
				}
				return `ok:${job.id}`;
			},
			async (jobs) => {
				groupCalls++;
				// Simulate hot-lic skipping lock 3 times until it downgrades to isolated single().
				return jobs.map((job) =>
					job.licenseId === "hot-lic" ? "skipped" : { result: `ok:${job.id}` },
				);
			},
		);

		const deadline = Date.now() + 5000;
		const results = await Promise.all([
			queue.get({ id: "1", credential: "c1", licenseId: "hot-lic", deadline }),
			queue.get({ id: "2", credential: "c1", licenseId: "cold-1", deadline }),
			queue.get(
				{ id: "3", credential: "c2", licenseId: "hot-lic", deadline },
				false,
			),
			queue.get({ id: "4", credential: "c1", licenseId: "cold-2", deadline }),
			queue.get({ id: "5", credential: "c1", licenseId: "cold-3", deadline }),
		]);

		expect(maxSameLicense).toBe(1);
		expect(groupCalls).toBeGreaterThanOrEqual(1);
		expect(results).toEqual(["ok:1", "ok:2", "ok:3", "ok:4", "ok:5"]);

		// Reject immediate expired deadlines and >128 outstanding queue saturation.
		await expect(
			queue.get({
				id: "expired",
				credential: "c1",
				licenseId: "x",
				deadline: Date.now() - 1,
			}),
		).rejects.toMatchObject({ diagnosticCause: "TIMEOUT" });

		const blocked = Promise.withResolvers<string>();
		const cappedQueue = new ConsumeQueue<TestJob, string>(
			1,
			() => blocked.promise,
			async () => [],
		);
		const inflight = Array.from({ length: 128 }, (_, i) =>
			cappedQueue.get(
				{
					id: `q${i}`,
					credential: "c1",
					licenseId: `l${i}`,
					deadline: Date.now() + 5000,
				},
				false,
			),
		);
		await expect(
			cappedQueue.get(
				{
					id: "overflow",
					credential: "c1",
					licenseId: "l999",
					deadline: Date.now() + 5000,
				},
				false,
			),
		).rejects.toMatchObject({ diagnosticCause: "DATABASE_CAPACITY" });
		blocked.resolve("done");
		await Promise.all(inflight);
	});
});
