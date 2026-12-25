import {
	and,
	asc,
	eq,
	getColumns,
	gt,
	inArray,
	isNull,
	lte,
	notInArray,
	sql,
} from "drizzle-orm";
import type { Database } from "../../core/database/Database";
import type { SettingsService } from "../settings/SettingsService";
import type { AuthService } from "../../core/auth/AuthService";
import type { Redis } from "../../core/redis/Redis";
import { activityEvents, eventState } from "../../core/database/schema/events";
import { audits } from "../../core/database/schema/audits";
import { webhooks } from "../../core/database/schema/webhooks";
import { HttpError } from "../../core/http/HttpError";
import { ResourceQuery } from "../../core/http/ResourceQuery";
import type { $Principal } from "../../types/auth";
import type { $Operation } from "../../types/operation";
import {
	allowedEvents,
	historicalGroupFilter,
} from "../../core/auth/EventAuthorization";
import { readStoredEvent } from "../webhooks/EventService";
import type { $PublishedEvent } from "../../types/webhooks";
import { activityOptions, type ActivityOptions } from "./options";
import { Check } from "typebox/value";
import { activitySubscribeSchema } from "./model";
import { resetEventEpoch } from "./EventEpoch";
import type { Metrics } from "../../core/observability/Metrics";
import { transportBufferedBytes } from "./SocketQueue";

type Socket = {
	id: string;
	/** Elysia's native socket, when exposed; queue sampling is capability-checked. */
	raw?: unknown;
	send(value: unknown): number;
	close(code?: number, reason?: string): void;
};
type Session = {
	socket: Socket;
	principal: $Principal;
	ip: string;
	cursor?: string;
	readyCursor?: string;
	timer?: ReturnType<typeof setTimeout>;
	watchdog?: ReturnType<typeof setTimeout>;
	leaseWatchdog?: ReturnType<typeof setTimeout>;
	subscribed: boolean;
	admission?: Promise<void>;
	leasedAt: number;
	expiresAt: number;
	lifetimeDeadline: number;
	stopped: boolean;
	queuedFrames: number;
	queuedBytes: number;
};

export class ActivityService {
	private readonly sessions = new Map<string, Session>();
	private readonly pending = new Set<Promise<void>>();
	private queuedFrames = 0;
	private queuedBytes = 0;
	private readonly options;
	private stopped = false;
	constructor(
		private readonly database: Pick<Database, "transaction">,
		private readonly auth: AuthService,
		private readonly redis: Pick<Redis, "send">,
		readonly origins: string[] = [],
		private readonly maxStreams = 100,
		options: ActivityOptions = {},
		private readonly metrics?: Pick<Metrics, "setGauge"> & {
			streamBackpressureClose?(): void;
		},
		private readonly settings?: Pick<SettingsService, "read">,
		private readonly publicationDatabase = database,
	) {
		this.options = activityOptions(options);
		if (!Number.isSafeInteger(maxStreams) || maxStreams < 1)
			throw new Error("Invalid activity stream limit");
		this.metrics?.setGauge("keyzori_streams_active", 0);
		this.metrics?.setGauge("keyzori_stream_queue_messages", 0);
		this.metrics?.setGauge("keyzori_stream_queue_bytes", 0);
	}

	/** Short serialized publication; never includes domain mutations or network sends. */
	async publish(limit = 100, deadlineAt?: number) {
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
			throw new RangeError("Invalid publication batch limit");
		return this.publicationDatabase.transaction(
			async (tx) => {
				const [state] = await tx
					.select()
					.from(eventState)
					.where(eq(eventState.id, 1))
					.for("update");
				if (!state) throw new Error("Event state unavailable");
				const [batch] = await tx.execute<{ count: number }>(sql`
				with pending as (
					select id, ordinal from ${activityEvents}
					where sequence is null order by ordinal limit ${limit}
				), numbered as (
					select id, row_number() over (order by ordinal) as position from pending
				), clock as materialized (
					select clock_timestamp() as now
				), published as (
					update ${activityEvents} as event
					set sequence = ${state.sequence.toString()}::bigint + numbered.position,
						published_at = clock.now
					from numbered cross join clock where event.id = numbered.id
					returning 1
				)
				select count(*)::integer as count from published
			`);
				if (!batch) throw new Error("Publication count unavailable");
				if (batch.count)
					await tx
						.update(eventState)
						.set({ sequence: state.sequence + BigInt(batch.count) })
						.where(eq(eventState.id, 1));
				return batch.count;
			},
			"read",
			deadlineAt,
		);
	}

