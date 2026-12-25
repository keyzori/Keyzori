import { isIP } from "node:net";
import { KeyzoriError } from "./errors.js";
import { resolveHwid } from "./hwid.js";
import type {
	ClientIpResult,
	ConsumeOptions,
	ConsumeRequestBody,
	ConsumeResult,
	FetchLike,
	KeyzoriClientOptions,
	KeyzoriEnvironmentInfo,
	KeyzoriErrorDetail,
	ServerErrorCode,
	ValidateOptions,
	ValidateRequestBody,
	ValidationResult,
} from "./types.js";
import { SDK_VERSION } from "./version.js";

const DEFAULT_TIMEOUT_MS = 10_000;
const SCOPED_API_KEY_PATTERN =
	/^kz_key_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}_[a-f0-9]{64}$/i;
const IDEMPOTENCY_KEY_PATTERN = /^[!-~]{1,256}$/;
const INSPECT_CUSTOM = Symbol.for("nodejs.util.inspect.custom");

const SERVER_ERROR_CODES = new Set<string>([
	"INVALID_REQUEST",
	"USER_ID_REQUIRED",
	"GROUP_ID_REQUIRED",
	"HARDWARE_ID_REQUIRED",
	"INVALID_USAGE_METER",
	"IDEMPOTENCY_KEY_REUSED",
	"UNAUTHORIZED",
	"FORBIDDEN",
	"NOT_FOUND",
	"CONFLICT",
	"CURSOR_EXPIRED",
	"SECRET_ALREADY_ISSUED",
	"BULK_OPERATION_FAILED",
	"PAYLOAD_TOO_LARGE",
	"UNSUPPORTED_MEDIA_TYPE",
	"CLIENT_VERSION_REQUIRED",
	"CLIENT_VERSION_UNSUPPORTED",
	"RATE_LIMITED",
	"SERVICE_UNAVAILABLE",
	"INTERNAL_ERROR",
]);

