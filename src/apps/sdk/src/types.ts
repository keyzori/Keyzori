/** Recursive JSON value allowed inside Keyzori metadata objects. */
export type MetadataValue =
	string | number | boolean | null | Metadata | MetadataValue[];

/** Arbitrary JSON object attached to licenses, groups, and users. */
export type Metadata = { [key: string]: MetadataValue };

/** Character set used when generating formatted license credentials. */
export type KeyFormatCharset =
	"uppercase" | "lowercase" | "alphanumeric" | "hex";

/** Formatting template describing how a license credential is structured. */
export interface KeyFormat {
	/** Literal printable ASCII prefix preserved verbatim in the credential. */
	prefix: string;
	/** Literal printable ASCII separator placed between generated segments. */
	separator: string;
	/** Number of random character groups in the credential (1–32). */
	groups: number;
	/** Length of each random character group (1–128). */
	length: number;
	/** Character alphabet used for random characters in each group. */
	charset: KeyFormatCharset;
}

/** Calendar interval for recurring meter resets. */
export type MeterResetInterval = "day" | "week" | "month" | "year";

/** Numeric representation mode for a usage meter. */
export type MeterNumericMode = "integer" | "decimal";

/**
 * Half-open calendar reset schedule evaluated using PostgreSQL DST
 * gap/overlap resolution.
 */
export interface MeterSchedule {
	/** Recurring calendar period unit. */
	interval: MeterResetInterval;
	/** Local reset time in `HH:MM` format when not using `anchorAt`. */
	time?: string;
	/** IANA timezone name used to evaluate boundaries (defaults to `UTC`). */
	timezone?: string;
	/** ISO day of week (1 = Monday .. 7 = Sunday) for weekly schedules. */
	dayOfWeek?: number;
	/** Day of month (1–31) for monthly or yearly schedules. */
	day?: number;
	/** Month of year (1–12) for yearly schedules. */
	month?: number;
	/**
	 * Recurring local date/time in `timezone` without an offset. Used instead
	 * of `time`, `dayOfWeek`, `day`, and `month`.
	 */
	anchorAt?: string;
}

/** Current balance, definition, and period identity for a license meter. */
export interface MeterView {
	/** UUID of the underlying counter record. */
	counterId: string;
	/** Advances whenever the meter definition changes; no-op edits retain it. */
	definitionRevision: number;
	/** Advances on every manual reset, including resetting a zero balance. */
	resetGeneration: number;
	/**
	 * Opaque identity for this counter, definition revision, manual-reset
	 * generation, and calendar period (or lifetime when unscheduled).
	 */
	periodId: string;
	/** ISO-8601 start of the current period, or `null` for a lifetime meter. */
	periodStartedAt: string | null;
	/** ISO-8601 end of the current period, or `null` for a lifetime meter. */
	periodEndsAt: string | null;
	/** Meter identifier used in `consume({ usage })` requests. */
	name: string;
	/** Exact decimal string representing the current consumed balance. */
	value: string;
	/** Exact decimal limit string, or `null` when unlimited. */
	limit: string | null;
	/** Numeric precision mode enforced by the server. */
	numericMode: MeterNumericMode;
	/** Number of fractional digits allowed (0–6). */
	precision: number;
	/** ISO-8601 instant when metering begins, or `null` if immediate. */
	startsAt: string | null;
	/** Recurring reset schedule, or `null` for lifetime counters. */
	schedule: MeterSchedule | null;
	/** ISO-8601 instant of the next scheduled reset, or `null`. */
	nextResetAt: string | null;
	/** ISO-8601 instant of the most recent scheduled reset, or `null`. */
	lastScheduledResetAt: string | null;
	/** ISO-8601 instant of the most recent manual reset, or `null`. */
	lastResetAt: string | null;
}

/** Exact balances and immutable identity recorded for one consumed meter. */
export interface UsageEntry {
	/** UUID of the underlying counter record. */
	counterId: string;
	/** Definition revision active when usage was recorded. */
	definitionRevision: number;
	/** Manual-reset generation active when usage was recorded. */
	resetGeneration: number;
	/** Opaque identity for the counter revision, reset generation, and period. */
	periodId: string;
	/** ISO-8601 start of the period, or `null` for a lifetime counter. */
	periodStartedAt: string | null;
	/** ISO-8601 end of the period, or `null` for a lifetime counter. */
	periodEndsAt: string | null;
	/** Meter name charged by this consumption entry. */
	name: string;
	/** Exact decimal increment applied by this operation. */
	delta: string;
	/** Exact decimal balance immediately before the increment. */
	before: string;
	/** Exact decimal balance immediately after the increment. */
	after: string;
	/** Exact decimal limit in effect during consumption, or `null`. */
	limit: string | null;
}