	/**
	 * Capture BEFORE listing resources, then replay from this cursor. Independent
	 * list pages are non-atomic; this is not a database snapshot/export protocol.
	 * Events are invalidations: re-read their authorized subjects, deduplicate by id,
	 * and keep the highest processed resource.revision. Serialize each subject's
	 * refetches (or discard stale completions). Never overwrite current state with a
	 * historical payload. Save a cursor only after its invalidations are processed.
	 * A 410 (retention, grants or epoch change) restarts this flow.
	 */
	async watermark(operation: $Operation, subscription = false) {
		return this.database.transaction(
			async (tx) => {
				const principal = await this.auth.authorize(
					tx,
					operation.principal,
					subscription ? "events:subscribe" : "events:read",
				);
				const [state] = await tx
					.select()
					.from(eventState)
					.where(eq(eventState.id, 1))
					.for("share");
				if (!state) throw new HttpError("SERVICE_UNAVAILABLE");
				return {
					data: {
						protocol: "invalidation-refetch" as const,
						stateConsistency: "non-atomic" as const,
						epoch: state.epoch,
						sequence: String(state.sequence),
						retainedAfter: String(state.retainedAfter),
						cursor: this.encode(
							state.epoch,
							state.sequence,
							this.binding(principal),
						),
					},
				};
			},
			"read",
			operation.deadlineAt,
		);
	}

	/** Privileged operational gauges; no event payloads or resource identifiers. */
	async backlog(deadlineAt = Date.now() + 5000, retentionMs?: number) {
		const result = await this.database.transaction(
			async (tx) => {
				const [backlog] = await tx
					.select({
						unpublished: sql<number>`count(*)::float8`,
						publicationLagSeconds: sql<number>`greatest(0, extract(epoch from (clock_timestamp() - min(${activityEvents.createdAt}))))::float8`,
					})
					.from(activityEvents)
					.where(isNull(activityEvents.sequence));
				if (!backlog) throw new Error("Event backlog unavailable");
				if (retentionMs === undefined)
					return { ...backlog, oldestEligibleSeconds: 0 };
				const [sample] = await tx.execute<{ age: number }>(sql`
					select coalesce((
						select greatest(0, extract(epoch from statement_timestamp() - published_at))
						from ${activityEvents} join ${eventState}
							on activity_events.sequence = event_state.retained_after + 1
						where activity_events.sequence <= coalesce(
							(select min(last_sequence) from ${webhooks} where enabled), event_state.sequence
						) and published_at < statement_timestamp() - ${retentionMs} * interval '1 millisecond'
					), 0)::float8 as age
				`);
				return { ...backlog, oldestEligibleSeconds: sample?.age ?? 0 };
			},
			"read",
			deadlineAt,
		);
		let measuredBytes: number | undefined = 0;
		for (const session of this.sessions.values()) {
			const bytes = transportBufferedBytes(session.socket);
			if (bytes === undefined || !Number.isSafeInteger(measuredBytes + bytes)) {
				measuredBytes = undefined;
				break;
			}
			measuredBytes += bytes;
		}
		return {
			...result,
			activeStreams: this.sessions.size,
			queueMessages: this.queuedFrames,
			queueBytes: this.queuedBytes,
			...(measuredBytes === undefined
				? {}
				: { transportBufferedBytes: measuredBytes }),
		};
	}

	/** Operator-only restore hook; main owns CLI authorization and service quiescing. */
	async resetEpoch() {
		const state = await this.database.transaction(resetEventEpoch, "write");
		// Other replicas detect the epoch mismatch on their next read. Published
		// sequences are never rebased: webhook enqueue positions stay meaningful.
		for (const id of this.sessions.keys())
			this.close(id, 1012, "Stream epoch changed; resynchronize");
		return state;
	}

