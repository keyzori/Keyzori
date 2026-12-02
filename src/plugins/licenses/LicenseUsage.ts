import { and, eq, sql } from "drizzle-orm";
import { usageOperations } from "../../core/database/schema/usageOperations";
import { licenses } from "../../core/database/schema/licenses";
import { groups } from "../../core/database/schema/groups";
import { users } from "../../core/database/schema/users";
import { settings } from "../../core/database/schema/settings";
import { HttpError } from "../../core/http/HttpError";
import { InputPolicy } from "../../core/http/InputPolicy";
import type { AuthService } from "../../core/auth/AuthService";
import type { Database } from "../../core/database/Database";
import type { IdempotencyService } from "../../core/security/IdempotencyService";
import type { AuditService } from "../audits/AuditService";
import { eligibilityColumns, type Eligibility } from "../validate/Eligibility";
import { meterRowsColumn } from "../validate/ValidationSnapshot";
import type { EventService } from "../webhooks/EventService";
import type { LicenseContext } from "./LicenseContext";
import type { MeterService } from "./MeterService";
import type { $MeterAdjustment, $UsageConsume } from "../../types/licenses";
import type { $Operation } from "../../types/operation";
import type { $Transaction } from "../../types/database";

/** Read under the licence row lock so a queued request sees the previous commit. */
export async function readUsageSnapshot(
	tx: $Transaction,
	licenseId: string,
	principalId: string,
	key: string,
	hardwareId: string | undefined,
	clientIp: string,
) {
	const [snapshot] = await tx
		.select({
			...eligibilityColumns(hardwareId, clientIp),
			now: sql<Date>`clock_timestamp()`,
			meters: meterRowsColumn(),
			receipt: {
				id: usageOperations.id,
				groupId: usageOperations.groupId,
				fingerprint: usageOperations.fingerprint,
				createdAt: usageOperations.createdAt,
				entries: usageOperations.entries,
			},
		})
		.from(licenses)
		.leftJoin(groups, eq(groups.id, licenses.groupId))
		.leftJoin(users, eq(users.id, licenses.userId))
		.leftJoin(settings, eq(settings.id, 1))
		.leftJoin(
			usageOperations,
			and(
				eq(usageOperations.licenseId, licenses.id),
				eq(usageOperations.principalId, principalId),
				eq(usageOperations.idempotencyKey, key),
			),
		)
		.where(eq(licenses.id, licenseId));
	if (!snapshot) throw new Error("Locked licence is missing");
	return snapshot;
}

/** Atomic counter mutations and accepted-operation receipts. */
export class LicenseUsage {
	private readonly input = new InputPolicy();
	constructor(
		private readonly database: Database,
		private readonly auth: AuthService,
		private readonly audit: AuditService,
		private readonly events: EventService,
		private readonly idempotency: IdempotencyService,
		private readonly meters: MeterService,
		private readonly eligibility: Eligibility,
		private readonly context: LicenseContext,
	) {}

	async consume(input: $UsageConsume, operation: $Operation) {
		this.auth.require(operation.principal, "usage:consume");
		this.input.jsonText(input);
		const key = this.input.idempotency(operation.idempotencyKey, true);
		if (!key) throw new HttpError("INVALID_REQUEST");
		const fingerprint = this.idempotency.fingerprint(input);
		const targets = this.context.targets(
			operation,
			"usage:consume",
			[input.licenseId],
			{
				id: licenses.id,
				enabled: licenses.enabled,
				disabledReason: licenses.disabledReason,
				groupId: licenses.groupId,
				userId: licenses.userId,
				expiresAt: licenses.expiresAt,
				deviceLimit: licenses.deviceLimit,
				ipLimit: licenses.ipLimit,
				allowedIps: licenses.allowedIps,
			},
		);
		return this.database.idempotentTransaction(
			async (tx) => {
				await targets.authorize(tx);
				const { principal, rows } = targets.state(tx);
				const license = rows[0];
				if (!license) throw new HttpError("NOT_FOUND");
				// A waiting licence lock can see a newer version. Start a fresh statement
				// after acquiring it to see the winning receipt, counters and policy.
				const snapshot = await readUsageSnapshot(
					tx,
					license.id,
					principal.id,
					key,
					input.hardwareId,
					operation.clientIp,
				);
				const { now, receipt: existing } = snapshot;
				this.auth.requireUnexpired(principal, now);
				const decision = await this.eligibility.decide(
					tx,
					license,
					input,
					operation.clientIp,
					now,
					snapshot,
				);
				if (decision.code !== "VALID")
					throw new HttpError("CONFLICT", {
						license: decision.code,
						reason: decision.message,
					});
				if (existing) {
					this.auth.requireGroup(principal, existing.groupId);
					if (existing.fingerprint !== fingerprint)
						throw new HttpError("IDEMPOTENCY_KEY_REUSED");
					return {
						data: {
							id: existing.id,
							licenseId: license.id,
							consumedAt: existing.createdAt.toISOString(),
							replayed: true,
							entries: existing.entries,
						},
					};
				}
				const evidence = {
					...this.context.evidence(operation, license.id),
					groupId: license.groupId,
				};
				const counters = await this.meters.resetDue(
					tx,
					snapshot.meters,
					evidence,
					now,
				);
				const entries = await this.meters.consume(
					tx,
					counters,
					input.usage,
					evidence,
					now,
				);
				const id = Bun.randomUUIDv7();
				const receipt = tx.$with("accepted_usage").as(
					tx.insert(usageOperations).values({
						id,
						licenseId: license.id,
						groupId: license.groupId,
						principalId: principal.id,
						idempotencyKey: key,
						fingerprint,
						requestId: operation.requestId,
						entries,
						createdAt: now,
					}),
				);
				const audit = tx.$with("usage_audit").as(
					this.audit.insert(
						tx,
						{
							...evidence,
							action: "usage.consumed",
							after: { operationId: id, entries },
						},
						license.groupId,
					),
				);
				await this.events.emit(
					tx,
					"usage.consumed",
					{ licenseId: license.id, groupId: license.groupId, operationId: id },
					now,
					{},
					[receipt, audit],
				);
				return {
					data: {
						id,
						licenseId: license.id,
						consumedAt: now.toISOString(),
						replayed: false,
						entries,
					},
				};
			},
			"read",
			operation.deadlineAt,
		);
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
