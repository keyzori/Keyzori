import { expect, spyOn, test } from "bun:test";
import { ConsumeQueue } from "../../plugins/licenses/ConsumeQueue";

type Job = { credential: string; licenseId: string; deadline: number };
function job(credential: string, licenseId: string): Job {
	return { credential, licenseId, deadline: Date.now() + 4000 };
}

test("singleton charges respect global and credential permits and an idle credential gets the next slot", async () => {
	const started: string[] = [];
	const release = new Map<
		string,
		ReturnType<typeof Promise.withResolvers<void>>
	>();
	const queue = new ConsumeQueue<Job, string>(
		3,
		async ({ licenseId }) => {
			started.push(licenseId);
			const gate = Promise.withResolvers<void>();
			release.set(licenseId, gate);
			await gate.promise;
			return licenseId;
		},
		async () => {
			throw new Error("Unexpected group");
		},
	);
	const charges = [
		queue.get(job("a", "a1"), false),
		queue.get(job("a", "a2"), false),
		queue.get(job("a", "a3"), false),
		queue.get(job("b", "b1"), false),
		queue.get(job("c", "c1"), false),
	];
	expect(started).toEqual(["a1", "a2", "b1"]);
	release.get("a1")!.resolve();
	await charges[0];
	await Bun.sleep(0);
	expect(started).toEqual(["a1", "a2", "b1", "c1"]);
	for (const gate of release.values()) gate.resolve();
	await Bun.sleep(0);
	release.get("a3")!.resolve();
	expect(await Promise.all(charges)).toEqual(["a1", "a2", "a3", "b1", "c1"]);
});

test("isolated fallbacks acquire permits again and serialise a shared licence across credentials", async () => {
	const gate = Promise.withResolvers<void>(),
		atCapacity = Promise.withResolvers<void>();
	let groups = 0,
		active = 0,
		peak = 0,
		overlapping = false;
	const licenses = new Set<string>();
	const queue = new ConsumeQueue<Job, string>(
		2,
		async ({ licenseId }) => {
			if (licenses.has(licenseId)) overlapping = true;
			licenses.add(licenseId);
			peak = Math.max(peak, ++active);
			if (active === 2) atCapacity.resolve();
			await gate.promise;
			licenses.delete(licenseId);
			active--;
			return licenseId;
		},
		async (jobs) => {
			groups++;
			return jobs.map(() => "isolated");
		},
	);
	const inputs = [
		job("a", "one"),
		job("a", "two"),
		job("b", "three"),
		job("b", "four"),
		job("b", "one"),
	];
	const charges = inputs.map((input) => queue.get(input));
	await atCapacity.promise;
	expect(active).toBe(2);
	gate.resolve();
	expect(await Promise.all(charges)).toEqual(
		inputs.map((input) => input.licenseId),
	);
	expect(groups).toBeGreaterThan(0);
	expect(peak).toBe(2);
	expect(overlapping).toBe(false);
});

test("persistent grouped lock misses have bounded retries and policy fallbacks go straight to a singleton", async () => {
	const attempts: string[][] = [],
		singles: string[] = [];
	const queue = new ConsumeQueue<Job, string>(
		1,
		async ({ licenseId }) => {
			singles.push(licenseId);
			return licenseId;
		},
		async (jobs) => {
			attempts.push(jobs.map(({ licenseId }) => licenseId));
			return jobs.map(({ licenseId }) =>
				licenseId === "policy" ? "isolated" : "skipped",
			);
		},
	);
	const ids = ["busy-1", "busy-2", "policy"];
	expect(await Promise.all(ids.map((id) => queue.get(job("a", id))))).toEqual(
		ids,
	);
	expect(attempts).toEqual([ids, ids.slice(0, 2), ids.slice(0, 2)]);
	expect(singles.sort()).toEqual([...ids].sort());
});

test("queued charges combine across 200ms of deadlines while short deadlines and wider spans run separately", async () => {
	const groups: { ids: string[]; deadline: number }[] = [],
		singles: string[] = [];
	const queue = new ConsumeQueue<Job, string>(
		2,
		async ({ licenseId }) => {
			singles.push(licenseId);
			return licenseId;
		},
		async (jobs, deadline) => {
			groups.push({ ids: jobs.map((j) => j.licenseId), deadline });
			return jobs.map((j) => ({ result: j.licenseId }));
		},
	);
	const base = Date.now() + 4000;
	const inputs = [
		{ credential: "a", licenseId: "first", deadline: base },
		{ credential: "a", licenseId: "earlier", deadline: base - 140 },
		{ credential: "a", licenseId: "at boundary", deadline: base + 60 },
		{ credential: "a", licenseId: "past boundary", deadline: base + 61 },
		{ credential: "a", licenseId: "short", deadline: Date.now() + 500 },
	];
	expect(await Promise.all(inputs.map((input) => queue.get(input)))).toEqual(
		inputs.map((j) => j.licenseId),
	);
	expect(groups).toEqual([
		{ ids: ["first", "earlier", "at boundary"], deadline: base - 140 },
	]);
	expect(singles.sort()).toEqual(["past boundary", "short"]);
});

test("a flush rejects expired lock retries even before their timers run", async () => {
	let now = Date.now();
	const clock = spyOn(Date, "now").mockImplementation(() => now);
	const skipped = Promise.withResolvers<void>();
	let groups = 0;
	const singles: string[] = [];
	const queue = new ConsumeQueue<Job, string>(
		1,
		async ({ licenseId }) => {
			singles.push(licenseId);
			return licenseId;
		},
		async (jobs) => {
			groups++;
			skipped.resolve();
			return jobs.map(() => "skipped");
		},
	);
	const retry = (licenseId: string) =>
		queue.get({ credential: "a", licenseId, deadline: now + 10000 });
	const first = retry("one"),
		second = retry("two");
	const outcomes = Promise.allSettled([first, second]);
	try {
		await skipped.promise;
		await new Promise<void>((resolve) => setImmediate(resolve));
		now += 5001;
		expect(await queue.get(job("b", "fresh"), false)).toBe("fresh");
		expect(await outcomes).toMatchObject([
			{ status: "rejected", reason: { diagnosticCause: "TIMEOUT" } },
			{ status: "rejected", reason: { diagnosticCause: "TIMEOUT" } },
		]);
		expect(groups).toBe(1);
		expect(singles).toEqual(["fresh"]);
	} finally {
		clock.mockRestore();
	}
});