	/** Delete only a contiguous published prefix already passed by every active webhook. */
	async prune(options: {
		retentionMs: number;
		limit?: number;
		deadlineAt?: number;
	}) {
		const limit = options.limit ?? 100;
		if (
			!Number.isSafeInteger(options.retentionMs) ||
			options.retentionMs < 1 ||
			!Number.isSafeInteger(limit) ||
			limit < 1 ||
			limit > 1000
		)
			throw new RangeError("Invalid activity retention budget");
		return this.database.transaction(
			async (tx) => {
				const [state] = await tx
					.select()
					.from(eventState)
					.where(eq(eventState.id, 1))
					.for("update");
				if (!state) throw new HttpError("SERVICE_UNAVAILABLE");
				const [checkpoint] = await tx
					.select({
						sequence: sql<string | null>`min(${webhooks.lastSequence})::text`,
					})
					.from(webhooks)
					.where(eq(webhooks.enabled, true));
				const safeSequence =
					checkpoint?.sequence == null
						? state.sequence
						: BigInt(checkpoint.sequence);
				const [clock] = await tx
					.select({ now: sql<Date>`clock_timestamp()` })
					.from(sql`(values (1)) as clock`);
				if (!clock) throw new Error("Database time unavailable");
				const before = clock.now.getTime() - options.retentionMs;
				const candidates = await tx
					.select({
						id: activityEvents.id,
						sequence: activityEvents.sequence,
						publishedAt: activityEvents.publishedAt,
					})
					.from(activityEvents)
					.where(
						and(
							gt(activityEvents.sequence, state.retainedAfter),
							lte(activityEvents.sequence, safeSequence),
						),
					)
					.orderBy(asc(activityEvents.sequence))
					.limit(limit);
				const ids: string[] = [];
				let retainedAfter = state.retainedAfter;
				for (const candidate of candidates) {
					if (
						candidate.sequence !== retainedAfter + 1n ||
						!candidate.publishedAt ||
						candidate.publishedAt.getTime() >= before
					)
						break;
					ids.push(candidate.id);
					retainedAfter = candidate.sequence;
				}
				if (ids.length) {
					await tx
						.delete(activityEvents)
						.where(inArray(activityEvents.id, ids));
					await tx
						.update(eventState)
						.set({ retainedAfter })
						.where(eq(eventState.id, 1));
				}
				return { removed: ids.length, retainedAfter: String(retainedAfter) };
				// Coordinate endpoint enable/disable and enqueue with the same topology lock.
			},
			"write",
			options.deadlineAt ?? Date.now() + 5000,
		);
	}

	allowedEvents(principal: $Principal) {
		return allowedEvents(this.auth, principal);
	}