/** Group summary returned on validation responses (`notes` is omitted). */
export interface ValidationGroup {
	/** Group UUID. */
	id: string;
	/** Human-readable group name. */
	name: string;
	/** Whether the group is currently enabled. */
	enabled: boolean;
	/** Group metadata object. */
	metadata: Metadata;
	/** ISO-8601 creation timestamp. */
	createdAt: string;
	/** ISO-8601 last-update timestamp. */
	updatedAt: string;
	/** Optional reason explaining why the group is disabled. */
	disabledReason: string | null;
	/** Identifier of the principal that created the group. */
	createdBy: string;
	/** Identifier of the principal that last updated the group. */
	updatedBy: string;
	/** Group-level key format override, or `null` to use global settings. */
	keyFormat: KeyFormat | null;
}

/** User summary returned on validation responses (`notes` is omitted). */
export interface ValidationUser {
	/** User UUID. */
	id: string;
	/** Human-readable user name. */
	name: string;
	/** Whether the user is currently enabled. */
	enabled: boolean;
	/** User metadata object. */
	metadata: Metadata;
	/** ISO-8601 creation timestamp. */
	createdAt: string;
	/** ISO-8601 last-update timestamp. */
	updatedAt: string;
	/** Optional reason explaining why the user is disabled. */
	disabledReason: string | null;
	/** Identifier of the principal that created the user. */
	createdBy: string;
	/** Identifier of the principal that last updated the user. */
	updatedBy: string;
}

/**
 * License details returned by `POST /validate`. Sensitive registration lists
 * (`hardwareIds`, `registeredIps`, `allowedIps`) and internal `notes` are
 * intentionally omitted by the server.
 */
export interface ValidatedLicense {
	/** License UUID (used as `licenseId` for `consume()`). */
	id: string;
	/** Whether the license is currently enabled. */
	enabled: boolean;
	/** Optional reason explaining why the license is disabled. */
	disabledReason: string | null;
	/** Associated group UUID, or `null` if ungrouped. */
	groupId: string | null;
	/** Associated user UUID, or `null` if unassigned. */
	userId: string | null;
	/** Associated group record without internal notes, or `null`. */
	group: ValidationGroup | null;
	/** Associated user record without internal notes, or `null`. */
	user: ValidationUser | null;
	/** ISO-8601 expiration instant, or `null` if the license never expires. */
	expiresAt: string | null;
	/** Maximum registered devices permitted, or `null` when unlimited. */
	deviceLimit: number | null;
	/** Maximum registered IP addresses permitted, or `null` when unlimited. */
	ipLimit: number | null;
	/** License metadata object. */
	metadata: Metadata;
	/** Current meter balances and definitions attached to the license. */
	meters: MeterView[];
	/** Key format used to generate this license credential. */
	keyFormat: KeyFormat;
	/** Identifier of the principal that created the license. */
	createdBy: string;
	/** Identifier of the principal that last updated the license. */
	updatedBy: string;
	/** ISO-8601 creation timestamp. */
	createdAt: string;
	/** ISO-8601 last-update timestamp. */
	updatedAt: string;
}

/** Outcome code returned by `POST /validate`. */
export type ValidationCode =
	| "VALID"
	| "LICENSE_INVALID"
	| "LICENSE_DISABLED"
	| "LICENSE_EXPIRED"
	| "USER_NOT_ALLOWED"
	| "USER_DISABLED"
	| "GROUP_NOT_ALLOWED"
	| "GROUP_DISABLED"
	| "IP_BLOCKED"
	| "IP_NOT_ALLOWED"
	| "IP_NOT_REGISTERED"
	| "HARDWARE_ID_REQUIRED"
	| "DEVICE_NOT_REGISTERED";

/** Request body accepted by `POST /validate`. */
export interface ValidateRequestBody {
	/** License credential string (1–4096 characters). */
	license: string;
	/** Optional expected group UUID (or `null` to require an ungrouped key). */
	expectedGroupId?: string | null;
	/** Optional user UUID that must match the license. */
	userId?: string;
	/** Optional hardware identifier to check device registration against. */
	hardwareId?: string;
}

