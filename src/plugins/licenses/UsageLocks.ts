import { sql, type SQL } from "drizzle-orm";
import { licenses } from "../../core/database/schema/licenses";
import type { $Transaction } from "../../types/database";

// Two-integer advisory keys in namespace 6285 serialise charges per licence.
// A hash collision only adds contention. Policy changes still need the licence row lock.
function usageLockKey(id: SQL) {
	return sql`6285, hashtext((${id})::uuid::text)`;
}

export async function lockUsageView(
	tx: $Transaction,
	licenseId: string,
): Promise<void> {
	await tx.execute(
		sql`select pg_advisory_xact_lock_shared(${usageLockKey(sql`${licenseId}`)})`,
	);
}

export function lockCharges(
	tx: $Transaction,
	ids: string[],
	visible: SQL | undefined,
	skipLocked: boolean,
) {
	const scope = visible ?? sql`true`;
	const locking = skipLocked ? sql`skip locked` : sql``;
	return tx.execute<{ id: string; state: "held" | "skipped" | "missing" }>(sql`
		with requested as (
			select jsonb_array_elements_text(${JSON.stringify(ids)}::text::jsonb)::uuid as id
		), locked as materialized (
			select ${licenses.id} from ${licenses} join requested on requested.id = ${licenses.id}
			where ${scope} order by ${licenses.id} for share of ${licenses} ${locking}
		)
		select requested.id, case
			when locked.id is not null then case
				when pg_try_advisory_xact_lock(${usageLockKey(sql`locked.id`)}) then 'held'
				else 'skipped' end
			when exists (select 1 from ${licenses} where ${licenses.id} = requested.id and ${scope})
				then 'skipped' else 'missing' end as state
		from requested left join locked using (id) order by requested.id`);
}
