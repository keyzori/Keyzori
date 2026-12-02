import { sql } from "drizzle-orm";
import { usageOperations } from "../../core/database/schema/usageOperations";
import { licenses } from "../../core/database/schema/licenses";
import { audits } from "../../core/database/schema/audits";
import { HttpError } from "../../core/http/HttpError";
import { InputPolicy } from "../../core/http/InputPolicy";
import type { AuthService } from "../../core/auth/AuthService";
import type { Database } from "../../core/database/Database";
import type { IdempotencyService } from "../../core/security/IdempotencyService";
import type { AuditService } from "../audits/AuditService";
import type { Eligibility } from "../validate/Eligibility";

import type { EventService } from "../webhooks/EventService";
import type { LicenseContext } from "./LicenseContext";
import type { MeterService } from "./MeterService";
import type { $MeterAdjustment, $UsageConsume } from "../../types/licenses";
import type { $Operation } from "../../types/operation";
import type { $Transaction } from "../../types/database";

import {
	readUsageSnapshots,
	readUsageSnapshot,
	type UsageSnapshot,
} from "./UsageSnapshot";
export { readUsageSnapshot } from "./UsageSnapshot";
import { ConsumeQueue, type ChargeOutcome } from "./ConsumeQueue";
import type { $Meter, $UsageEntry } from "../../types/meters";
import type { $Principal } from "../../types/auth";

class BusyCharge extends HttpError {
	constructor() {
		super("CONFLICT");
	}
}

function lockTimedOut(error: unknown): boolean {
	for (
		let depth = 0;
		depth < 6 && typeof error === "object" && error !== null;
		depth++
	) {
		if (
			Reflect.get(error, "errno") === "55P03" ||
			Reflect.get(error, "code") === "55P03"
		)
			return true;
		error = Reflect.get(error, "cause");
	}
	return false;
}

type Charge = {
	input: $UsageConsume;
	operation: $Operation;
	key: string;
	fingerprint: string;
	licenseId: string;
	credential: string;
	deadline: number;
};
type Result = {
	data: {
		id: string;
		licenseId: string;
		consumedAt: string;
		replayed: boolean;
		entries: $UsageEntry[];
	};
};
type Accepted = {
	job: Charge;
	snapshot: UsageSnapshot;
	entries: $UsageEntry[];
	id: string;
};
/** Atomic counter mutations and accepted-operation receipts. */
export class LicenseUsage {
	private readonly input = new InputPolicy();
	private readonly queue: ConsumeQueue<Charge, Result>;
	constructor(
		private readonly database: Database,
		private readonly auth: AuthService,
		private readonly audit: AuditService,
		private readonly events: EventService,
		private readonly idempotency: IdempotencyService,
		private readonly meters: MeterService,
		private readonly eligibility: Eligibility,
		private readonly context: LicenseContext,
	) {
		this.queue = new ConsumeQueue(
			this.database.poolSize,
			(job) => this.single(job),
			(jobs, deadline) => this.group(jobs, deadline),
		);
	}

	async consume(input: $UsageConsume, operation: $Operation) {
		this.auth.require(operation.principal, "usage:consume");
		this.input.jsonText(input);
		const key = this.input.idempotency(operation.idempotencyKey, true);
		if (!key) throw new HttpError("INVALID_REQUEST");
		const fingerprint = this.idempotency.fingerprint(input);
		const principal = operation.principal;
		const job = {
			input,
			operation: { ...operation, principal: { ...principal } },
			key,
			fingerprint,
			licenseId: input.licenseId.toLowerCase(),
			credential:
				principal.kind === "root"
					? "root"
					: principal.id + ":" + principal.credentialHash,
			deadline: operation.deadlineAt ?? Date.now() + 14000,
		};
		// A single guarded UPDATE can reject one independent licence without
		// leaving another counter for that licence partially applied.
		return this.queue.get(job, Object.keys(input.usage ?? {}).length === 1);
	}

	private async single(job: Charge): Promise<Result | "busy"> {
		try {
			return await this.database.idempotentTransaction(
				async (tx) => {
					await tx.execute(sql`select set_config('lock_timeout','75ms',true)`);
					try {
						return await this.singleTransaction(tx, job);
					} catch (error) {
						// PostgreSQL 55P03 aborts this transaction before any COMMIT
						// can be sent. The scheduler can safely release and retry it.
						if (lockTimedOut(error)) throw new BusyCharge();
						throw error;
					}
				},
				"read",
				job.deadline,
			);
		} catch (error) {
			if (error instanceof BusyCharge) return "busy";
			throw error;
		}
	}

