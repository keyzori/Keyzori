import type { Static } from "typebox";
import { Check } from "typebox/value";
import {
	activityCursorSchema,
	activityServerFrameSchema,
	activityWatermarkSchema,
} from "../plugins/activity/model";
import type { $PublishedEvent } from "../types/webhooks";
import { version } from "../version";

export type ActivityWatermark = Static<typeof activityWatermarkSchema>;
export type ActivityBatch = {
	events: readonly $PublishedEvent[];
	cursor: string;
	previousCursor?: string;
	epoch: string;
};

/** Private replacement projection; never expose a partial scan or replay page. */
export type StagedSnapshot = {
	/** Persist invalidations and cursor atomically; swap the live projection when `publish` is true. */
	apply(
		batch: ActivityBatch,
		publish: boolean,
		signal: AbortSignal,
	): Promise<void>;
	/** Delete only this unpublished stage; never remove an already promoted generation. */
	discard(signal: AbortSignal): Promise<void>;
};

export type StreamEventsOptions = {
	url: string;
	apiKey: string;
	clientVersion?: string;
	loadCursor(signal: AbortSignal): Promise<string | undefined>;
	/** Refetch invalidated subjects serially and commit results + cursor atomically (CAS `previousCursor`). */
	handle(
		events: readonly $PublishedEvent[],
		nextCursor: string,
		signal: AbortSignal,
		previousCursor?: string,
	): Promise<void>;
	/** Scan authorized resource pages into isolated storage using a watermark captured BEFORE the scan. */
	stageSnapshot?(
		watermark: ActivityWatermark,
		signal: AbortSignal,
	): Promise<StagedSnapshot>;
	signal: AbortSignal;
	workTimeoutMs?: number;
	/** Periodically rebuild projections (requires `stageSnapshot`) for changes outside subscribed event grants. */
	refreshIntervalMs?: number;
};

type ActiveStage = {
	writer: StagedSnapshot;
	epoch: string;
	cursor: string;
	sequence: bigint;
	writing: boolean;
};

type NextAction = "retry" | "expired" | "refresh" | ActivityWatermark;

function assertStreamUrl(raw: string) {
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		throw new Error("Invalid activity stream URL");
	}
	if (
		(parsed.protocol !== "ws:" && parsed.protocol !== "wss:") ||
		parsed.search ||
		parsed.hash ||
		parsed.username ||
		parsed.password
	)
		throw new Error(
			"Activity stream URL must use ws(s) without query parameters, fragments or credentials",
		);
}

/** Cancellation or deadline expiry is terminal: never reconnect behind an uncertain storage commit. */
async function withDeadline<T>(
	parent: AbortSignal,
	timeoutMs: number,
	run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
	parent.throwIfAborted();
	const controller = new AbortController();
	const signal = AbortSignal.any([controller.signal, parent]);
	const timer = setTimeout(
		() => controller.abort(new Error("Stream storage deadline expired")),
		timeoutMs,
	);
	const cancelled = Promise.withResolvers<never>();
	const onAbort = () => cancelled.reject(signal.reason);
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		return await Promise.race([
			cancelled.promise,
			Promise.resolve().then(() => {
				signal.throwIfAborted();
				return run(signal);
			}),
		]);
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", onAbort);
	}
}

function parseServerFrame(raw: string) {
	let frame: unknown;
	try {
		frame = JSON.parse(raw);
	} catch {
		throw new Error("Invalid activity protocol frame");
	}
	if (!Check(activityServerFrameSchema, frame))
		throw new Error("Invalid activity protocol frame");
	return frame;
}

