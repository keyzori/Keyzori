import type {
	KeyzoriErrorCode,
	KeyzoriErrorDetail,
	KeyzoriHwidErrorCode,
} from "./types.js";

/** Construction options for {@link KeyzoriError}. */
export interface KeyzoriErrorOptions {
	/** HTTP status code returned by the server, or `null` for transport errors. */
	status?: number | null;
	/** Whether retrying the request may succeed later. */
	retryable?: boolean;
	/** Server-assigned request correlation ID, if available. */
	requestId?: string | null;
	/** Delay in seconds from the `Retry-After` response header, if present. */
	retryAfterSeconds?: number | null;
	/** Field-level validation error details from the server envelope. */
	details?: readonly KeyzoriErrorDetail[];
	/** Resource UUIDs referenced by the server error response. */
	resourceIds?: readonly string[];
	/** Underlying error cause, if any. */
	cause?: unknown;
}

/**
 * Structured error thrown by `KeyzoriClient` when an HTTP request fails, returns
 * an error envelope, times out, is aborted, or violates the wire protocol.
 */
export class KeyzoriError extends Error {
	override readonly name = "KeyzoriError";
	/** Machine-readable Keyzori server or client transport error code. */
	readonly code: KeyzoriErrorCode;
	/** HTTP status code from the response, or `null` when no response arrived. */
	readonly status: number | null;
	/** Whether retrying the request may succeed. */
	readonly retryable: boolean;
	/** Server-assigned request correlation ID (`X-Request-Id` / `meta.requestId`). */
	readonly requestId: string | null;
	/** Parsed `Retry-After` delay in seconds, or `null` when absent. */
	readonly retryAfterSeconds: number | null;
	/** Field-level validation details reported by the server. */
	readonly details: readonly KeyzoriErrorDetail[];
	/** Resource UUIDs reported by the server. */
	readonly resourceIds: readonly string[];

	constructor(
		code: KeyzoriErrorCode,
		message: string,
		options: KeyzoriErrorOptions = {},
	) {
		super(
			message,
			options.cause !== undefined ? { cause: options.cause } : undefined,
		);
		this.code = code;
		this.status = options.status ?? null;
		this.retryable = options.retryable ?? false;
		this.requestId = options.requestId ?? null;
		this.retryAfterSeconds = options.retryAfterSeconds ?? null;
		this.details = options.details ? [...options.details] : [];
		this.resourceIds = options.resourceIds ? [...options.resourceIds] : [];
	}
}

/**
 * Error thrown when hardware ID resolution cannot produce a valid, stable
 * machine or container identifier.
 */
export class KeyzoriHwidError extends Error {
	override readonly name = "KeyzoriHwidError";
	/** Machine-readable HWID resolution failure code. */
	readonly code: KeyzoriHwidErrorCode;

	constructor(code: KeyzoriHwidErrorCode, message: string, cause?: unknown) {
		super(message, cause !== undefined ? { cause } : undefined);
		this.code = code;
	}
}
