import { asc, eq, sql } from "drizzle-orm";
import { licenses } from "../../core/database/schema/licenses";
import { ReadBatch } from "../../core/database/ReadBatch";
import { DatabaseFailure } from "../../core/http/HttpError";
import { SecretHasher } from "../../core/security/SecretHasher";
import { Decision } from "./Decision";
import {
	validationSnapshot,
	validationBatchSnapshots,
	type ValidationSnapshot,
} from "./ValidationSnapshot";
import type { Eligibility } from "./Eligibility";
import type { LicenseView } from "../licenses/LicenseView";
import type { Database } from "../../core/database/Database";
import type { $Transaction } from "../../types/database";
import type { $ValidationCode, $ValidationInput } from "../../types/validation";

type Lookup = {
	hash: string;
	input: Omit<$ValidationInput, "license">;
	clientIp: string;
	deadlineAt: number;
};

type Result = {
	data: {
		valid: boolean;
		code: $ValidationCode;
		reason: string;
		evaluatedAt: string;
		license: Awaited<ReturnType<LicenseView["validation"]>>;
	};
};

type Outcome = Result | "busy" | "isolated" | { error: unknown };

export class ValidationReader {
	private readonly hasher = new SecretHasher();
	private readonly batches = new ReadBatch<Lookup, Outcome>(
		(lookups, deadline) => this.batch(lookups, deadline),
	);
	private readonly blocked = new Map<string, Promise<void>>();
	private readonly pendingFallbacks = new Set<() => void>();
	private activeFallbacks = 0;
	private readonly fallbackLimit;

	constructor(
		private readonly database: Database,
		private readonly eligibility: Eligibility,
		private readonly view: LicenseView,
	) {
		// Leave connections available for ordinary validation batches and other requests.
		this.fallbackLimit = Math.max(1, Math.floor(database.poolSize / 3));
	}

	async read(
		{ license, ...input }: $ValidationInput,
		clientIp: string,
		deadlineAt = Date.now() + 14000,
	): Promise<Result> {
		const lookup = {
			hash: this.hasher.hash(license),
			input,
			clientIp,
			deadlineAt,
		};
		for (;;) {
			const outcome = await this.batches.get(lookup, deadlineAt);
			if (outcome === "isolated") return this.fallback(lookup);
			if (outcome !== "busy") {
				if ("error" in outcome) throw outcome.error;
				return outcome;
			}

			// Keep one queued row-lock waiter per hot credential. Other requests
			// take fresh snapshots after it finishes, within their own deadlines.
			const waiting = this.blocked.get(lookup.hash);
			if (waiting) {
				await this.waitForKey(waiting, deadlineAt);
				continue;
			}
			return this.waitingRead(lookup);
		}
	}

	private waitingRead(lookup: Lookup) {
		const pending = this.fallback(lookup);
		const clear = () => {
			this.blocked.delete(lookup.hash);
		};
		this.blocked.set(lookup.hash, pending.then(clear, clear));
		return pending;
	}

	private async waitForKey(waiting: Promise<void>, deadline: number) {
		const remaining = deadline - Date.now();
		if (remaining <= 0) throw new DatabaseFailure("TIMEOUT");
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([
				waiting,
				new Promise<never>((_, reject) => {
					timer = setTimeout(
						() => reject(new DatabaseFailure("TIMEOUT")),
						remaining,
					);
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
	}

	private async fallback(lookup: Lookup) {
		const remaining = lookup.deadlineAt - Date.now();
		if (remaining <= 0) throw new DatabaseFailure("TIMEOUT");
		if (this.activeFallbacks < this.fallbackLimit) this.activeFallbacks++;
		else {
			await new Promise<void>((resolve, reject) => {
				const admit = () => {
					clearTimeout(timer);
					resolve();
				};
				const timer = setTimeout(() => {
					this.pendingFallbacks.delete(admit);
					reject(new DatabaseFailure("TIMEOUT"));
				}, remaining);
				this.pendingFallbacks.add(admit);
			});
		}
		try {
			return await this.single(lookup);
		} finally {
			const next = this.pendingFallbacks.values().next().value;
			if (next) {
				this.pendingFallbacks.delete(next);
				next();
			} else this.activeFallbacks--;
		}
	}

	private single(lookup: Lookup) {
		return this.database.transaction(
			async (tx) => {
				const [locked] = await tx
					.select({ id: licenses.id })
					.from(licenses)
					.where(eq(licenses.keyHash, lookup.hash))
					.for("share");
				const snapshot = await validationSnapshot(
					tx,
					locked?.id,
					lookup.input.hardwareId,
					lookup.clientIp,
				);
				return this.evaluate(tx, lookup, snapshot);
			},
			"read",
			lookup.deadlineAt,
		);
	}

	private async batch(lookups: Lookup[], deadline: number): Promise<Outcome[]> {
		return this.database.transaction(
			async (tx) => {
				const hashes = [...new Set(lookups.map((lookup) => lookup.hash))];
				const lock = tx
					.select({ id: licenses.id, hash: licenses.keyHash })
					.from(licenses)
					.where(
						sql`${licenses.keyHash} in (select jsonb_array_elements_text(${JSON.stringify(hashes)}::text::jsonb))`,
					)
					.orderBy(asc(licenses.id))
					.for("share", { skipLocked: true });
				const snapshot = validationBatchSnapshots(
					tx,
					lookups.map((lookup, slot) => ({
						slot,
						hash: lookup.hash,
						hardware: lookup.input.hardwareId,
						ip: lookup.clientIp,
					})),
				);
				// Both bound statements use this transaction's connection. Bun sends
				// them in order, so the snapshot starts after the row locks are taken.
				const [locked, snapshots] = await Promise.all([
					lock.execute(),
					snapshot.execute(),
				]);
				const ids = new Map(locked.map((row) => [row.hash, row.id]));
				const outcomes: Outcome[] = [];
				if (snapshots.length !== lookups.length)
					throw new Error("Incomplete validation snapshot");
				for (const row of snapshots) {
					const lookup = lookups[row.slot];
					if (!lookup) throw new Error("Invalid validation batch slot");
					if (row.license && row.license.id !== ids.get(lookup.hash))
						outcomes[row.slot] = "busy";
					else if (
						row.license &&
						(row.license.allowedIps.length ||
							row.storedSettings?.value?.globalDeniedIps?.length ||
							row.meters.some(
								(m) =>
									m.schedule && (!m.nextResetAt || m.nextResetAt <= row.now),
							))
					)
						// Network rules and overdue schedules need additional SQL. Evaluate
						// them under their own lock and deadline, outside this batch.
						outcomes[row.slot] = "isolated";
					else {
						try {
							outcomes[row.slot] = await this.evaluate(tx, lookup, row);
						} catch (error) {
							outcomes[row.slot] = { error };
						}
					}
				}
				return outcomes;
			},
			"read",
			deadline,
		);
	}

	private async evaluate(
		tx: $Transaction,
		lookup: Lookup,
		snapshot: ValidationSnapshot,
	): Promise<Result> {
		const decision = snapshot.license
			? await this.eligibility.decide(
					tx,
					snapshot.license,
					lookup.input,
					lookup.clientIp,
					snapshot.now,
					snapshot,
				)
			: new Decision("LICENSE_INVALID");
		return {
			data: {
				valid: decision.code === "VALID",
				...decision.response(),
				evaluatedAt: snapshot.now.toISOString(),
				license: await this.view.validation(tx, snapshot),
			},
		};
	}
}