/** Result payload returned by `client.validate()` and `POST /validate`. */
export interface ValidationResult {
	/** Whether the license passed all eligibility checks. */
	valid: boolean;
	/** Machine-readable validation outcome code. */
	code: ValidationCode;
	/** Human-readable explanation matching `code`. */
	reason: string;
	/** ISO-8601 timestamp when the server evaluated eligibility. */
	evaluatedAt: string;
	/** License snapshot when the credential resolved to a license, else `null`. */
	license: ValidatedLicense | null;
}

/** Request body accepted by `POST /licenses/consume`. */
export interface ConsumeRequestBody {
	/** UUID of the license whose meters will be incremented. */
	licenseId: string;
	/** Optional expected group UUID (or `null` to require an ungrouped key). */
	expectedGroupId?: string | null;
	/** Optional hardware identifier to verify device registration. */
	hardwareId?: string;
	/** Map of meter names to exact non-negative decimal increment strings. */
	usage: Record<string, string>;
}

/** Result payload returned by `client.consume()` and `POST /licenses/consume`. */
export interface ConsumeResult {
	/** UUID of the committed usage operation. */
	id: string;
	/** UUID of the license whose meters were consumed. */
	licenseId: string;
	/** ISO-8601 timestamp when the consumption was recorded. */
	consumedAt: string;
	/** `true` when returned from the server's idempotent retry record. */
	replayed: boolean;
	/** Per-meter balance transitions applied by this operation. */
	entries: UsageEntry[];
}

/** Result payload returned by `GET /ip`. */
export interface ClientIpResult {
	/** Normalized client IP address observed by the Keyzori server. */
	ip: string;
}

/** Error codes emitted by the Keyzori HTTP API. */
export type ServerErrorCode =
	| "INVALID_REQUEST"
	| "USER_ID_REQUIRED"
	| "GROUP_ID_REQUIRED"
	| "HARDWARE_ID_REQUIRED"
	| "INVALID_USAGE_METER"
	| "IDEMPOTENCY_KEY_REUSED"
	| "UNAUTHORIZED"
	| "FORBIDDEN"
	| "NOT_FOUND"
	| "CONFLICT"
	| "CURSOR_EXPIRED"
	| "SECRET_ALREADY_ISSUED"
	| "BULK_OPERATION_FAILED"
	| "PAYLOAD_TOO_LARGE"
	| "UNSUPPORTED_MEDIA_TYPE"
	| "CLIENT_VERSION_REQUIRED"
	| "CLIENT_VERSION_UNSUPPORTED"
	| "RATE_LIMITED"
	| "SERVICE_UNAVAILABLE"
	| "INTERNAL_ERROR";

/** All error codes raised by `KeyzoriError`. */
export type KeyzoriErrorCode =
	ServerErrorCode | "NETWORK_ERROR" | "TIMEOUT_ERROR" | "PROTOCOL_ERROR";

/** Error codes raised by `KeyzoriHwidError`. */
export type KeyzoriHwidErrorCode =
	| "CONTAINER_SEED_REQUIRED"
	| "SEED_IO_ERROR"
	| "MACHINE_ID_UNAVAILABLE"
	| "INVALID_HWID";

/** Field-level error detail returned inside a Keyzori error envelope. */
export interface KeyzoriErrorDetail {
	/** Request field path (e.g. `body.usage` or `body.license`). */
	path: string;
	/** Short validation message describing why the field was rejected. */
	message: string;
}

/** Pagination metadata returned on list responses. */
export interface ResponsePageMeta {
	/** Maximum number of items requested for this page. */
	limit: number;
	/** Opaque cursor for the next page, or `null` when exhausted. */
	nextCursor: string | null;
	/** Whether additional pages are available. */
	hasMore: boolean;
}

/** Operation replay metadata returned on idempotent responses. */
export interface ResponseOperationMeta {
	/** Whether the server replayed a previously committed operation. */
	replayed: boolean;
}

/** Correlation and pagination metadata present on every Keyzori envelope. */
export interface ResponseMeta {
	/** Server-assigned request correlation ID (UUIDv7). */
	requestId: string;
	/** Pagination metadata when the operation returns a cursor page. */
	page?: ResponsePageMeta;
	/** Idempotency replay flag when the operation replayed a receipt. */
	operation?: ResponseOperationMeta;
}

