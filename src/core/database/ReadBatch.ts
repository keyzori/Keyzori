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
	private pending: Reader<K, V>[] = [];
	private flushTimer?: ReturnType<typeof setTimeout>;

	constructor(
		private readonly lookup: (keys: K[], deadline: number) => Promise<V[]>,
	) {}

	get(key: K, deadline = Date.now() + 14000): Promise<V> {
		const remaining = deadline - Date.now();
		if (!Number.isSafeInteger(remaining) || remaining <= 0)
			return Promise.reject(new DatabaseFailure("TIMEOUT"));
		return new Promise((resolve, reject) => {
			const timer = setTimeout(
				() => reject(new DatabaseFailure("TIMEOUT")),
				remaining,
			);
			this.pending.push({ key, deadline, resolve, reject, timer });
			if (this.pending.length === 32) void this.flush();
			else this.flushTimer ??= setTimeout(() => void this.flush(), 1);
		});
	}

	private async flush() {
		clearTimeout(this.flushTimer);
		this.flushTimer = undefined;
		const batch = this.pending;
		this.pending = [];
		const now = Date.now();
		const readers = batch.filter((reader) => reader.deadline > now);
		if (!readers.length) return;
		try {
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
		}
	}
}
