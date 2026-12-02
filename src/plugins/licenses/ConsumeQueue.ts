import { DatabaseFailure } from "../../core/http/HttpError";

export type ChargeOutcome<T> =
	{ result: T } | { error: unknown } | "isolated" | "skipped";
type Charge = { credential: string; licenseId: string; deadline: number };
type Waiting<J, T> = {
	job: J;
	groupable: boolean;
	groupSkips?: number;
	lockDeadline?: number;
	resolve: (value: T) => void;
	reject: (error: unknown) => void;
	timer?: ReturnType<typeof setTimeout>;
};

/** A permit covers the entire transaction, including individual retries and COMMIT. */
export class ConsumeQueue<J extends Charge, T> {
	private pending: Waiting<J, T>[] = [];
	private readonly credentials = new Map<string, number>();
	private readonly licenses = new Set<string>();
	private readonly blockedUntil = new Map<string, number>();
	private outstanding = 0;
	private running = 0;
	private timer?: ReturnType<typeof setTimeout>;
	private readonly capacity: number;

	constructor(
		poolSize: number,
		private readonly single: (job: J) => Promise<T | "busy">,
		private readonly group: (
			jobs: J[],
			deadline: number,
		) => Promise<ChargeOutcome<T>[]>,
	) {
		this.capacity = Math.max(1, Math.min(poolSize, 8));
	}

	get(job: J, groupable = true): Promise<T> {
		const now = Date.now();
		const remaining = job.deadline - now;
		if (!Number.isSafeInteger(remaining) || remaining <= 0)
			return Promise.reject(new DatabaseFailure("TIMEOUT"));
		if (this.outstanding >= 128)
			return Promise.reject(new DatabaseFailure("DATABASE_CAPACITY"));
		this.outstanding++;
		return new Promise((resolve, reject) => {
			const entry = {
				job,
				resolve,
				reject,
				groupable: groupable && remaining >= 1000,
			};
			this.enqueue(entry);
			if (!entry.groupable || this.pending.length >= 16) this.flush();
			else this.schedule(2);
		});
	}

	private enqueue(entry: Waiting<J, T>) {
		const deadline = Math.min(
			entry.job.deadline,
			entry.lockDeadline ?? Infinity,
		);
		const remaining = deadline - Date.now();
		if (remaining <= 0) {
			this.outstanding--;
			entry.reject(new DatabaseFailure("TIMEOUT"));
			return;
		}
		entry.timer = setTimeout(() => {
			const i = this.pending.indexOf(entry);
			if (i < 0) return;
			this.pending.splice(i, 1);
			this.outstanding--;
			entry.reject(new DatabaseFailure("TIMEOUT"));
		}, remaining);
		this.pending.push(entry);
	}

	private schedule(delay: number) {
		this.timer ??= setTimeout(() => this.flush(), delay);
	}

	private flush() {
		clearTimeout(this.timer);
		this.timer = undefined;
		for (const [id, until] of this.blockedUntil) {
			if (until <= Date.now()) this.blockedUntil.delete(id);
		}
		while (this.running < this.capacity && this.pending.length) {
			const now = Date.now();
			// A permit can free up before the timer for an expired entry runs.
			this.pending = this.pending.filter((entry) => {
				if (entry.job.deadline > now && (entry.lockDeadline ?? Infinity) > now)
					return true;
				clearTimeout(entry.timer);
				this.outstanding--;
				entry.reject(new DatabaseFailure("TIMEOUT"));
				return false;
			});
			let first: Waiting<J, T> | undefined;
			let leastActive = 2,
				next = Infinity;
			for (const entry of this.pending) {
				const active = this.credentials.get(entry.job.credential) ?? 0;
				if (active >= leastActive || this.licenses.has(entry.job.licenseId))
					continue;
				const available = this.blockedUntil.get(entry.job.licenseId) ?? 0;
				if (available > now) {
					next = Math.min(next, available);
					continue;
				}
				first = entry;
				leastActive = active;
				if (active === 0) break;
			}
			if (!first) {
				if (Number.isFinite(next)) this.schedule(next - now);
				return;
			}
			const batch = this.take(first, now);
			this.running++;
			this.credentials.set(first.job.credential, leastActive + 1);
			void this.dispatch(batch).finally(() => {
				this.running--;
				const active = (this.credentials.get(first.job.credential) ?? 1) - 1;
				if (active) this.credentials.set(first.job.credential, active);
				else this.credentials.delete(first.job.credential);
				for (const entry of batch) this.licenses.delete(entry.job.licenseId);
				this.flush();
			});
		}
	}

	private take(first: Waiting<J, T>, now: number) {
		// Select the first slot explicitly. A previously skipped competing entry
		// must not replace it when the remaining queue is filtered.
		const batch = [first];
		this.licenses.add(first.job.licenseId);
		const together = first.groupable && first.job.deadline - now >= 1000;
		let earliest = first.job.deadline;
		let latest = first.job.deadline;
		this.pending = this.pending.filter((entry) => {
			if (entry === first) return false;
			if (
				!together ||
				!entry.groupable ||
				(this.blockedUntil.get(entry.job.licenseId) ?? 0) > now ||
				batch.length === 16 ||
				entry.job.credential !== first.job.credential ||
				entry.job.deadline - now < 1000 ||
				Math.max(latest, entry.job.deadline) -
					Math.min(earliest, entry.job.deadline) >
					200 ||
				this.licenses.has(entry.job.licenseId)
			)
				return true;
			this.licenses.add(entry.job.licenseId);
			batch.push(entry);
			earliest = Math.min(earliest, entry.job.deadline);
			latest = Math.max(latest, entry.job.deadline);
			return false;
		});
		for (const entry of batch) clearTimeout(entry.timer);
		return batch;
	}

	private async dispatch(batch: Waiting<J, T>[]) {
		const first = batch[0]!;
		try {
			if (batch.length === 1) {
				const started = Date.now();
				const result = await this.single(first.job);
				if (result === "busy") {
					// A known rolled-back lock attempt can wait outside the pool.
					first.lockDeadline ??= started + 5000;
					this.blockedUntil.set(first.job.licenseId, Date.now() + 20);
					first.groupable = false;
					this.enqueue(first);
				} else {
					this.outstanding--;
					first.resolve(result);
				}
				return;
			}
			const jobs = batch.map(({ job }) => job);
			const outcomes = await this.group(
				jobs,
				Math.min(...jobs.map(({ deadline }) => deadline)),
			);
			if (outcomes.length !== batch.length)
				throw new Error("Incomplete consumption batch");
			const now = Date.now();
			for (const [index, entry] of batch.entries()) {
				const outcome = outcomes[index]!;
				if (outcome === "isolated" || outcome === "skipped") {
					entry.groupable =
						outcome === "skipped" &&
						(entry.groupSkips ?? 0) < 2 &&
						entry.job.deadline - now >= 1000;
					if (outcome === "skipped") entry.lockDeadline ??= now + 5000;
					if (entry.groupable) {
						entry.groupSkips = (entry.groupSkips ?? 0) + 1;
						this.blockedUntil.set(
							entry.job.licenseId,
							now + 2 ** entry.groupSkips,
						);
					}
					this.enqueue(entry);
				} else {
					this.outstanding--;
					if ("error" in outcome) entry.reject(outcome.error);
					else entry.resolve(outcome.result);
				}
			}
		} catch (error) {
			this.outstanding -= batch.length;
			for (const entry of batch) entry.reject(error);
		}
	}
}