/** Error body inside a failed Keyzori HTTP response envelope. */
export interface ApiErrorBody {
	/** Machine-readable Keyzori error code. */
	code: ServerErrorCode;
	/** Human-readable summary message. */
	message: string;
	/** Whether retrying the request may succeed later. */
	retryable: boolean;
	/** Optional field-level validation details. */
	details?: KeyzoriErrorDetail[];
	/** Optional UUIDs of resources involved in the error. */
	resourceIds?: string[];
}

/** Standard JSON response envelope emitted by all Keyzori JSON endpoints. */
export type ApiResponse<T> =
	| { ok: true; data: T; error: null; meta: ResponseMeta }
	| { ok: false; data: null; error: ApiErrorBody; meta: ResponseMeta };

/** Minimal Fetch function signature compatible with Node.js, Bun, and mocks. */
export type FetchLike = (
	input: string | URL | Request,
	init?: RequestInit,
) => Promise<Response>;

/** Options passed to `new KeyzoriClient(options)`. */
export interface KeyzoriClientOptions {
	/** Base URL of the Keyzori server (`http:` or `https:`, no credentials). */
	serverUrl: string;
	/** License credential to validate and consume against (1–4096 chars). */
	licenseKey: string;
	/**
	 * Scoped Keyzori API key (`kz_key_<uuidv7>_<64-hex>`). Never pass
	 * `KZ_MASTER_KEY` to the SDK.
	 */
	apiKey: string;
	/** Explicit hardware ID override (1–512 chars, no NUL bytes). */
	hwid?: string;
	/**
	 * Path to a persistent seed file used to derive a stable hardware ID inside
	 * generic Docker/OCI containers (created with mode `0600` if missing).
	 */
	hwidSeedPath?: string;
	/** Default expected group UUID (or `null` for ungrouped licenses). */
	expectedGroupId?: string | null;
	/** Per-request timeout in milliseconds (defaults to `10000`). */
	timeoutMs?: number;
	/** Custom Fetch implementation (defaults to `globalThis.fetch`). */
	fetch?: FetchLike;
}

/** Lazy, cached environment identifiers exposed by `client.info`. */
export interface KeyzoriEnvironmentInfo {
	/**
	 * Stable hardware identifier for this machine or container. Resolved lazily
	 * and cached per client instance (retried automatically if resolution fails).
	 */
	readonly hwid: Promise<string>;
	/**
	 * Normalized client IP address observed by the Keyzori server. Reuses the
	 * cached `X-Keyzori-Client-Ip` header when already captured, otherwise sends
	 * a single-flight `GET /ip` request.
	 */
	readonly ip: Promise<string>;
}

/** Per-call options for `client.validate(options?)`. */
export interface ValidateOptions {
	/** Override the default `expectedGroupId` (`null` requires ungrouped). */
	expectedGroupId?: string | null;
	/** Optional user UUID that must match the license. */
	userId?: string;
	/**
	 * Explicit hardware ID override for this call, or `null` to omit
	 * `hardwareId` from the request body.
	 */
	hardwareId?: string | null;
	/** Set to `false` to skip automatic hardware ID resolution and omission. */
	includeHwid?: boolean;
	/** Optional abort signal combined with the client request timeout. */
	signal?: AbortSignal;
}

/** Per-call options for `client.consume(options)`. */
export interface ConsumeOptions {
	/** Required printable ASCII `Idempotency-Key` header (1–256 chars). */
	idempotencyKey: string;
	/** Map of meter names to exact non-negative decimal increment strings. */
	usage: Record<string, string>;
	/**
	 * Explicit license UUID. When omitted, reuses the cached ID from the most
	 * recent validation or automatically calls `validate()` first.
	 */
	licenseId?: string;
	/** Override the default `expectedGroupId` (`null` requires ungrouped). */
	expectedGroupId?: string | null;
	/**
	 * Explicit hardware ID override for this call, or `null` to omit
	 * `hardwareId` from the request body.
	 */
	hardwareId?: string | null;
	/** Set to `false` to skip automatic hardware ID resolution and omission. */
	includeHwid?: boolean;
	/** Optional abort signal combined with the client request timeout. */
	signal?: AbortSignal;
}