	async read(
		params: URLSearchParams,
		operation: $Operation,
		subscription = false,
		readyCursor?: string,
	) {
		for (const key of params.keys())
			if (!["cursor", "limit"].includes(key) || params.getAll(key).length !== 1)
				throw new HttpError("INVALID_REQUEST");
		const limitText = params.get("limit") ?? "50";
		if (!/^[1-9][0-9]*$/.test(limitText) || Number(limitText) > 100)
			throw new HttpError("INVALID_REQUEST");
		const limit = Number(limitText);
		return this.database.transaction(
			async (tx) => {
				const principal = await this.auth.authorize(
					tx,
					operation.principal,
					subscription ? "events:subscribe" : "events:read",
				);
				const [state] = await tx
					.select()
					.from(eventState)
					.where(eq(eventState.id, 1))
					.for("share");
				if (!state) throw new HttpError("SERVICE_UNAVAILABLE");
				const binding = this.binding(principal);
				if (readyCursor !== undefined)
					// Even a cursorless subscribe (at the current floor) must
					// belong to the authority and epoch of its ready frame.
					this.decode(readyCursor, state.epoch, binding);
				const after = params.has("cursor")
					? this.decode(params.get("cursor") ?? "", state.epoch, binding)
					: state.retainedAfter;
				if (after > state.sequence || after < state.retainedAfter)
					throw new HttpError("CURSOR_EXPIRED");
				if (after === state.sequence)
					return {
						data: [],
						pageLimit: limit,
						cursor: this.encode(state.epoch, after, binding),
						hasMore: false,
					};
				const rows = await tx
					.select()
					.from(activityEvents)
					.where(
						and(
							gt(activityEvents.sequence, after),
							lte(activityEvents.sequence, state.sequence),
							inArray(activityEvents.event, this.allowedEvents(principal)),
							this.auth.groupFilter(principal, activityEvents.groupId),
							historicalGroupFilter(principal, activityEvents),
							principal.kind === "api" && !principal.allGroups
								? eq(activityEvents.global, false)
								: undefined,
						),
					)
					.orderBy(asc(activityEvents.sequence))
					.limit(limit + 1);
				const data: $PublishedEvent[] = [];
				let bytes = 1024; // Cursor and protocol framing reserve.
				for (const row of rows.slice(0, limit)) {
					const payload = readStoredEvent(row);
					const event = {
						...payload,
						sequence: String(row.sequence),
						epoch: state.epoch,
					};
					const size = Buffer.byteLength(JSON.stringify(event)) + 1;
					if (size > 33792)
						throw new Error("Persisted event exceeds payload budget");
					if (bytes + size > this.options.batchBytes) break;
					bytes += size;
					data.push(event);
				}
				const hasMore = rows.length > data.length;
				const sequence = hasMore
					? BigInt(data.at(-1)?.sequence ?? after)
					: state.sequence;
				return {
					data,
					pageLimit: limit,
					cursor: this.encode(state.epoch, sequence, binding),
					hasMore,
				};
			},
			"read",
			operation.deadlineAt,
		);
	}

	async history(params: URLSearchParams, operation: $Operation) {
		return this.database.transaction(
			async (tx) => {
				const principal = await this.auth.authorize(
					tx,
					operation.principal,
					"audits:read",
				);
				const query = new ResourceQuery(
					params,
					{
						id: audits.id,
						createdAt: audits.createdAt,
						updatedAt: audits.createdAt,
					},
					(await this.settings?.read(tx))?.defaultPageLimit ?? 50,
				);
				// Legacy webhook evidence can contain a secret in the destination URL.
				const projection = {
					...getColumns(audits),
					before: sql<
						typeof audits.$inferSelect.before
					>`case when ${audits.targetType} = 'webhook' then ${audits.before} - 'url' else ${audits.before} end`,
					after: sql<
						typeof audits.$inferSelect.after
					>`case when ${audits.targetType} = 'webhook' then ${audits.after} - 'url' else ${audits.after} end`,
				};
				const candidates = tx.$with("audit_candidates").as(
					tx
						.select({
							id: audits.id,
							position:
								sql`row_number() over (order by ${sql.join(query.order, sql`, `)})`.as(
									"position",
								),
						})
						.from(audits)
						.where(
							and(
								query.where,
								this.auth.groupFilter(principal, audits.groupId),
								principal.kind === "api" && !principal.allGroups
									? and(
										eq(audits.global, false),
										// These combined before/after records include the
										// ungrouped side, even on legacy immutable rows.
										notInArray(audits.action, [
											"license.group_deleted",
											"license.group_detached",
										]),
									)
									: undefined,
								historicalGroupFilter(principal, audits),
							),
						)
						.orderBy(...query.order)
						.limit(query.limit + 1),
				);
				const sized = tx.$with("audit_sizes").as(
					tx
						.select({
							id: candidates.id,
							position: candidates.position,
							total: sql<number>`count(*) over ()::integer`.as("total"),
							// JSON array punctuation plus a conservative allowance for all
							// field names per row. Reserve response framing separately.
							bytes:
								sql`sum(octet_length(jsonb_build_array(${sql.join(Object.values(projection), sql`, `)})::text) + 512)
							over (order by ${candidates.position})`.as("bytes"),
						})
						.from(candidates)
						.innerJoin(audits, eq(audits.id, candidates.id))
						.where(lte(candidates.position, query.limit)),
				);
				const lookahead = sql<boolean>`exists (select 1 from ${candidates} where position > ${query.limit})`;
				const rows = await tx
					.with(candidates, sized)
					.select({ ...projection, total: sized.total, lookahead })
					.from(sized)
					.innerJoin(audits, eq(audits.id, sized.id))
					.where(
						sql`${sized.position} = 1 or ${sized.bytes} <= ${this.options.auditPageBytes - 1024}`,
					)
					.orderBy(sized.position);
				const data = rows.map(({ total, lookahead, ...row }) => row);
				const last = data.at(-1);
				return {
					data: data.map((row) => ({
						...row,
						createdAt: row.createdAt.toISOString(),
					})),
					pageLimit: query.limit,
					nextCursor:
						last && (rows[0]?.lookahead || rows.length < rows[0]!.total)
							? query.cursor({ ...last, updatedAt: last.createdAt })
							: null,
				};
			},
			"read",
			operation.deadlineAt,
		);
	}

