import { and, asc, eq, sql } from "drizzle-orm";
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
import type { AuthService } from "../../core/auth/AuthService";
import type { Database } from "../../core/database/Database";
import type { $Principal } from "../../types/auth";
import type { $Transaction } from "../../types/database";
import type { $ValidationCode, $ValidationInput } from "../../types/validation";

type Lookup = {
	hash: string;
	principal: $Principal;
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
		private readonly auth: AuthService,
		private readonly eligibility: Eligibility,
		private readonly view: LicenseView,
	) {
		// Leave connections available for ordinary validation batches and other requests.
		this.fallbackLimit = Math.max(1, Math.floor(database.poolSize / 3));
	}

	async read(
		{ license, ...input }: $ValidationInput,
		principal: $Principal,
		clientIp: string,
		deadlineAt = Date.now() + 14000,
	): Promise<Result> {
		const lookup: Lookup = {
			hash: this.hasher.hash(license),
			principal,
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
				const principal = await this.auth.authorize(
					tx,
					lookup.principal,
					"licenses:validate",
				);
				const groupFilter = this.auth.groupFilter(principal, licenses.groupId);
				const [locked] = await tx
					.select({ id: licenses.id })
					.from(licenses)
					.where(and(eq(licenses.keyHash, lookup.hash), groupFilter))
					.for("share");
				const snapshot = await validationSnapshot(
					tx,
					locked?.id,
					lookup.input.hardwareId,
					lookup.clientIp,
					groupFilter,
				);
				this.auth.requireUnexpired(principal, snapshot.now);
				return this.evaluate(tx, lookup, snapshot);
			},
			"read",
			lookup.deadlineAt,
		);
	}

	private evidenceKey(principal: $Principal) {
		return principal.kind === "root"
			? "root"
			: `api:${principal.id}:${principal.credentialHash}`;
	}

	private async batch(
		lookups: Lookup[],
		_deadline: number,
	): Promise<Outcome[]> {
		const partitions = new Map<
			string,
			{ principal: $Principal; entries: { index: number; lookup: Lookup }[] }
		>();
		for (const [index, lookup] of lookups.entries()) {
			const key = this.evidenceKey(lookup.principal);
			let partition = partitions.get(key);
			if (!partition) {
				partition = { principal: lookup.principal, entries: [] };
				partitions.set(key, partition);
			}
			partition.entries.push({ index, lookup });
		}
		const outcomes: Outcome[] = new Array(lookups.length);
		await Promise.all(
			[...partitions.values()].map(async (partition) => {
				const deadline = Math.max(
					...partition.entries.map(({ lookup }) => lookup.deadlineAt),
				);
				try {
					await this.batchPartition(
						partition.principal,
						partition.entries,
						deadline,
						outcomes,
					);
				} catch (error) {
					for (const { index } of partition.entries)
						outcomes[index] = { error };
				}
			}),
		);
		return outcomes;
	}

	private async batchPartition(
		evidence: $Principal,
		entries: { index: number; lookup: Lookup }[],
		deadline: number,
		outcomes: Outcome[],
	) {
		await this.database.transaction(
			async (tx) => {
				const principal = await this.auth.authorize(
					tx,
					evidence,
					"licenses:validate",
				);
				const groupFilter = this.auth.groupFilter(principal, licenses.groupId);
				const hashes = [...new Set(entries.map((entry) => entry.lookup.hash))];
				const lock = tx
					.select({ id: licenses.id, hash: licenses.keyHash })
					.from(licenses)
					.where(
						and(
							sql`${licenses.keyHash} in (select jsonb_array_elements_text(${JSON.stringify(hashes)}::text::jsonb))`,
							groupFilter,
						),
					)
					.orderBy(asc(licenses.id))
					.for("share", { skipLocked: true });
				const snapshot = validationBatchSnapshots(
					tx,
					entries.map((entry, slot) => ({
						slot,
						hash: entry.lookup.hash,
						hardware: entry.lookup.input.hardwareId,
						ip: entry.lookup.clientIp,
					})),
					groupFilter,
				);
				// Both bound statements use this transaction's connection. Bun sends
				// them in order, so the snapshot starts after the row locks are taken.
				const [locked, snapshots] = await Promise.all([
					lock.execute(),
					snapshot.execute(),
				]);
				const ids = new Map(locked.map((row) => [row.hash, row.id]));
				if (snapshots.length !== entries.length)
					throw new Error("Incomplete validation snapshot");
				this.auth.requireUnexpired(principal, snapshots[0]!.now);
				for (const row of snapshots) {
					const entry = entries[row.slot];
					if (!entry) throw new Error("Invalid validation batch slot");
					const { index, lookup } = entry;
					if (row.license && row.license.id !== ids.get(lookup.hash))
						outcomes[index] = "busy";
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
						outcomes[index] = "isolated";
					else {
						try {
							outcomes[index] = await this.evaluate(tx, lookup, row);
						} catch (error) {
							outcomes[index] = { error };
						}
					}
				}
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