	private async singleTransaction(tx: $Transaction, job: Charge) {
		const { input, operation, key } = job;
		const targets = this.context.targets(
			operation,
			"usage:consume",
			[job.licenseId],
			{ id: licenses.id },
		);
		const principal = await targets.authorize(tx);
		const snapshot = await readUsageSnapshot(
			tx,
			job.licenseId,
			principal.id,
			key,
			input.hardwareId,
			operation.clientIp,
		);
		const replay = await this.check(tx, principal, job, snapshot);
		if (replay) return replay;
		const evidence = this.evidence(job, snapshot);
		const rows = await this.meters.resetDue(
			tx,
			snapshot.meters,
			evidence,
			snapshot.now,
		);
		const entries = await this.meters.consume(
			tx,
			rows,
			input.usage,
			evidence,
			snapshot.now,
		);
		const accepted = { job, snapshot, entries, id: Bun.randomUUIDv7() };
		await this.record(tx, [accepted]);
		return this.receipt(accepted);
	}
	private async check(
		tx: $Transaction,
		principal: $Principal,
		job: Charge,
		snapshot: UsageSnapshot,
	): Promise<Result | undefined> {
		const { license, now, receipt } = snapshot;
		this.auth.requireUnexpired(principal, now);
		const decision = await this.eligibility.decide(
			tx,
			license,
			job.input,
			job.operation.clientIp,
			now,
			snapshot,
		);
		if (decision.code !== "VALID")
			throw new HttpError("CONFLICT", {
				license: decision.code,
				reason: decision.message,
			});
		if (!receipt) return;
		this.auth.requireGroup(principal, receipt.groupId);
		if (receipt.fingerprint !== job.fingerprint)
			throw new HttpError("IDEMPOTENCY_KEY_REUSED");
		return {
			data: {
				id: receipt.id,
				licenseId: license.id,
				consumedAt: receipt.createdAt.toISOString(),
				replayed: true,
				entries: receipt.entries,
			},
		};
	}

	private evidence(job: Charge, { license }: UsageSnapshot) {
		return {
			...this.context.evidence(job.operation, license.id),
			groupId: license.groupId,
		};
	}

	private receipt({ id, snapshot, entries }: Accepted): Result {
		return {
			data: {
				id,
				licenseId: snapshot.license.id,
				consumedAt: snapshot.now.toISOString(),
				replayed: false,
				entries,
			},
		};
	}

	private async record(tx: $Transaction, accepted: Accepted[]) {
		const receipts = tx.$with("accepted_usage").as(
			tx.insert(usageOperations).values(
				accepted.map(({ id, job, snapshot, entries }) => ({
					id,
					licenseId: snapshot.license.id,
					groupId: snapshot.license.groupId,
					principalId: job.operation.principal.id,
					idempotencyKey: job.key,
					fingerprint: job.fingerprint,
					requestId: job.operation.requestId,
					entries,
					createdAt: snapshot.now,
				})),
			),
		);
		const audit = tx.$with("usage_audit").as(
			tx.insert(audits).values(
				accepted.map(({ id, job, snapshot, entries }) =>
					this.audit.row(
						{
							...this.evidence(job, snapshot),
							action: "usage.consumed",
							after: { operationId: id, entries },
						},
						snapshot.license.groupId,
					),
				),
			),
		);
		const events = accepted.map(({ id, snapshot }) => ({
			licenseId: snapshot.license.id,
			groupId: snapshot.license.groupId,
			operationId: id,
			now: snapshot.now,
		}));
		const first = events[0]!;
		if (events.length === 1) {
			const { now, ...data } = first;
			await this.events.emit(tx, "usage.consumed", data, now, {}, [
				receipts,
				audit,
			]);
		} else await this.events.consumed(tx, events, [receipts, audit]);
	}

	private async group(
		jobs: Charge[],
		deadline: number,
	): Promise<ChargeOutcome<Result>[]> {
		let callbackCompleted = false;
		try {
			return await this.database.transaction(
				async (tx) => {
					// A blocked credential or event resource must not hold unrelated charges
					// through the normal five-second lock timeout.
					await tx.execute(
						sql`select set_config('lock_timeout', '75ms', true)`,
					);
					let principal: $Principal;
					try {
						principal = await this.auth.authorize(
							tx,
							jobs[0]!.operation.principal,
							"usage:consume",
						);
					} catch (error) {
						if (error instanceof HttpError && error.status < 500) {
							callbackCompleted = true;
							return jobs.map(() => ({ error }));
						}
						throw error;
					}
					const outcomes = await this.applyGroup(tx, jobs, principal);
					callbackCompleted = true;
					return outcomes;
				},
				"read",
				deadline,
			);
		} catch (error) {
			// COMMIT is sent only after the callback returns. An error after that
			// point may be a lost acknowledgement and must go back to the caller.
			if (callbackCompleted) throw error;
			return jobs.map(() => "isolated");
		}
	}

