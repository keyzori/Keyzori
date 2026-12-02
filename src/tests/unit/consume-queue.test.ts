import { expect, test } from "bun:test";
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

test("isolated fallbacks acquire permits again and serialize a shared licence across credentials", async () => {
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