async function runSession(
	options: StreamEventsOptions,
	cursor: string | undefined,
	collectWatermarkOnly: boolean,
	state: { stage?: ActiveStage; refreshAt: number },
	timeoutMs: number,
) {
	const socket = new WebSocket(options.url, {
		headers: {
			authorization: `Bearer ${options.apiKey}`,
			"x-keyzori-client-version": options.clientVersion ?? version,
		},
	});
	const local = new AbortController();
	const signal = AbortSignal.any([options.signal, local.signal]);
	const closed = Promise.withResolvers<void>();
	let accepting = true;
	const markClosed = () => {
		accepting = false;
		closed.resolve();
	};
	const terminate = () => {
		markClosed();
		socket.terminate();
	};
	let failure: Error | undefined;
	const outcome: { next?: NextAction } = {};
	let ready: ActivityWatermark | undefined;
	let subscribed = false;
	let sequence = state.stage?.sequence ?? 0n;
	let previousCursor = cursor;
	let queuedFrames = 0;
	let lastFrameAt = performance.now();
	let chain = Promise.resolve();
	const startedAt = performance.now();
	const handshakeTimer = setTimeout(terminate, 15000);
	const heartbeatTimer = setInterval(() => {
		if (performance.now() - lastFrameAt > 40000) terminate();
	}, 10000);

	const fail = (cause: unknown) => {
		failure ??=
			cause instanceof Error ? cause : new Error("Stream processing failed");
		local.abort(failure);
		terminate();
	};

	async function handleFrame(raw: string) {
		if (failure || outcome.next !== undefined || signal.aborted) return;
		const frame = parseServerFrame(raw);
		if (frame.type === "error") {
			if (frame.code === "CURSOR_EXPIRED") outcome.next = "expired";
			else if (frame.code === "SERVICE_UNAVAILABLE") outcome.next = "retry";
			else throw new Error(`Activity stream: ${frame.code}`);
			subscribed = false;
			terminate();
			return;
		}
		if (frame.type === "ready") {
			if (
				ready ||
				BigInt(frame.watermark.retainedAfter) > BigInt(frame.watermark.sequence)
			)
				throw new Error("Invalid activity ready frame");
			clearTimeout(handshakeTimer);
			ready = frame.watermark;
			if (
				collectWatermarkOnly ||
				(state.stage && state.stage.epoch !== ready.epoch)
			) {
				outcome.next = collectWatermarkOnly ? ready : "expired";
				terminate(); // Off-socket resource scans avoid the stream subscribe timeout.
				return;
			}
			if (socket.readyState !== WebSocket.OPEN) return;
			socket.send(JSON.stringify({ type: "subscribe", cursor }));
			subscribed = true;
			return;
		}
		if (!ready || !subscribed || (frame.hasMore && frame.data.length === 0))
			throw new Error("Unexpected activity batch");
		for (const event of frame.data) {
			const position = BigInt(event.sequence);
			if (event.epoch !== ready.epoch || position <= sequence)
				throw new Error("Activity history changed or arrived out of order");
			sequence = position;
		}
		const batch: ActivityBatch = {
			events: frame.data,
			cursor: frame.cursor,
			previousCursor,
			epoch: ready.epoch,
		};
		const stage = state.stage;
		if (stage) {
			await withDeadline(signal, timeoutMs, async (stepSignal) => {
				stage.writing = true;
				try {
					await stage.writer.apply(batch, !frame.hasMore, stepSignal);
				} finally {
					stage.writing = false;
				}
			});
			if (!frame.hasMore) {
				state.stage = undefined;
				state.refreshAt =
					performance.now() + (options.refreshIntervalMs ?? Infinity);
			} else {
				stage.cursor = batch.cursor;
				stage.sequence = sequence;
			}
		} else if (batch.events.length > 0 || batch.cursor !== previousCursor) {
			await withDeadline(signal, timeoutMs, (stepSignal) =>
				options.handle(batch.events, batch.cursor, stepSignal, previousCursor),
			);
		}
		previousCursor = batch.cursor;
		if (!state.stage && performance.now() >= state.refreshAt) {
			outcome.next = "refresh";
			terminate();
		}
	}

	socket.addEventListener("message", ({ data }) => {
		lastFrameAt = performance.now();
		if (!accepting || failure || signal.aborted) return;
		if (
			++queuedFrames > 32 ||
			typeof data !== "string" ||
			Buffer.byteLength(data) > 262144
		) {
			fail(new Error("Activity consumer exceeded its queue or frame limit"));
			return;
		}
		chain = chain
			.then(() => handleFrame(data))
			.catch(fail)
			.finally(() => {
				queuedFrames--;
			});
	});
	socket.addEventListener("error", markClosed, { once: true });
	socket.addEventListener("close", markClosed, { once: true });
	options.signal.addEventListener("abort", terminate, { once: true });

	try {
		if (options.signal.aborted) terminate();
		await closed.promise;
		await chain;
		if (failure) throw failure;
		return {
			next: outcome.next ?? "retry",
			ready: ready !== undefined,
			stable: subscribed && performance.now() - startedAt > 30000,
		};
	} finally {
		clearTimeout(handshakeTimer);
		clearInterval(heartbeatTimer);
		options.signal.removeEventListener("abort", terminate);
		socket.terminate();
	}
}