	async assertOrigin(request: Request, deadlineAt?: number) {
		if (new URL(request.url).search) throw new HttpError("INVALID_REQUEST");
		const origin = request.headers.get("origin");
		if (origin === null) return;
		const allowed = this.settings
			? (await this.settings.read(undefined, deadlineAt)).streamOrigins
			: this.origins;
		if (!allowed.includes(origin)) throw new HttpError("FORBIDDEN");
	}

	async open(socket: Socket, operation: $Operation) {
		if (this.stopped || this.sessions.size >= this.maxStreams) {
			socket.close(1013, "Connection limit");
			return;
		}
		const session: Session = {
			socket,
			principal: operation.principal,
			ip: operation.clientIp,
			leasedAt: 0,
			expiresAt: Date.now() + this.options.sessionLifetimeMs,
			lifetimeDeadline: performance.now() + this.options.sessionLifetimeMs,
			subscribed: false,
			stopped: false,
			queuedFrames: 0,
			queuedBytes: 0,
		};
		this.sessions.set(socket.id, session);
		this.metrics?.setGauge("keyzori_streams_active", this.sessions.size);
		session.watchdog = setTimeout(
			() => this.close(socket.id, 1008, "Subscribe deadline expired"),
			this.options.subscribeTimeoutMs,
		);
		session.admission = this.track(this.admit(session, operation));
		try {
			await session.admission;
		} catch (error) {
			if (
				error instanceof HttpError &&
				(error.code === "UNAUTHORIZED" || error.code === "FORBIDDEN")
			) {
				this.send(session, { type: "error", code: error.code });
				this.close(socket.id, 1008, "Subscription authority unavailable");
			} else this.close(socket.id, 1013, "Admission unavailable");
		}
	}

	private async admit(session: Session, operation: $Operation) {
		await this.lease(session);
		if (session.stopped) return;
		const { data: watermark } = await this.watermark(
			{
				...operation,
				deadlineAt: Math.min(
					operation.deadlineAt ?? Infinity,
					Date.now() + 5000,
				),
			},
			true,
		);
		if (session.stopped) return;
		if (this.expired(session)) throw new HttpError("SERVICE_UNAVAILABLE");
		session.readyCursor = watermark.cursor;
		if (
			this.send(session, {
				type: "ready",
				schemaVersion: 1,
				protocol: "invalidation-refetch",
				stateConsistency: "non-atomic",
				resync: "/events/watermark",
				watermark,
				sessionExpiresAt: new Date(session.expiresAt).toISOString(),
			}) <= 0
		)
			this.slowConsumer(session, "Slow consumer");
	}

	async message(id: string, value: unknown) {
		if (!Check(activitySubscribeSchema, value)) {
			this.close(id, 1008, "Invalid subscription message");
			return;
		}
		await this.subscribe(id, value.cursor);
	}

	async subscribe(id: string, cursor?: string) {
		const session = this.sessions.get(id);
		if (!session || session.stopped) return;
		if (session.subscribed) {
			this.close(id, 1008, "Already subscribed");
			return;
		}
		session.subscribed = true;
		try {
			await session.admission;
		} catch {
			this.close(id, 1013, "Admission unavailable");
			return;
		}
		if (session.stopped) return;
		clearTimeout(session.watchdog);
		session.cursor = cursor;
		await this.track(this.pump(session));
	}