	private async applyGroup(
		tx: $Transaction,
		jobs: Charge[],
		principal: $Principal,
	): Promise<ChargeOutcome<Result>[]> {
		const visible =
			this.auth.groupFilter(principal, licenses.groupId) ?? sql`true`;
		const locks = await tx.execute<{
			id: string;
			state: "held" | "skipped" | "missing";
		}>(sql`
			with requested as (
				select jsonb_array_elements_text(${JSON.stringify(jobs.map((job) => job.licenseId))}::text::jsonb)::uuid as id
			), locked as (
				select ${licenses.id} from ${licenses} join requested on requested.id = ${licenses.id}
				where ${visible} order by ${licenses.id} for update of ${licenses} skip locked
			)
			select requested.id, case when locked.id is not null then 'held'
				when exists (select 1 from ${licenses} where ${licenses.id} = requested.id and ${visible})
				then 'skipped' else 'missing' end as state
			from requested left join locked using (id)`);
		const states = new Map(locks.map(({ id, state }) => [id, state]));
		const lookups = jobs.flatMap((job, slot) =>
			states.get(job.licenseId) === "held"
				? [
						{
							slot,
							id: job.licenseId,
							key: job.key,
							hardware: job.input.hardwareId,
							ip: job.operation.clientIp,
						},
					]
				: [],
		);
		const snapshots = lookups.length
			? await readUsageSnapshots(tx, lookups, principal.id)
			: [];
		const outcomes: ChargeOutcome<Result>[] = jobs.map(({ licenseId }) => {
			switch (states.get(licenseId)) {
				case "held":
					return "isolated";
				case "skipped":
					return "skipped";
				case "missing":
					return { error: new HttpError("NOT_FOUND") };
				default:
					throw new Error("Missing licence lock result");
			}
		});
		const ready: {
			job: Charge;
			snapshot: UsageSnapshot;
			row: $Meter;
			delta: string;
		}[] = [];
		for (const snapshot of snapshots) {
			const job = jobs[snapshot.slot]!;
			if (
				snapshot.license.allowedIps.length ||
				snapshot.storedSettings?.value?.globalDeniedIps?.length ||
				snapshot.meters.some(
					(m) =>
						m.schedule && (!m.nextResetAt || m.nextResetAt <= snapshot.now),
				)
			)
				continue;
			try {
				const replay = await this.check(tx, principal, job, snapshot);
				if (replay) {
					outcomes[snapshot.slot] = { result: replay };
					continue;
				}
				const increments = this.meters.validateUsage(
					snapshot.meters,
					job.input.usage,
					snapshot.now,
				);
				const [increment] = increments;
				if (increments.length === 1 && increment)
					ready.push({ job, snapshot, ...increment });
			} catch (error) {
				outcomes[snapshot.slot] = { error };
			}
		}
		if (ready.length) {
			const changed = await this.meters.increment(tx, ready);
			const accepted: Accepted[] = [];
			for (const { job, snapshot, row, delta } of ready) {
				try {
					const entry = await this.meters.appliedEntry(
						tx,
						row,
						delta,
						changed.get(row.id),
						this.evidence(job, snapshot),
						snapshot.now,
					);
					const acceptedJob = {
						id: Bun.randomUUIDv7(),
						job,
						snapshot,
						entries: [entry],
					};
					accepted.push(acceptedJob);
					outcomes[snapshot.slot] = { result: this.receipt(acceptedJob) };
				} catch (error) {
					// A skipped guard changed no row. Any error decoding an UPDATED
					// row must roll the transaction back before isolating the charge.
					if (changed.has(row.id)) throw error;
					outcomes[snapshot.slot] = { error };
				}
			}
			if (accepted.length) await this.record(tx, accepted);
		}
		return outcomes;
	}

	async adjust(input: $MeterAdjustment, operation: $Operation) {
		this.auth.require(operation.principal, "usage:adjust");
		const ids = this.input.ids(input.ids);
		const targets = this.context.targets(operation, "usage:adjust", ids, {
			id: licenses.id,
			groupId: licenses.groupId,
		});
		return this.idempotency.admin(
			operation,
			"license.meter.adjust",
			input,
			async (tx) => {
				const { rows: locked, principal } = targets.state(tx);
				const now = await this.context.now(tx, principal);
				for (const row of locked)
					await this.meters.adjust(
						tx,
						row.id,
						input.name,
						input.action,
						input.value,
						{
							...this.context.evidence(operation, row.id, input.reason),
							groupId: row.groupId,
						},
						now,
					);
				return { data: { ids } };
			},
			{
				authorize: targets.authorize,
			},
		);
	}
}