function waitBackoff(attempt: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		const finish = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", finish);
			resolve();
		};
		const delayMs = Math.min(
			30000,
			500 * 2 ** Math.min(attempt, 6) * (0.8 + Math.random() * 0.4),
		);
		const timer = setTimeout(finish, delayMs);
		signal.addEventListener("abort", finish, { once: true });
		if (signal.aborted) finish();
	});
}

/**
 * Backend WebSocket `/events/stream` consumer.
 *
 * Run a single writer per durable checkpoint, fence commits in storage (CAS on
 * `previousCursor`), honor `AbortSignal` deadlines, reset per-resource revision
 * high-waters when `epoch` changes, and keep independent durable event-ID
 * deduplication for irreversible side effects.
 *
 * Integration events cover only the event families authorized for the principal
 * (for example, `licenses:read` omits usage/device/IP events, and group-scoped
 * keys omit global user events). Provide `stageSnapshot` with `refreshIntervalMs`
 * (e.g. `300_000`) to periodically rebuild composite projections via authorized
 * HTTP reads without discarding the live durable cursor until catch-up completes.
 */
export async function streamEvents(
	options: StreamEventsOptions,
): Promise<void> {
	assertStreamUrl(options.url);
	const timeoutMs = options.workTimeoutMs ?? 60000;
	if (
		!Number.isSafeInteger(timeoutMs) ||
		timeoutMs < 1 ||
		timeoutMs > 2147483647
	)
		throw new Error("Invalid storage deadline");
	const refreshIntervalMs = options.refreshIntervalMs;
	if (
		refreshIntervalMs !== undefined &&
		(!options.stageSnapshot ||
			!Number.isSafeInteger(refreshIntervalMs) ||
			refreshIntervalMs < 1000)
	)
		throw new Error(
			"Periodic refresh needs a snapshot writer and an interval of at least one second",
		);

	let attempt = 0;
	let missedHandshakes = 0;
	let resync = false;
	const state: { stage?: ActiveStage; refreshAt: number } = {
		refreshAt: performance.now() + (refreshIntervalMs ?? Infinity),
	};

	async function discardStage() {
		const stage = state.stage;
		state.stage = undefined;
		// Never race stage deletion against an uncooperative in-flight write; bound
		// abandoned staging tables or prefixes with an independent storage TTL.
		if (stage && !stage.writing) {
			await withDeadline(new AbortController().signal, timeoutMs, (s) =>
				stage.writer.discard(s),
			);
		}
	}

	try {
		while (!options.signal.aborted) {
			const cursor =
				state.stage?.cursor ??
				(resync
					? undefined
					: await withDeadline(options.signal, timeoutMs, (s) =>
						options.loadCursor(s),
					));
			if (options.signal.aborted) return;
			if (cursor !== undefined && !Check(activityCursorSchema, cursor))
				throw new Error("Invalid saved activity cursor");

			const collectWatermarkOnly =
				cursor === undefined && Boolean(options.stageSnapshot);
			const result = await runSession(
				options,
				cursor,
				collectWatermarkOnly,
				state,
				timeoutMs,
			);
			if (options.signal.aborted) return;

			missedHandshakes = result.ready ? 0 : missedHandshakes + 1;
			if (result.next === "refresh") {
				resync = true;
				continue;
			}
			const stageSnapshot = options.stageSnapshot;
			if (typeof result.next === "object" && stageSnapshot) {
				const watermark = result.next;
				const writer = await withDeadline(options.signal, timeoutMs, (s) =>
					stageSnapshot(watermark, s),
				);
				state.stage = {
					writer,
					cursor: watermark.cursor,
					epoch: watermark.epoch,
					sequence: BigInt(watermark.sequence),
					writing: false,
				};
				resync = false;
				continue;
			}
			if (result.next === "expired") {
				await discardStage();
				if (!options.stageSnapshot)
					throw new Error(
						"CURSOR_EXPIRED: resynchronize authorized state before restarting",
					);
				resync = true;
			}
			if (missedHandshakes >= 8)
				throw new Error(
					"Activity handshake repeatedly failed; check service and credentials",
				);
			if (result.stable) attempt = 0;
			await waitBackoff(attempt++, options.signal);
		}
	} catch (error) {
		if (!options.signal.aborted) throw error;
	} finally {
		await discardStage();
	}
}
