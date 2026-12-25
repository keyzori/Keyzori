import { and, eq, sql } from "drizzle-orm";
import { usageOperations } from "../../core/database/schema/usageOperations";
import { licenses } from "../../core/database/schema/licenses";
import { groups } from "../../core/database/schema/groups";
import { users } from "../../core/database/schema/users";
import { settings } from "../../core/database/schema/settings";
import type { $Transaction } from "../../types/database";
import { eligibilityColumns } from "../validate/Eligibility";
import { meterRowsColumn } from "../validate/ValidationSnapshot";

type Lookup = {
	slot: number;
	id: string;
	key: string;
	hardware?: string;
	ip: string;
};

const columns = {
	slot: sql<number>`submitted.slot`,
	now: sql<Date>`clock_timestamp()`,
	license: {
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
	...eligibilityColumns(sql`submitted.hardware`, sql`submitted.ip`),
	meters: meterRowsColumn(),
	receipt: {
		id: usageOperations.id,
		groupId: usageOperations.groupId,
		fingerprint: usageOperations.fingerprint,
		createdAt: usageOperations.createdAt,
		entries: usageOperations.entries,
	},
};

/** The caller supplies only licence IDs it already holds. The statement sees preceding commits. */
export function readUsageSnapshots(
	tx: $Transaction,
	lookups: Lookup[],
	principalId: string,
) {
	return tx
		.select(columns)
		.from(
			sql`jsonb_to_recordset(${JSON.stringify(lookups)}::text::jsonb)
			as submitted(slot integer, id uuid, key text, hardware text, ip text)`,
		)
		.innerJoin(licenses, sql`${licenses.id} = submitted.id`)
		.leftJoin(groups, eq(groups.id, licenses.groupId))
		.leftJoin(users, eq(users.id, licenses.userId))
		.leftJoin(settings, eq(settings.id, 1))
		.leftJoin(
			usageOperations,
			and(
				eq(usageOperations.licenseId, licenses.id),
				eq(usageOperations.principalId, principalId),
				sql`${usageOperations.idempotencyKey} = submitted.key`,
			),
		);
}

export async function readUsageSnapshot(
	tx: $Transaction,
	licenseId: string,
	principalId: string,
	key: string,
	hardwareId: string | undefined,
	clientIp: string,
) {
	const [snapshot] = await readUsageSnapshots(
		tx,
		[{ slot: 0, id: licenseId, key, hardware: hardwareId, ip: clientIp }],
		principalId,
	);
	if (!snapshot) throw new Error("Locked licence is missing");
	return snapshot;
}
export type UsageSnapshot = Awaited<ReturnType<typeof readUsageSnapshot>>;