	close(id: string, code = 1000, reason = "Closed") {
		const session = this.sessions.get(id);
		if (!session) return;
		session.stopped = true;
		clearTimeout(session.timer);
		clearTimeout(session.watchdog);
		clearTimeout(session.leaseWatchdog);
		this.sessions.delete(id);
		this.queue(session, 0, 0);
		this.metrics?.setGauge("keyzori_streams_active", this.sessions.size);
		try {
			session.socket.close(code, reason);
		} finally {
			void this.track(this.releaseLease(session)).catch(() => undefined);
		}
	}
	stop() {
		this.stopped = true;
		for (const id of this.sessions.keys())
			this.close(id, 1012, "Server restarting; reconnect with cursor");
	}
	/** Call after stop before tearing down Redis/SQL. All work has service deadlines. */
	async drain() {
		while (this.pending.size) await Promise.allSettled([...this.pending]);
	}

	private track(work: Promise<void>) {
		this.pending.add(work);
		const settled = () => this.pending.delete(work);
		void work.then(settled, settled);
		return work;
	}

	private expired(session: Session) {
		const now = performance.now();
		return (
			now >= session.lifetimeDeadline ||
			now - session.leasedAt >=
			this.options.leaseMs - this.options.leaseSafetyMs
		);
	}

	private slowConsumer(session: Session, reason: string) {
		if (session.stopped) return;
		this.metrics?.streamBackpressureClose?.();
		this.close(session.socket.id, 1013, reason);
	}

	private async pump(session: Session) {
		try {
			if (session.stopped) return;
			if (this.expired(session)) {
				this.close(session.socket.id, 1008, "Session expired");
				return;
			}
			if (performance.now() - session.leasedAt >= this.options.renewEveryMs)
				await this.lease(session);
			if (session.stopped) return;
			const params = new URLSearchParams({ limit: "100" });
			if (session.cursor) params.set("cursor", session.cursor);
			const result = await this.read(
				params,
				{
					principal: session.principal,
					requestId: Bun.randomUUIDv7(),
					clientIp: session.ip,
					deadlineAt: Date.now() + 5000,
				},
				true,
				session.readyCursor,
			);
			if (session.stopped || this.expired(session)) {
				this.close(session.socket.id, 1013, "Lease expired");
				return;
			}
			const bytes = JSON.stringify({
				type: "events",
				data: result.data,
				cursor: result.cursor,
				hasMore: result.hasMore,
			});
			if (Buffer.byteLength(bytes) > 262144)
				throw new Error("Outgoing activity frame exceeds budget");
			if (this.send(session, bytes) <= 0) {
				this.slowConsumer(
					session,
					"Slow consumer; reconnect with processed cursor",
				);
				return;
			}
			session.cursor = result.cursor;
			session.readyCursor = undefined;
			session.timer = setTimeout(
				() => {
					void this.track(this.pump(session));
				},
				result.hasMore
					? this.options.replayIntervalMs
					: this.options.pollIntervalMs,
			);
		} catch (error) {
			if (session.stopped) return;
			const code = error instanceof HttpError ? error.code : "INTERNAL_ERROR";
			this.send(session, {
				type: "error",
				code,
				...(code === "CURSOR_EXPIRED" ? { resync: "/events/watermark" } : {}),
			});
			this.close(
				session.socket.id,
				code === "INTERNAL_ERROR" ? 1011 : 1008,
				"Authorization or dependency unavailable; reconnect",
			);
		}
	}

	/** These gauges count serialized application frames, not events or kernel buffers. */
	private queue(session: Session, frames: number, bytes: number) {
		if (session.queuedFrames === frames && session.queuedBytes === bytes)
			return;
		this.queuedFrames += frames - session.queuedFrames;
		this.queuedBytes += bytes - session.queuedBytes;
		session.queuedFrames = frames;
		session.queuedBytes = bytes;
		this.metrics?.setGauge("keyzori_stream_queue_messages", this.queuedFrames);
		this.metrics?.setGauge("keyzori_stream_queue_bytes", this.queuedBytes);
	}

