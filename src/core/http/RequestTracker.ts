import type { Metrics } from "../observability/Metrics";
import type { $TrackedRequest } from "../../types/http";
import { operationFor } from "./operations";

type AdmissionLane = "live" | "runtime" | "control";

export class RequestTracker {
	private readonly requests = new WeakMap<
		Request,
		{
			context: $TrackedRequest;
			clock: number;
			finished: boolean;
			lane?: AdmissionLane;
			operation: ReturnType<typeof operationFor>;
		}
	>();
	private readonly admitted = { live: 0, runtime: 0, control: 0 };
	draining = false;
	active = 0;
	constructor(private readonly metrics?: Metrics) {}
	/** The outer fetch owns admission, including upgrades and Elysia's abort returns. */
	wrap<Args extends unknown[]>(
		next: (request: Request, ...args: Args) => Response | Promise<Response>,
	) {
		return async (request: Request, ...args: Args) => {
			if (this.requests.get(request)?.finished) this.requests.delete(request);
			this.begin(request);
			let status = 500;
			try {
				const response = await next(request, ...args);
				// Bun's successful server.upgrade returns no HTTP Response.
				status =
					response?.status ??
					(request.headers.get("upgrade")?.toLowerCase() === "websocket"
						? 101
						: 500);
				return response;
			} finally {
				// A disconnect is not the end of in-flight work. Settle only after
				// the actual handler has returned, including on a rejected upgrade.
				this.finish(
					request,
					this.operation(request)?.path ?? "unmatched",
					status !== 101 && request.signal.aborted ? 499 : status,
				);
			}
		};
	}
	begin(request: Request) {
		const existing = this.requests.get(request);
		if (existing) return existing.context;
		const startedAt = Date.now();
		const entry: $TrackedRequest = {
			requestId: Bun.randomUUIDv7(),
			startedAt,
			deadlineAt: startedAt + 15000,
		};
		this.requests.set(request, {
			context: entry,
			clock: performance.now(),
			finished: false,
			operation: operationFor(request.method, new URL(request.url).pathname),
		});
		this.active++;
		this.metrics?.start();
		return entry;
	}
	operation(request: Request) {
		return this.requests.get(request)?.operation;
	}
	/** Count only requests that acquired a slot. Release them in the outer fetch. */
	acquire(
		request: Request,
		lane: AdmissionLane,
		maxInFlight: number,
		runtimeLimit: number,
	) {
		const entry = this.requests.get(request);
		if (!entry || entry.finished) return false;
		if (entry.lane) return true;
		const { live, runtime, control } = this.admitted;
		if (
			lane === "live"
				? live >= 1
				: runtime + control >= maxInFlight ||
					(lane === "runtime" && runtime >= runtimeLimit)
		)
			return false;
		entry.lane = lane;
		this.admitted[lane]++;
		return true;
	}
	finish(request: Request, route: string, status: number) {
		const entry = this.requests.get(request);
		if (!entry || entry.finished) return;
		// Late lifecycle hooks may still ask for this request's correlation ID.
		// Keep the identity weakly held without reacquiring its admission slot.
		entry.finished = true;
		this.active--;
		if (entry.lane) this.admitted[entry.lane]--;
		const method = [
			"GET",
			"HEAD",
			"POST",
			"PATCH",
			"DELETE",
			"OPTIONS",
		].includes(request.method)
			? request.method
			: "OTHER";
		this.metrics?.finish(
			method,
			route,
			status,
			(performance.now() - entry.clock) / 1000,
		);
	}
}