function normalizeServerUrl(serverUrl: string): string {
	if (typeof serverUrl !== "string" || serverUrl.trim().length === 0) {
		throw new TypeError("KeyzoriClient requires a non-empty serverUrl.");
	}
	let parsed: URL;
	try {
		parsed = new URL(serverUrl);
	} catch {
		throw new TypeError(`Invalid Keyzori serverUrl: "${serverUrl}".`);
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new TypeError(
			`Keyzori serverUrl must use http: or https: (received "${parsed.protocol}").`,
		);
	}
	if (parsed.username !== "" || parsed.password !== "") {
		throw new TypeError("Keyzori serverUrl must not include credentials.");
	}
	if (parsed.search !== "" || parsed.hash !== "") {
		throw new TypeError(
			"Keyzori serverUrl must not include a query string or fragment.",
		);
	}
	const pathname = parsed.pathname.replace(/\/+$/, "");
	return `${parsed.origin}${pathname}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		return false;
	}
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function parseRetryAfterSeconds(raw: string | null): number | null {
	if (!raw) return null;
	const trimmed = raw.trim();
	if (/^\d+$/.test(trimmed)) {
		const seconds = Number(trimmed);
		return Number.isSafeInteger(seconds) ? seconds : null;
	}
	const timestamp = Date.parse(trimmed);
	if (!Number.isNaN(timestamp)) {
		return Math.max(0, Math.ceil((timestamp - Date.now()) / 1000));
	}
	return null;
}

function parseErrorDetails(value: unknown): KeyzoriErrorDetail[] {
	if (!Array.isArray(value)) return [];
	const details: KeyzoriErrorDetail[] = [];
	for (const entry of value) {
		if (
			entry !== null &&
			typeof entry === "object" &&
			"path" in entry &&
			"message" in entry &&
			typeof entry.path === "string" &&
			typeof entry.message === "string"
		) {
			details.push({ path: entry.path, message: entry.message });
		}
	}
	return details;
}

function parseResourceIds(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((id): id is string => typeof id === "string");
}

function isServerErrorCode(value: unknown): value is ServerErrorCode {
	return typeof value === "string" && SERVER_ERROR_CODES.has(value);
}

function isRedirectError(error: unknown): boolean {
	const seen = new Set<unknown>();
	let current: unknown = error;
	for (
		let depth = 0;
		depth < 6 && current !== null && current !== undefined;
		depth++
	) {
		if (seen.has(current)) break;
		seen.add(current);
		if (current instanceof Error) {
			if (/redirect/i.test(current.message)) return true;
			current = "cause" in current ? current.cause : undefined;
		} else if (typeof current === "object" && "message" in current) {
			if (
				typeof current.message === "string" &&
				/redirect/i.test(current.message)
			) {
				return true;
			}
			current = "cause" in current ? current.cause : undefined;
		} else {
			break;
		}
	}
	return false;
}

interface RequestSignalHandle {
	signal: AbortSignal;
	timedOut: () => boolean;
	cleanup: () => void;
}

function createRequestSignal(
	timeoutMs: number,
	callerSignal?: AbortSignal,
): RequestSignalHandle {
	const controller = new AbortController();
	let didTimeout = false;

	const onCallerAbort = () => {
		controller.abort(callerSignal?.reason);
	};
	if (callerSignal) {
		if (callerSignal.aborted) {
			controller.abort(callerSignal.reason);
		} else {
			callerSignal.addEventListener("abort", onCallerAbort, { once: true });
		}
	}

	const timer = setTimeout(() => {
		didTimeout = true;
		controller.abort(
			new Error(`Keyzori request timed out after ${timeoutMs}ms`),
		);
	}, timeoutMs);

	return {
		signal: controller.signal,
		timedOut: () => didTimeout,
		cleanup: () => {
			clearTimeout(timer);
			if (callerSignal) {
				callerSignal.removeEventListener("abort", onCallerAbort);
			}
		},
	};
}

/**
 * Runtime client for Keyzori license validation, metered consumption, and
 * environment inspection (`info.hwid`, `info.ip`).
 */
export class KeyzoriClient {
	readonly #baseUrl: string;
	readonly #licenseKey: string;
	readonly #apiKey: string;
	readonly #hwidOption: string | undefined;
	readonly #hwidSeedPath: string | undefined;
	readonly #expectedGroupId: string | null | undefined;
	readonly #timeoutMs: number;
	readonly #fetch: FetchLike;

	#cachedLicenseId: string | null = null;
	#hwidPromise: Promise<string> | null = null;
	#ipPromise: Promise<string> | null = null;
	#ipGeneration = 0;

	/** Lazy, single-flight cached environment identifiers (`hwid`, `ip`). */
	readonly info: KeyzoriEnvironmentInfo;

	/** Creates a new runtime client bound to one license and scoped API key. */
	constructor(options: KeyzoriClientOptions) {
		this.#baseUrl = normalizeServerUrl(options.serverUrl);

		if (
			typeof options.licenseKey !== "string" ||
			options.licenseKey.length === 0 ||
			options.licenseKey.length > 4096
		) {
			throw new TypeError(
				"KeyzoriClient requires a licenseKey string between 1 and 4096 characters.",
			);
		}
		this.#licenseKey = options.licenseKey;

		if (
			typeof options.apiKey !== "string" ||
			!SCOPED_API_KEY_PATTERN.test(options.apiKey)
		) {
			throw new TypeError(
				"KeyzoriClient requires a scoped API key (kz_key_<id>_<secret>); never use KZ_MASTER_KEY in the SDK",
			);
		}
		this.#apiKey = options.apiKey;

		const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		if (
			typeof timeoutMs !== "number" ||
			!Number.isFinite(timeoutMs) ||
			timeoutMs <= 0
		) {
			throw new TypeError("timeoutMs must be a finite positive number.");
		}
		this.#timeoutMs = timeoutMs;

		const fetchFn = options.fetch ?? globalThis.fetch;
		if (typeof fetchFn !== "function") {
			throw new TypeError(
				"KeyzoriClient requires a fetch implementation (none found on globalThis).",
			);
		}
		this.#fetch = fetchFn;
		this.#hwidOption = options.hwid;
		this.#hwidSeedPath = options.hwidSeedPath;
		this.#expectedGroupId = options.expectedGroupId;

		this.info = Object.freeze(
			Object.defineProperties({} as KeyzoriEnvironmentInfo, {
				hwid: {
					enumerable: true,
					get: (): Promise<string> => this.#getHwid(),
				},
				ip: {
					enumerable: true,
					get: (): Promise<string> => this.#getIp(),
				},
			}),
		);
	}

	/** Redacts secrets during Node.js `util.inspect()` formatting. */
	[INSPECT_CUSTOM](): { serverUrl: string } {
		return { serverUrl: this.#baseUrl };
	}

	/** Redacts secrets during `JSON.stringify()` serialization. */
	toJSON(): { serverUrl: string } {
		return { serverUrl: this.#baseUrl };
	}

	/**
	 * Validates the configured license via `POST /validate` without consuming
	 * usage or registering devices/IPs. Automatically resolves and sends `hwid`
	 * unless `includeHwid === false` or `hardwareId === null`.
	 */
	async validate(options: ValidateOptions = {}): Promise<ValidationResult> {
		const body: ValidateRequestBody = {
			license: this.#licenseKey,
		};

		const expectedGroupId =
			options.expectedGroupId !== undefined
				? options.expectedGroupId
				: this.#expectedGroupId;
		if (expectedGroupId !== undefined) {
			body.expectedGroupId = expectedGroupId;
		}
		if (options.userId !== undefined) {
			body.userId = options.userId;
		}

		const hardwareId = await this.#resolveRequestHardwareId(options);
		if (hardwareId !== undefined) {
			body.hardwareId = hardwareId;
		}

		const data = await this.#request<ValidationResult>({
			method: "POST",
			path: "/validate",
			body,
			signal: options.signal,
		});
		if (data.license !== null) {
			this.#cachedLicenseId = data.license.id;
		}
		return data;
	}

	/**
	 * Atomically consumes named usage meters via `POST /licenses/consume`.
	 * Automatically calls `validate()` first if neither `options.licenseId` nor a
	 * previously validated license ID is known.
	 */
	async consume(options: ConsumeOptions): Promise<ConsumeResult> {
		if (
			typeof options.idempotencyKey !== "string" ||
			!IDEMPOTENCY_KEY_PATTERN.test(options.idempotencyKey)
		) {
			throw new TypeError(
				"idempotencyKey must be 1–256 printable ASCII characters without spaces.",
			);
		}
		if (
			!isPlainObject(options.usage) ||
			Object.keys(options.usage).length === 0
		) {
			throw new TypeError("usage must be a non-empty plain object.");
		}

		let licenseId = options.licenseId ?? this.#cachedLicenseId;
		if (licenseId === null) {
			const validation = await this.validate({
				expectedGroupId: options.expectedGroupId,
				hardwareId: options.hardwareId,
				includeHwid: options.includeHwid,
				signal: options.signal,
			});
			if (validation.license === null) {
				throw new KeyzoriError(
					"INVALID_REQUEST",
					`Cannot consume usage because validation returned no license (${validation.code}): ${validation.reason}`,
					{
						status: null,
						retryable: false,
					},
				);
			}
			licenseId = validation.license.id;
		}

		const body: ConsumeRequestBody = {
			licenseId,
			usage: options.usage as Record<string, string>,
		};
		const expectedGroupId =
			options.expectedGroupId !== undefined
				? options.expectedGroupId
				: this.#expectedGroupId;
		if (expectedGroupId !== undefined) {
			body.expectedGroupId = expectedGroupId;
		}
		const hardwareId = await this.#resolveRequestHardwareId(options);
		if (hardwareId !== undefined) {
			body.hardwareId = hardwareId;
		}

		return this.#request<ConsumeResult>({
			method: "POST",
			path: "/licenses/consume",
			body,
			headers: { "Idempotency-Key": options.idempotencyKey },
			signal: options.signal,
		});
	}

	async #resolveRequestHardwareId(options: {
		hardwareId?: string | null;
		includeHwid?: boolean;
	}): Promise<string | undefined> {
		if (options.includeHwid === false || options.hardwareId === null) {
			return undefined;
		}
		if (typeof options.hardwareId === "string") {
			return options.hardwareId;
		}
		return this.#getHwid();
	}

	#getHwid(): Promise<string> {
		if (this.#hwidPromise === null) {
			const pending = resolveHwid({
				hwid: this.#hwidOption,
				hwidSeedPath: this.#hwidSeedPath,
			});
			this.#hwidPromise = pending;
			pending.catch(() => {
				if (this.#hwidPromise === pending) {
					this.#hwidPromise = null;
				}
			});
		}
		return this.#hwidPromise;
	}

	#captureClientIp(response: Response): void {
		const header = response.headers.get("x-keyzori-client-ip")?.trim();
		if (!header || isIP(header) === 0) return;
		this.#ipGeneration++;
		this.#ipPromise = Promise.resolve(header);
	}

	#getIp(): Promise<string> {
		if (this.#ipPromise === null) {
			const generation = ++this.#ipGeneration;
			const pending = this.#request<ClientIpResult>({
				method: "GET",
				path: "/ip",
			}).then((data) => {
				if (typeof data.ip !== "string" || isIP(data.ip) === 0) {
					throw new KeyzoriError(
						"PROTOCOL_ERROR",
						"Server returned an invalid client IP address from GET /ip.",
						{
							status: 200,
							retryable: false,
						},
					);
				}
				return data.ip;
			});
			this.#ipPromise = pending;
			pending.catch(() => {
				if (this.#ipGeneration === generation && this.#ipPromise === pending) {
					this.#ipPromise = null;
				}
			});
		}
		return this.#ipPromise;
	}

	async #request<T>(init: {
		method: "GET" | "POST";
		path: string;
		body?: unknown;
		headers?: Record<string, string>;
		signal?: AbortSignal;
	}): Promise<T> {
		const url = `${this.#baseUrl}${init.path}`;
		const headers: Record<string, string> = {
			Authorization: `Bearer ${this.#apiKey}`,
			"X-Keyzori-Client-Version": SDK_VERSION,
			...init.headers,
		};
		if (init.body !== undefined) {
			headers["Content-Type"] = "application/json";
		}

		const requestSignal = createRequestSignal(this.#timeoutMs, init.signal);
		const fetchFn = this.#fetch;
		let response: Response;
		let headerRequestId: string | null;
		let retryAfterSeconds: number | null;
		let payload: unknown;
		try {
			try {
				response = await fetchFn(url, {
					method: init.method,
					headers,
					body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
					redirect: "error",
					signal: requestSignal.signal,
				});
			} catch (error) {
				if (requestSignal.timedOut()) {
					throw new KeyzoriError(
						"TIMEOUT_ERROR",
						`Keyzori request timed out after ${this.#timeoutMs}ms.`,
						{ status: null, retryable: true, cause: error },
					);
				}
				if (init.signal?.aborted) {
					throw new KeyzoriError(
						"NETWORK_ERROR",
						"Keyzori request was aborted by caller.",
						{ status: null, retryable: false, cause: error },
					);
				}
				const isRedirect = isRedirectError(error);
				throw new KeyzoriError(
					"NETWORK_ERROR",
					isRedirect
						? `Keyzori server attempted an HTTP redirect for ${init.method} ${init.path}.`
						: `Network error calling Keyzori ${init.method} ${init.path}.`,
					{ status: null, retryable: !isRedirect, cause: error },
				);
			}

			this.#captureClientIp(response);

			headerRequestId = response.headers.get("x-request-id");
			retryAfterSeconds = parseRetryAfterSeconds(
				response.headers.get("retry-after"),
			);

			try {
				payload = await response.json();
			} catch (error) {
				if (requestSignal.timedOut()) {
					throw new KeyzoriError(
						"TIMEOUT_ERROR",
						`Keyzori request timed out after ${this.#timeoutMs}ms.`,
						{
							status: response.status,
							retryable: true,
							requestId: headerRequestId,
							retryAfterSeconds,
							cause: error,
						},
					);
				}
				if (init.signal?.aborted) {
					throw new KeyzoriError(
						"NETWORK_ERROR",
						"Keyzori request was aborted by caller.",
						{
							status: response.status,
							retryable: false,
							requestId: headerRequestId,
							retryAfterSeconds,
							cause: error,
						},
					);
				}
				throw new KeyzoriError(
					"PROTOCOL_ERROR",
					`Keyzori returned a non-JSON response (HTTP ${response.status}).`,
					{
						status: response.status,
						retryable: false,
						requestId: headerRequestId,
						retryAfterSeconds,
						cause: error,
					},
				);
			}
		} finally {
			requestSignal.cleanup();
		}

		if (
			payload === null ||
			typeof payload !== "object" ||
			Array.isArray(payload)
		) {
			throw new KeyzoriError(
				"PROTOCOL_ERROR",
				`Keyzori returned an invalid response envelope (HTTP ${response.status}).`,
				{
					status: response.status,
					retryable: false,
					requestId: headerRequestId,
					retryAfterSeconds,
				},
			);
		}

		const envelope = payload as Record<string, unknown>;
		const meta =
			envelope.meta !== null &&
			typeof envelope.meta === "object" &&
			!Array.isArray(envelope.meta)
				? (envelope.meta as Record<string, unknown>)
				: null;
		const requestId =
			typeof meta?.requestId === "string" ? meta.requestId : headerRequestId;

		if (response.ok && envelope.ok === true && "data" in envelope) {
			return envelope.data as T;
		}

		const errorBody =
			envelope.error !== null &&
			typeof envelope.error === "object" &&
			!Array.isArray(envelope.error)
				? (envelope.error as Record<string, unknown>)
				: null;

		if (errorBody && isServerErrorCode(errorBody.code)) {
			throw new KeyzoriError(
				errorBody.code,
				typeof errorBody.message === "string"
					? errorBody.message
					: `Keyzori request failed with ${errorBody.code}.`,
				{
					status: response.status,
					retryable:
						typeof errorBody.retryable === "boolean"
							? errorBody.retryable
							: response.status === 429 || response.status === 503,
					requestId,
					retryAfterSeconds,
					details: parseErrorDetails(errorBody.details),
					resourceIds: parseResourceIds(errorBody.resourceIds),
				},
			);
		}

		throw new KeyzoriError(
			"PROTOCOL_ERROR",
			`Unexpected Keyzori response envelope (HTTP ${response.status}).`,
			{
				status: response.status,
				retryable: false,
				requestId,
				retryAfterSeconds,
			},
		);
	}
}