	private send(session: Session, value: unknown) {
		if (session.stopped) return 0;
		const frame = typeof value === "string" ? value : JSON.stringify(value);
		this.queue(session, 1, Buffer.byteLength(frame));
		try {
			const status = session.socket.send(frame);
			if (status > 0) this.queue(session, 0, 0);
			// A backpressured frame remains tracked until the caller closes; it is
			// never added to an unbounded retry queue or silently reported as drained.
			return status;
		} catch {
			return 0;
		}
	}
	private leaseKeys(session: Session) {
		const hash = new Bun.CryptoHasher("sha256")
			.update(session.ip)
			.digest("hex");
		return [
			`kz:streams:principal:${session.principal.id}`,
			`kz:streams:ip:${hash}`,
		];
	}
	private async releaseLease(session: Session) {
		await this.redis.send("EVAL", [
			"redis.call('ZREM',KEYS[1],ARGV[1]); redis.call('ZREM',KEYS[2],ARGV[1]); return 1",
			"2",
			...this.leaseKeys(session),
			session.socket.id,
		]);
	}
	private async lease(session: Session) {
		if (session.stopped) return;
		const started = performance.now();
		const result = await this.redis
			.send("EVAL", [
				"local t=redis.call('TIME'); local now=t[1]*1000+math.floor(t[2]/1000); for i=1,2 do redis.call('ZREMRANGEBYSCORE',KEYS[i],'-inf',now); local member=redis.call('ZSCORE',KEYS[i],ARGV[1]); if ARGV[5]=='1' and not member then return 0 end; if not member and redis.call('ZCARD',KEYS[i]) >= tonumber(ARGV[i+1]) then return 0 end end; for i=1,2 do redis.call('ZADD',KEYS[i],now+tonumber(ARGV[4]),ARGV[1]); redis.call('PEXPIRE',KEYS[i],ARGV[4]) end; return 1",
				"2",
				...this.leaseKeys(session),
				session.socket.id,
				"5",
				"20",
				String(this.options.leaseMs),
				session.leasedAt ? "1" : "0",
			])
			.catch(() => {
				throw new HttpError("SERVICE_UNAVAILABLE");
			});
		if (result !== 1) throw new HttpError("SERVICE_UNAVAILABLE");
		if (session.stopped) {
			await this.releaseLease(session);
			return;
		}
		session.leasedAt = started;
		clearTimeout(session.leaseWatchdog);
		const remaining =
			Math.min(
				session.lifetimeDeadline,
				started + this.options.leaseMs - this.options.leaseSafetyMs,
			) - performance.now();
		if (remaining <= 0) throw new HttpError("SERVICE_UNAVAILABLE");
		session.leaseWatchdog = setTimeout(
			() => this.close(session.socket.id, 1008, "Session or lease expired"),
			remaining,
		);
	}
	private binding(principal: $Principal) {
		return new Bun.CryptoHasher("sha256")
			.update(
				JSON.stringify(
					principal.kind === "root"
						? ["root"]
						: [
							principal.id,
							String(principal.grantGeneration ?? 0),
							principal.scopes.slice().sort(),
							principal.allGroups,
							principal.groupIds.slice().sort(),
						],
				),
			)
			.digest("hex");
	}
	private encode(epoch: string, sequence: bigint, binding: string) {
		return Buffer.from(
			JSON.stringify([1, epoch, String(sequence), binding]),
		).toString("base64url");
	}
	private decode(cursor: string, epoch: string, binding: string) {
		if (cursor.length > 512 || !/^[A-Za-z0-9_-]+$/.test(cursor))
			throw new HttpError("INVALID_REQUEST");
		let value: unknown;
		try {
			value = JSON.parse(Buffer.from(cursor, "base64url").toString());
		} catch {
			throw new HttpError("INVALID_REQUEST");
		}
		if (
			!Array.isArray(value) ||
			value.length !== 4 ||
			value[0] !== 1 ||
			typeof value[1] !== "string" ||
			!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value[1]) ||
			typeof value[3] !== "string" ||
			!/^[0-9a-f]{64}$/.test(value[3]) ||
			typeof value[2] !== "string" ||
			!/^(0|[1-9][0-9]{0,18})$/.test(value[2])
		)
			throw new HttpError("INVALID_REQUEST");
		if (value[1] !== epoch || value[3] !== binding)
			throw new HttpError("CURSOR_EXPIRED");
		return BigInt(value[2]);
	}
}
