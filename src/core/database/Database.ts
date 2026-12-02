import { SQL, type ReservedSQL } from "bun";
import { drizzle } from "drizzle-orm/bun-sql";
import { bunSqlPgCodecs } from "drizzle-orm/bun-sql/postgres/codecs";
import { sql } from "drizzle-orm";
import type { $Transaction } from "../../types/database";
import { DatabaseFailure, HttpError } from "../http/HttpError";
import { Replay } from "../security/Replay";
import type { Metrics } from "../observability/Metrics";

type Topology = "read" | "write" | "none";
const requestBudget = {
	total: 14000,
	reserve: 14000,
	statement: 12000,
	lock: 5000,
};
const schemaBudgets = {
	verify: { total: 10000, reserve: 5000, statement: 5000, lock: 5000 },
	migrate: { total: 120000, reserve: 5000, statement: 60000, lock: 10000 },
	restore: { total: 120000, reserve: 5000, statement: 60000, lock: 10000 },
};

export class Database {
	readonly client;
	readonly orm;
	private readonly codecs;
	constructor(
		url: string,
		readonly poolSize = 10,
		private readonly metrics?: Metrics,
	) {
		this.client = new SQL(url, {
			max: poolSize,
			// Drizzle's int8 sequence/revision columns are declared in bigint mode.
			// Bun otherwise returns strings, including for the reserved-session path.
			bigint: true,
			connectionTimeout: 3,
			idleTimeout: 30,
			connection: {
				search_path: "public, pg_temp",
				default_transaction_isolation: "read committed",
				statement_timeout: "12000",
				lock_timeout: "5000",
				idle_in_transaction_session_timeout: "15000",
			},
		});
		this.codecs = bunSqlPgCodecs(this.client);
		this.orm = drizzle({ client: this.client, codecs: this.codecs });
	}
	async ping(deadlineAt = Date.now() + 4000) {
		await this.transaction(
			async (tx) => {
				await tx.execute(sql`select 1`);
			},
			"none",
			Math.min(deadlineAt, Date.now() + 4000),
		);
		return true;
	}
	async transaction<T>(
		work: (tx: $Transaction) => Promise<T>,
		topology: Topology = "read",
		deadlineAt?: number,
	) {
		try {
			return await this.bounded(work, topology, requestBudget, deadlineAt);
		} catch (error) {
			throw this.failure(error);
		}
	}
	/** Offline operations have their own wall-clock budget, including BEGIN and COMMIT. */
	schemaTransaction<T>(
		mode: keyof typeof schemaBudgets,
		work: (tx: $Transaction) => Promise<T>,
		deadlineAt?: number,
	) {
		return this.bounded(work, "none", schemaBudgets[mode], deadlineAt);
	}
	private async bounded<T>(
		work: (tx: $Transaction) => Promise<T>,
		topology: Topology,
		budget: typeof requestBudget,
		deadlineAt?: number,
	) {
		if (deadlineAt !== undefined && !Number.isSafeInteger(deadlineAt))
			throw new Error("Invalid database deadline");
		const deadline = Math.min(
			deadlineAt ?? Infinity,
			Date.now() + budget.total,
		);
		try {
			return await this.withReservation(
				deadline,
				budget.reserve,
				async (reserved) => {
					let callbackFinished: Promise<unknown> = Promise.resolve();
					try {
						return await drizzle({
							client: reserved,
							codecs: this.codecs,
						}).transaction((tx) => {
							const workResult = (async () => {
								const remaining = this.remaining(deadline);
								const lock =
									topology === "write"
										? sql`, pg_advisory_xact_lock(6284, 1)`
										: topology === "read"
											? sql`, pg_advisory_xact_lock_shared(6284, 1)`
											: sql``;
								await tx.execute(sql`select
					case when current_setting('server_version_num')::integer >= 170000 then
						set_config('transaction_timeout', ${`${remaining}ms`}, true) end,
					set_config('statement_timeout', ${`${Math.min(budget.statement, remaining)}ms`}, true),
					set_config('lock_timeout', ${`${Math.min(budget.lock, remaining)}ms`}, true)${lock}`);
								this.remaining(deadline);
								const result = await work(tx);
								this.remaining(deadline);
								return result;
							})();
							callbackFinished = workResult.catch(() => undefined);
							return workResult;
						});
					} finally {
						await callbackFinished;
					}
				},
			);
		} catch (error) {
			if (Date.now() >= deadline) throw new DatabaseFailure("TIMEOUT");
			const cause = this.unavailable(error);
			if (cause) throw new DatabaseFailure(cause);
			if (error instanceof Replay) this.metrics?.transactionRollback("replay");
			else if (error instanceof HttpError && error.status < 500)
				this.metrics?.transactionRollback("expected");
			else if (this.retryableConflict(error))
				this.metrics?.transactionRollback("conflict");
			throw error;
		}
	}
	/** A read-only wire operation. Its deadline covers both pool wait and execution. */
	async read<T>(
		work: (connection: ReservedSQL) => Promise<T>,
		deadlineAt?: number,
	) {
		if (deadlineAt !== undefined && !Number.isSafeInteger(deadlineAt))
			throw new Error("Invalid database deadline");
		const deadline = Math.min(
			deadlineAt ?? Infinity,
			Date.now() + requestBudget.total,
		);
		try {
			const result = await this.withReservation(
				deadline,
				requestBudget.reserve,
				work,
			);
			this.remaining(deadline);
			return result;
		} catch (error) {
			const cause =
				Date.now() >= deadline ? "TIMEOUT" : this.unavailable(error);
			throw this.failure(cause ? new DatabaseFailure(cause) : error);
		}
	}
	private async withReservation<T>(
		deadline: number,
		reserveMs: number,
		work: (connection: ReservedSQL) => Promise<T>,
	) {
		using reserved = await this.client.reserve({
			signal: AbortSignal.timeout(
				Math.min(reserveMs, this.remaining(deadline)),
			),
		});
		let closing: Promise<void> | undefined;
		const timer = setTimeout(() => {
			closing = reserved.close({ timeout: 0 }).catch(() => undefined);
		}, this.remaining(deadline));
		try {
			return await work(reserved);
		} finally {
			clearTimeout(timer);
			await closing;
		}
	}
	private failure(error: unknown) {
		// Replay deliberately unwinds the transaction; rejected domain operations
		// likewise say nothing about database health. Count final failures once.
		if (this.retryableConflict(error))
			return new HttpError("SERVICE_UNAVAILABLE");
		if (!(
			error instanceof Replay ||
			(error instanceof HttpError && error.status < 500)
		))
			this.metrics?.transactionFailure();
		return error;
	}
	private remaining(deadlineAt: number) {
		const remaining = deadlineAt - Date.now();
		if (remaining <= 0) throw new DatabaseFailure("TIMEOUT");
		return remaining;
	}
	/** Only callbacks with durable operation identity and no external effects may opt in. */
	async idempotentTransaction<T>(
		work: (tx: $Transaction) => Promise<T>,
		topology: Topology = "read",
		deadlineAt?: number,
	): Promise<T> {
		const deadline = Math.min(
			deadlineAt ?? Infinity,
			Date.now() + requestBudget.total,
		);
		for (let attempt = 0; ; attempt++) {
			try {
				return await this.bounded(work, topology, requestBudget, deadline);
			} catch (error) {
				// These errors prove rollback. Connection loss/unknown COMMIT is never retried.
				if (attempt >= 2 || !this.retryableConflict(error))
					throw this.failure(error);
				const delay = 10 * 2 ** attempt + Math.floor(Math.random() * 10);
				if (Date.now() + delay >= deadline) throw this.failure(error);
				await Bun.sleep(delay);
			}
		}
	}
	private retryableConflict(error: unknown, depth = 0): boolean {
		if (!error || typeof error !== "object" || depth > 5) return false;
		if (
			("code" in error && ["40001", "40P01"].includes(String(error.code))) ||
			("errno" in error && ["40001", "40P01"].includes(String(error.errno)))
		)
			return true;
		return "cause" in error && this.retryableConflict(error.cause, depth + 1);
	}
	private unavailable(
		error: unknown,
		depth = 0,
	): DatabaseFailure["diagnosticCause"] | undefined {
		if (depth > 5 || !error || typeof error !== "object") return;
		if ("name" in error && error.name === "TimeoutError") return "TIMEOUT";
		for (const key of ["errno", "code"] as const) {
			const code: unknown = Reflect.get(error, key);
			if (typeof code !== "string") continue;
			if (code === "53300") return "DATABASE_CAPACITY";
			if (
				["57014", "55P03", "25P04", "ERR_POSTGRES_CONNECTION_TIMEOUT"].includes(
					code,
				)
			)
				return "TIMEOUT";
			if (
				code.startsWith("08") ||
				[
					"57P01",
					"57P02",
					"57P03",
					"ERR_POSTGRES_CONNECTION_CLOSED",
					"ERR_POSTGRES_CONNECTION_REFUSED",
					"ERR_POSTGRES_EXPECTED_REQUEST",
					"ECONNREFUSED",
					"ECONNRESET",
					"ENOTFOUND",
				].includes(code)
			)
				return "CONNECTION_FAILED";
		}
		return "cause" in error
			? this.unavailable(error.cause, depth + 1)
			: undefined;
	}
	async close() {
		await this.client.close({ timeout: 5 });
	}
}
