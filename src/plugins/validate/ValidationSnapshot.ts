import { eq, getColumns, sql, type SQL } from "drizzle-orm";
import { groups } from "../../core/database/schema/groups";
import { licenses } from "../../core/database/schema/licenses";
import { meters } from "../../core/database/schema/meters";
import { settings } from "../../core/database/schema/settings";
import { users } from "../../core/database/schema/users";
import type { $Transaction } from "../../types/database";
import type { $Meter } from "../../types/meters";
import { eligibilityColumns } from "./Eligibility";

const { notes: _groupNotes, ...group } = getColumns(groups);
const { notes: _userNotes, ...user } = getColumns(users);
const { notes: _notes, keyHash: _hash, ...license } = getColumns(licenses);

type MeterJSON = {
	[K in keyof $Meter]: $Meter[K] extends Date | null
		? string | null
		: $Meter[K];
};

const meterFields = sql.join(
	Object.entries(getColumns(meters)).map(([name, column]) => {
		const value =
			column === meters.value || column === meters.limit
				? sql`${column}::text`
				: column;
		return sql`${value} as ${sql.identifier(name)}`;
	}),
	sql`, `,
);

function date(value: string | null) {
	return value === null ? null : new Date(value);
}

/** Aggregate meters separately so parent metadata is sent only once per licence. */
export function meterRowsColumn() {
	return sql`(select coalesce(json_agg(counter order by counter.name), '[]'::json)
		from (select ${meterFields} from ${meters} where ${meters.licenseId} = ${licenses.id}) as counter
	)`.mapWith((value: unknown): $Meter[] => {
		if (!Array.isArray(value)) throw new Error("Invalid meter projection");
		return (value as MeterJSON[]).map((row) => ({
			...row,
			startsAt: date(row.startsAt),
			periodStartedAt: date(row.periodStartedAt),
			nextResetAt: date(row.nextResetAt),
			lastScheduledResetAt: date(row.lastScheduledResetAt),
			lastResetAt: date(row.lastResetAt),
		}));
	});
}

const snapshotColumns = {
	slot: sql<number>`submitted.slot`,
	now: sql<Date>`statement_timestamp()`,
	license,
	group,
	user,
	meters: meterRowsColumn(),
	...eligibilityColumns(sql`submitted.hardware`, sql`submitted.ip`),
	// A skipped key that still exists must wait for its writer in a separate transaction.
	busy: sql<boolean>`case when submitted.id is null and submitted.hash is not null then exists(
		select 1 from licenses candidate where candidate.key_hash = submitted.hash
	) else false end`,
};

/** The new statement snapshot sees anything committed while acquiring the licence locks. */
function readSnapshots(tx: $Transaction, submitted: SQL) {
	return tx
		.select(snapshotColumns)
		.from(submitted)
		.leftJoin(licenses, sql`${licenses.id} = submitted.id`)
		.leftJoin(groups, eq(groups.id, licenses.groupId))
		.leftJoin(users, eq(users.id, licenses.userId))
		.leftJoin(settings, eq(settings.id, 1));
}

export async function validationSnapshot(
	tx: $Transaction,
	licenseId: string | undefined,
	hardwareId: string | undefined,
	clientIp: string,
) {
	const [row] = await readSnapshots(
		tx,
		sql`(values
		(0, ${licenseId ?? null}::uuid, null::text, ${hardwareId ?? null}::text, ${clientIp}::text)
	) as submitted(slot, id, hash, hardware, ip)`,
	);
	if (!row) throw new Error("Database time unavailable");
	return row;
}

export function validationBatchSnapshots(
	tx: $Transaction,
	lookups: {
		slot: number;
		id?: string;
		hash: string;
		hardware?: string;
		ip: string;
	}[],
) {
	return readSnapshots(
		tx,
		sql`jsonb_to_recordset(${JSON.stringify(lookups)}::text::jsonb)
		as submitted(slot integer, id uuid, hash text, hardware text, ip text)`,
	);
}

export type ValidationSnapshot = Awaited<ReturnType<typeof validationSnapshot>>;
