import { RequestTracker } from "./RequestTracker";
import { HttpError } from "./HttpError";
import { InputPolicy } from "./InputPolicy";
import { ClientVersionPolicy } from "./ClientVersionPolicy";
import type { AuthService } from "../auth/AuthService";
import type { ClientIpResolver } from "./ClientIpResolver";
import type { RateLimiter } from "./RateLimiter";
import type { SettingsService } from "../../plugins/settings/SettingsService";
import type { $Principal } from "../../types/auth";
import type { $Operation } from "../../types/operation";
import type { Access } from "./operations";
import type { Metrics, AdmissionFailure } from "../observability/Metrics";

export class RequestService {
	private readonly admitted = new WeakMap<Request, Promise<$Operation>>();
	private readonly runtimeLimit: number;
	constructor(
		private readonly auth: AuthService,
		private readonly ip: ClientIpResolver,
		private readonly limiter: RateLimiter,
		private readonly settings: SettingsService,
		private readonly tracker = new RequestTracker(),
		private readonly maxInFlight = 128,
		private readonly peerRequestsPerMinute = 600,
		private readonly metrics?: Metrics,
		dependencyCapacity = maxInFlight,
		private readonly clientVersions = new ClientVersionPolicy(),
	) {
		const capacity = Math.min(maxInFlight, dependencyCapacity);
		const controlReserve = Math.min(8, Math.ceil(capacity / 16), capacity - 1);
		this.runtimeLimit = capacity - controlReserve;
	}
	/** Runs before parsing or database access. Proxies share the direct-peer budget. */
	admit(request: Request, peer: string | null) {
		const context = this.tracker.begin(request);
		if (this.tracker.draining) this.unavailable("draining");
		if (request.url.length > 8192) throw new HttpError("INVALID_REQUEST");
		const operation = this.tracker.operation(request);
		const live =
			(request.method === "GET" || request.method === "HEAD") &&
			operation?.path === "/live";
		const runtime =
			!operation ||
			operation.path === "/validate" ||
			operation.path === "/ip" ||
			operation.path === "/licenses/consume";
		const lane = runtime ? "runtime" : "control";
		if (
			!live &&
			!this.tracker.acquire(request, lane, this.maxInFlight, this.runtimeLimit)
		) {
			this.metrics?.admissionFailure("capacity");
			return false;
		}
		if (!peer) this.unavailable("peer_missing");
		if (
			Array.from(request.headers).reduce(
				(size, [key, value]) => size + key.length + value.length,
				0,
			) > 16384
		)
			throw new HttpError("INVALID_REQUEST");
		if (live) return;
		return this.checkLimit(
			`peer:${peer}`,
			this.peerRequestsPerMinute,
			context.deadlineAt,
		);
	}
	private unavailable(reason: AdmissionFailure): never {
		this.metrics?.admissionFailure(reason);
		throw new HttpError("SERVICE_UNAVAILABLE");
	}
	private async checkLimit(bucket: string, limit: number, deadlineAt: number) {
		try {
			await this.limiter.check(bucket, limit, deadlineAt);
		} catch (error) {
			this.metrics?.admissionFailure(
				error instanceof HttpError && error.status === 429
					? "rate_limited"
					: "limiter_unavailable",
			);
			throw error;
		}
	}
	async authorize(
		request: Request,
		peer: string | null,
		scope: Exclude<Access, "public">,
	) {
		let pending = this.admitted.get(request);
		if (!pending) {
			pending = this.authenticateRequest(request, peer, scope);
			this.admitted.set(request, pending);
		}
		const operation = await pending;
		this.checkDeadline(operation.deadlineAt ?? Infinity);
		this.auth.require(operation.principal, scope);
		return operation;
	}
	private isValidation(request: Request, scope?: Exclude<Access, "public">) {
		return (
			scope === "licenses:validate" ||
			this.tracker.operation(request)?.path === "/validate"
		);
	}
	private async prepareContext(request: Request, peer: string | null) {
		const started = this.tracker.begin(request);
		this.checkDeadline(started.deadlineAt);
		const context = {
			...started,
			clientIp: await this.ip.resolve(
				peer,
				request.headers,
				started.deadlineAt,
			),
		};
		const settings = await this.settings.read(undefined, context.deadlineAt);
		return { context, settings };
	}
	private async authenticateRequest(
		request: Request,
		peer: string | null,
		scope: Exclude<Access, "public">,
	) {
		const { context, settings } = await this.prepareContext(request, peer);
		const validation = this.isValidation(request, scope);
		const limit = validation
			? settings.validateRequestsPerMinute
			: settings.adminRequestsPerMinute;
		const authorization = request.headers.get("authorization");
		const bearerCredential = authorization?.match(/^Bearer ([^\r\n]+)$/i)?.[1];
		const path = this.tracker.operation(request)?.path;
		const exempt = path === "/health/diagnostics" || path === "/metrics";
		if (!exempt && bearerCredential && bearerCredential.length <= 4096)
			this.clientVersions.assertSupported(
				request.headers.get("x-keyzori-client-version"),
			);
		let principal: $Principal;
		try {
			principal = await this.auth.authenticate(
				authorization,
				context.deadlineAt,
			);
		} catch (error) {
			if (
				settings.rateLimitEnabled &&
				error instanceof HttpError &&
				error.status === 401
			)
				await this.checkLimit(
					validation
						? `invalid:validate:${context.clientIp}`
						: `invalid:${context.clientIp}`,
					limit,
					context.deadlineAt,
				);
			throw error;
		}
		if (settings.rateLimitEnabled)
			await this.checkLimit(
				validation
					? `validate:${principal.kind}:${principal.id}:${context.clientIp}`
					: `${principal.kind}:${principal.id}:${context.clientIp}`,
				limit,
				context.deadlineAt,
			);
		this.checkDeadline(context.deadlineAt);
		return {
			...context,
			principal,
			idempotencyKey: new InputPolicy().idempotency(
				request.headers.get("idempotency-key"),
			),
		};
	}
	async runtime(request: Request, peer: string | null) {
		const { context, settings } = await this.prepareContext(request, peer);
		if (settings.rateLimitEnabled)
			await this.checkLimit(
				`validate:${context.clientIp}`,
				settings.validateRequestsPerMinute,
				context.deadlineAt,
			);
		this.checkDeadline(context.deadlineAt);
		return {
			...context,
			idempotencyKey: new InputPolicy().idempotency(
				request.headers.get("idempotency-key"),
			),
		};
	}
	private checkDeadline(deadlineAt: number) {
		if (Date.now() >= deadlineAt) throw new HttpError("SERVICE_UNAVAILABLE");
	}
}
