import { DatabaseFailure } from "../http/HttpError";

type Reader<K, V> = {
	key: K;
	deadline: number;
	resolve: (value: V) => void;
	reject: (error: unknown) => void;
	timer: ReturnType<typeof setTimeout>;
};

/** Combine concurrent reads before taking their snapshot. Never reuse a result across batches. */
export class ReadBatch<K, V> {
	private readonly pending = new Set<Reader<K, V>>();
	private flushTimer?: ReturnType<typeof setTimeout>;
	private active = 0;

	constructor(
		private readonly lookup: (keys: K[], deadline: number) => Promise<V[]>,
	) {}

	get(key: K, deadline = Date.now() + 14000): Promise<V> {
		const remaining = deadline - Date.now();
		if (!Number.isSafeInteger(remaining) || remaining <= 0)
			return Promise.reject(new DatabaseFailure("TIMEOUT"));
		return new Promise((resolve, reject) => {
			const reader: Reader<K, V> = {
				key,
				deadline,
				resolve,
				reject,
				timer: setTimeout(() => {
					this.pending.delete(reader);
					reject(new DatabaseFailure("TIMEOUT"));
				}, remaining),
			};
			this.pending.add(reader);
			this.schedule();
		});
	}

	private schedule() {
		// When the pool is busy, collect later arrivals for the next snapshot
		// instead of filling the reservation queue with nearly empty batches.
		if (this.active >= 2 || !this.pending.size) return;
		if (this.pending.size >= 32) void this.flush();
		else this.flushTimer ??= setTimeout(() => void this.flush(), 1);
	}

	private async flush() {
		clearTimeout(this.flushTimer);
		this.flushTimer = undefined;
		const now = Date.now();
		const readers: Reader<K, V>[] = [];
		for (const reader of this.pending) {
			this.pending.delete(reader);
			if (reader.deadline > now) readers.push(reader);
			else {
				clearTimeout(reader.timer);
				reader.reject(new DatabaseFailure("TIMEOUT"));
			}
			if (readers.length === 32) break;
		}
		this.active++;
		try {
			if (!readers.length) return;
			const values = await this.lookup(
				readers.map((reader) => reader.key),
				Math.max(...readers.map((reader) => reader.deadline)),
			);
			if (values.length !== readers.length)
				throw new Error("Incomplete batch read");
			const finished = Date.now();
			readers.forEach((reader, index) => {
				if (finished >= reader.deadline)
					reader.reject(new DatabaseFailure("TIMEOUT"));
				else reader.resolve(values[index]!);
			});
		} catch (error) {
			for (const reader of readers) reader.reject(error);
		} finally {
			for (const reader of readers) clearTimeout(reader.timer);
			this.active--;
			this.schedule();
		}
	}
}
