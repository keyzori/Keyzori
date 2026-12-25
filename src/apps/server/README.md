# Keyzori developer guide

Keyzori manages licence keys for internal developer integrations, including authentication-token validation. Groups organise related keys and control their eligibility; they do not represent application feature entitlements. There is no Keyzori dashboard. `keyzori/Keyzori` is a Bun monorepo containing the server under `src/apps/server/` and the official TypeScript SDK under [`src/apps/sdk/`](../sdk/README.md) (npm package `@keyzori/sdk`).

## Run

Use the exact [Bun pin](../../../CONTRIBUTING.md), PostgreSQL 17+ and Redis. From the repository root, run `bun install --frozen-lockfile`, copy [`.env.example`](../../../.env.example) to `.env`, and generate `KZ_MASTER_KEY` with `bun run master-key`.

For one-click Docker Compose deployment, [`compose.yml`](../../../compose.yml) is a self-contained three-service stack (`server`, `postgres`, `redis`) with no local bind mounts. Set only two required variables: `KZ_MASTER_KEY` and `KZ_DATABASE_PASSWORD` (use a random 32-byte hexadecimal password, for example `openssl rand -hex 32`):

```sh
docker compose up --pull always -d
```

To pin a specific registry image or digest, set `KZ_IMAGE`. To build and run from a local checkout (including an unreleased commit), layer [`compose.build.yml`](../../../compose.build.yml):

```sh
docker compose -f compose.yml -f compose.build.yml build server
docker compose -f compose.yml -f compose.build.yml up --no-build -d
```

Under Compose, the `server` container runs `migrate-and-serve` against stock PostgreSQL and Redis. When `KZ_MIGRATION_DATABASE_URL` is omitted, `migrate-and-serve` uses `KZ_DATABASE_URL` as a privileged bootstrap login (`CREATEROLE` or superuser), atomically provisions `keyzori_migrator` and `keyzori_server` with distinct HKDF-SHA256 passwords derived from the bootstrap password and database name, applies pending migrations as `keyzori_migrator`, clears the bootstrap URL from `Bun.env`, and serves as `keyzori_server`. The runtime role cannot execute DDL, alter migration history, or update/delete `audit_logs` and `usage_operations`. Re-running startup idempotently verifies role attributes and schema grants while refusing any unversioned nonempty database without modifying existing data. PostgreSQL persists in a named volume, Redis runs statelessly in `tmpfs`, only `127.0.0.1:6284` is published to the host, and the server container runs as UID `65532` with a read-only root filesystem, `no-new-privileges:true` and all Linux capabilities dropped.

Before applying migrations that build or alter history indexes, schedule downtime and stop every older Keyzori server replica and background worker connected to the database so DDL locks do not contend with live traffic. Under Compose, stop the existing `server` service before starting the updated stack; for source deployments, stop running processes, run the migration command, and start the new version once migration commits.

For externally managed PostgreSQL where schema-owner credentials must never enter the serving process, provision distinct migrator and runtime roles following [`RoleProvisioner.ts`](core/database/RoleProvisioner.ts) (`localProvisionStatements`) and supply separate environments from your supervisor or secret store:

```sh
# Offline migration job: uses KZ_MIGRATION_DATABASE_URL (no Redis or KZ_MASTER_KEY needed).
bun --no-env-file src/apps/server/main.ts migrate

# Runtime server: restricted KZ_DATABASE_URL, KZ_REDIS_URL, KZ_MASTER_KEY and optional listener/proxy variables.
bun --no-env-file src/apps/server/main.ts serve
```

`migrate` reads only database configuration (`KZ_MIGRATION_DATABASE_URL`, falling back to `KZ_DATABASE_URL` for `migrate` only). `prepare-restore` always requires an explicit `KZ_MIGRATION_DATABASE_URL` and verifies schema-owner authority before writing. `serve` verifies exact migration history, effective and assumable runtime role restrictions, and the event-publication checkpoint; it fails closed on incompatible state without migrating, resetting or repairing data. When a single startup command must run against pre-provisioned external roles, run `migrate-and-serve` with both `KZ_MIGRATION_DATABASE_URL` (schema owner) and `KZ_DATABASE_URL` (restricted runtime login) targeting the same database. `bun run dev` runs source locally with `--watch`.

`keyzori_server` is the canonical runtime privilege grantee. External deployments may define `keyzori_server` as a `NOLOGIN` role and grant it to a separately named runtime login, provided the login cannot assume database/schema/table ownership, DDL privileges, or write access to `drizzle.__drizzle_migrations` or `UPDATE`/`DELETE` on `audit_logs` and `usage_operations`. Ensure the runtime role can read `public.settings`, keep ownership of the database and the `public` and `drizzle` schemas with separate roles, and preserve ownership and grants alongside data during backups and restores.

## Environment

| Variable                     | Meaning and default                                                                                                                                            |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `KZ_MASTER_KEY`              | Required unrestricted `kz_key_<64 hex>` credential from `bun run master-key`. Never stored as an API-key resource; also derives the webhook AES-256-GCM key.   |
| `KZ_DATABASE_URL`            | Required PostgreSQL URL (restricted runtime role for `serve`; bootstrap or runtime role for `migrate-and-serve`). Wired automatically in Compose.              |
| `KZ_REDIS_URL`               | Required `redis:` or `rediss:` connection URL. Wired automatically in Compose.                                                                                 |
| `KZ_DATABASE_PASSWORD`       | Required for Docker Compose only; sets PostgreSQL's bootstrap password and derives distinct `keyzori_migrator` and `keyzori_server` passwords.                 |
| `KZ_MIGRATION_DATABASE_URL`  | Optional separate schema-owner PostgreSQL URL for `migrate`, `prepare-restore` or dual-URL `migrate-and-serve`.                                                |
| `KZ_API_HOST`, `KZ_API_PORT` | Optional IP literal and port for the HTTP/WebSocket listener; defaults to `0.0.0.0:6284` (`.env.example` binds `127.0.0.1`).                                   |
| `KZ_LOG_LEVEL`               | Optional structured JSON log threshold: `debug`, `info`, `warn` or `error`; defaults to `info`.                                                                |
| `KZ_TRUSTED_PROXIES`         | Optional comma-separated trusted proxy IPs or CIDRs; defaults to none. When non-empty, resolves `X-Forwarded-For` right-to-left up to the first untrusted hop. |
| `KZ_IMAGE`                   | Optional full container image reference (tag or immutable digest) overriding the default release image in [`compose.yml`](../../../compose.yml).               |

Dynamic operational policies—`rateLimitEnabled`, `validateRequestsPerMinute`, `adminRequestsPerMinute`, `corsOrigins`, `streamOrigins`, `globalFormatEnabled`, `globalKeyFormat`, `globalDeniedIps`, `failureThreshold`, `failureWindowSeconds`, `failureCooldownSeconds`, `idempotencyRetentionSeconds`, `eventRetentionDays`, `webhookTimeoutSeconds`, `webhookHistoryDays`, `webhookAllowedOrigins`, `webhookPrivateDestinations` and `defaultPageLimit`—are managed at runtime through master-only `GET /settings` and `PATCH /settings` rather than environment variables.

Each server process uses built-in capacity budgets: 10 PostgreSQL connections total (9 foreground + 1 isolated event-publication connection), up to 128 in-flight HTTP requests, 256 pending Redis commands, 600 pre-authentication requests per minute per immediate peer IP, 100 active WebSocket streams per process, and client-version lag up to 2 releases. Local Bun runs load `.env` automatically; production containers and `--no-env-file` invocations read injected environment variables only. Never commit secrets or place credentials in URLs.

## Responses and API access

Authenticated HTTP and WebSocket endpoints—including `GET /ip`, `POST /validate`, `POST /licenses/consume`, administration and `/events/stream`—require `Authorization: Bearer <API or master credential>` and `X-Keyzori-Client-Version: <SemVer 2.0 version>`. Every HTTP response includes `X-Keyzori-Server-Version` and `X-Request-Id`; authenticated responses also include `X-Keyzori-Client-Ip` (the normalized client IP observed by the server, exposed via CORS). Public probes (`GET /live`, `GET /health`), `OPTIONS /validate`, `GET /health/diagnostics` and `GET /metrics` do not require `X-Keyzori-Client-Version`.

Client-version checks run in memory before database authentication:

- Missing, padded or non-SemVer values (or build metadata/leading `v`) return HTTP `400` (`CLIENT_VERSION_REQUIRED`).
- Clients on a different major version, ahead of the server, mixing prerelease and stable channels, or more than 2 releases behind the server return HTTP `426` (`CLIENT_VERSION_UNSUPPORTED`).

Mutation requests (`POST`, `PATCH`, `DELETE`) require `Content-Type: application/json`. API paths and JSON payloads use the spelling `/licenses`. Browser CORS is disabled everywhere except `/validate`, where `corsOrigins` in `/settings` permits exact HTTP(S) origins or `*`.

All JSON endpoints return the envelope validated by [`Response.ts`](core/http/Response.ts):

```json
{
  "ok": true,
  "data": { "id": "..." },
  "error": null,
  "meta": { "requestId": "..." }
}
```

Failures return `ok:false`, `data:null` and `error:{code,message,retryable}`, optionally adding redacted schema `details:[{path,message}]` or `resourceIds` (on `SECRET_ALREADY_ISSUED`). Status codes remain semantic: `400` invalid input or missing client version, `401` unauthenticated (`WWW-Authenticate: Bearer`), `403` forbidden, `404` not found, `409` state or idempotency conflict, `410` expired activity cursor, `413` payload over 1 MiB, `415` unsupported media type, `426` unsupported client version, `429` rate limited (`Retry-After` when available), and `503` dependency or admission unavailable. Only `429` and `503` set `retryable:true`; do not blindly retry permanent client errors.

Collection endpoints always return an array in `data` and `meta.page:{limit,nextCursor,hasMore}`. Default page size follows `defaultPageLimit` (`50` by default, max `100`). Pass `cursor` with identical filters, `sort` and `direction`; pages are not point-in-time snapshots, and resource cursors are bounded to 1,024 characters. Fetch single resources via `/licenses/:id`, `/groups/:id`, `/users/:id`, `/api-keys/:id`, `/webhooks/:id` or `/webhooks/deliveries/:id` (collection routes reject `?id=`). `GET /licenses` returns summaries while `GET /licenses/:id` returns the full administrative view. `GET /audits` enforces a 4 MiB response budget (always admitting at least one oversized record intact), supports `?id=<uuid>` as a single-element collection filter, and should be paged until `nextCursor` is `null` even when a page returns fewer rows than `limit`. Metadata-bearing collections (`/licenses`, `/groups`, `/users`) support exact top-level scalar filters via `metadata.<key>` (strings) and `metadataNumber.<key>` (numbers).

`GET /live` checks process liveness without touching PostgreSQL or Redis and bypasses normal concurrency slots while respecting shutdown and header/URL bounds. `GET /health` probes PostgreSQL and Redis (coalesced and cached for ~1 second, reporting `checkedAt` and `ageMs`), returning `200` when healthy or `503` with a diagnostic envelope (or an error envelope if rejected at admission); the container `HEALTHCHECK` calls `src/apps/server/main.ts healthcheck` against `/health`. `GET /ip` (`licenses:validate`, no query string, returns `data:{ip}`), `POST /validate`, `OPTIONS /validate`, `POST /licenses/consume` and undeclared paths share the runtime admission lane: its ceiling is `min(128, 256, 16 * foregroundPoolSize)` minus `min(8, ceil(capacity / 16), capacity - 1)` reserved control slots, admitting `120` concurrent runtime requests while keeping `8` slots available for control and operator routes up to `128` total in-flight requests. Size total replica pools within PostgreSQL `max_connections`.

`GET /health/diagnostics` (redacted dependency failure causes) and `GET /metrics` (Prometheus text exposition for request latencies, admission rejections, event publication lag, active streams and webhook queues) are master-only and share normal peer and principal admission. Check metric observation timestamps before treating a `0` gauge during an outage as an empty backlog.

Run `bun run openapi` to emit `dist/server/openapi.json` offline from the mounted route graph, including request/response schemas, required and conditional scopes, WebSocket frame extensions and the outbound webhook contract.

## Permissions

Only `KZ_MASTER_KEY` can access `/api-keys`, `/settings`, `/metrics` and `/health/diagnostics`. The master credential never appears in database tables or API responses. API keys support `name`, `description` and `expiresAt` (no custom metadata). `POST /api-keys` requires `Idempotency-Key`, discloses `data.credential` once, and creates the key disabled with `scopes:[]`, `allGroups:false` and `groupIds:[]`. Grant scopes and groups via `PATCH /api-keys`, then enable via `POST /api-keys/enable`:

```json
{
  "ids": ["<api-key-id>"],
  "changes": {
    "scopes": ["licenses:read", "usage:consume"],
    "allGroups": false,
    "groupIds": ["<group-id>"]
  }
}
```

Concrete capabilities—such as `licenses:read`, `licenses:validate`, `licenses:create`, `usage:consume`, `usage:adjust`, `devices:register`, `ips:register`, `events:read`, `events:subscribe`, `audits:read` and `webhooks:create`—are enumerated in [`scopes.ts`](core/auth/scopes.ts). Wildcards like `licenses:*` expand to known actions at write time so future capabilities are never granted implicitly.

Selected `groupIds` exclude ungrouped licences. `allGroups:true` covers every group plus ungrouped keys without implying action scopes; per-licence API-key scoping does not exist. Creating groups (`POST /groups`) and mutating users (`POST`/`PATCH`/`DELETE /users`, `enable`, `disable`) require `allGroups:true` because those records span groups. Compound operations enforce secondary scopes transactionally:

- Deleting groups (`DELETE /groups`, `POST /groups/detach-licenses`) requires `groups:delete` and `licenses:disable`.
- Deleting users (`DELETE /users`) requires `users:delete` and `licenses:delete`.
- Updating counter definitions on `PATCH /licenses` (`changes.meters`) requires `licenses:update` and `usage:adjust` (up to 256 licence-meter pairs per bulk request, counting both upserts and removals).
- Assigning a non-null `userId` on `POST /licenses` or `PATCH /licenses` requires `users:read`.
- Every `/webhooks` endpoint requires `events:read` alongside its `webhooks:*` action scope.

Group-scoped `GET /users` reads return only users linked to licences visible to the caller. Mutations on groups, users, licences and webhooks return full resource records only when the caller also holds the corresponding `*:read` scope; otherwise they return `{id}` acknowledgements (while `POST /licenses`, `POST /licenses/rotate` and `POST /webhooks` still disclose a newly issued `credential` or `secret` once). Existing API-key references to a deleted group may be preserved or removed during `PATCH /api-keys`, whereas adding new `groupIds` requires existing groups.

`licenses:read` authorises the full administrative licence view—including meter balances and registered hardware/IP lists—without needing `usage:read`, `devices:read` or `ips:read`. Historical usage operations (`GET /usage/operations`) and meter/usage events require `usage:read`; hardware and IP event families require `devices:read` and `ips:read`. Selected-group principals never receive global events or global audit rows. API-key, settings and webhook lifecycle events are master-only. Transfer history across groups requires authority over every involved historical group (or `allGroups:true` when an ungrouped side is involved). Webhook ownership and current action/group grants are re-verified at management, enqueue, claim and immediately prior to network transmission.

## Groups, users and key state

`groupId` and `userId` on a licence are both optional (`null` by default). Newly created licences, groups, users, API keys and webhooks always start disabled.

- Disabling a group makes its licences ineligible immediately; re-enabling the group restores eligibility only for licences that are themselves enabled, unexpired and otherwise eligible.
- Deleting a group retains its licences, sets `groupId` to `null` and disables them (preserving any existing `disabledReason`, or recording that the group was deleted). Those licences must be explicitly re-enabled before use.
- Disabling a user makes linked licences ineligible; deleting a user deletes linked licences while retaining historical audit, event and accepted-usage records.
- Moving an enabled licence away from a disabled group or user requires disabling the licence first, updating its parent association, and explicitly re-enabling it if appropriate.
- `POST /licenses/disable` accepts `{"ids":["<id>"],"reason":"Access suspended"}` and surfaces that reason in validation responses. `POST /licenses/enable` clears `disabledReason` without extending `expiresAt` or overriding disabled parents.

`DELETE` endpoints require `confirm:true` and a non-empty `reason`. Bulk ID lists accept at most `100` IDs. Deleting a group or user that affects more than `1,000` licences fails atomically with `409 CONFLICT`. To delete a large group safely, disable it first, detach licences in audited batches of up to `100` via `POST /groups/detach-licenses` with `{groupId,ids,reason}` and a unique `Idempotency-Key`, then delete the group once remaining members fit within `1,000`. For a large user, disable the user first and delete linked licences in authorised batches before deleting the user.

## First licence

Using `KZ_MASTER_KEY` or an authorised backend API key (always supplying `X-Keyzori-Client-Version`):

1. `POST /licenses` with `{}` and a unique `Idempotency-Key`. Store `data.id` and the one-time `data.credential` securely.
2. `POST /licenses/enable` with `{"ids":["<id>"]}`.
3. `POST /validate` from your backend using `Authorization: Bearer <validator API key or master>` (`licenses:validate`, plus `allGroups:true` for ungrouped keys) and `{"license":"<credential>","expectedGroupId":null}`—or run [`examples/check-licence.mjs`](examples/check-licence.mjs).

To scope keys by product or environment, create and enable a group via `/groups` and pass `groupId` when issuing the licence (and enable any linked user). Plaintext licence credentials are returned only upon creation or rotation.

## Validation and key exposure

`POST /validate` requires backend Bearer authentication (`licenses:validate` and applicable group authority) and never consumes usage or registers hardware/IPs. Validated eligibility decisions return HTTP `200` with `data:{valid,code,reason,evaluatedAt,license}`. Unknown credentials and licences outside the caller's group authority both return `valid:false`, `code:"LICENSE_INVALID"` and `license:null` so out-of-scope keys cannot be enumerated. Visible licences return their validation view even when disabled, expired or mismatched on `expectedGroupId`. Dependency outages return errors such as `503`, never a synthetic `valid:false`.

`expectedGroupId` controls purpose binding:

| `expectedGroupId` | Accepted licence association                   |
| ----------------- | ---------------------------------------------- |
| Omitted           | Any group or ungrouped (no group check).       |
| `null`            | Ungrouped licences only.                       |
| Group UUID        | Only licences currently assigned to that UUID. |

Optional `userId` asserts the linked user; optional `hardwareId` checks a registered device when `maxHardware` is non-null. Expiry is exclusive (`now >= expiresAt` is expired according to PostgreSQL transaction time).

The validation view (`data.license`) includes IDs, enabled state and `disabledReason`, `expiresAt`, linked group/user names and `metadata`, licence `metadata`, key format, creator/updater IDs and timestamps, all named meters (projected values, limits and reset schedules), and `maxHardware`/`maxIps` caps. It omits administrative `notes` on the licence, group and user, registered hardware IDs, registered IP addresses, `allowedIps` rules, credential hashes and all API/webhook secrets (administrative detail requires `GET /licenses/:id` with `licenses:read`). If your backend forwards validation payloads to end users, treat `metadata` and meter state as user-visible and keep internal operator remarks in `notes`. Exhausted counters do not flip `data.valid`; your application enforces feature or quota policy from the returned meter snapshot.

When `maxHardware` or `maxIps` is `null`, validation does not require prior registration of that identifier type; `0` permits no registrations. Each licence can store at most `1,000` registered hardware IDs and `1,000` registered IPs regardless of cap. Lowering a positive cap retains existing registrations while blocking new ones until count drops below the cap. Manage registrations explicitly through `POST /licenses/hardware/register`, `POST /licenses/hardware/remove`, `POST /licenses/ips/register` and `POST /licenses/ips/remove`.

## Usage counters and retries

Configure up to `128` named counters per licence via `meters:{upsert:[...],remove:[...]}` on `POST /licenses` or `PATCH /licenses`. New counters start at `"0"`, default to integer mode (`precision: 0`), are unbounded when `limit` is omitted or `null`, and never reset when `schedule` is omitted or `null`. A limit of `"0"` rejects any positive charge. Decimal counters default to `precision: 6` and accept explicit precisions `0`–`6`.

Balances, limits and increments are canonical decimal **strings** with at most `15 - precision` integer digits and `precision` fractional digits (`15` integer digits at precision `0`; `9` integer and `6` fractional digits at precision `6`). Arithmetic executes in PostgreSQL `numeric` without floating-point rounding; excess fractional digits are rejected, precision edits must preserve existing balances, and partial counter upserts retain omitted attributes and current usage.

```json
{
  "meters": {
    "upsert": [
      {
        "name": "requests",
        "limit": "1000",
        "schedule": {
          "interval": "month",
          "day": 1,
          "time": "00:00",
          "timezone": "UTC"
        }
      }
    ]
  }
}
```

`POST /licenses/consume` requires `KZ_MASTER_KEY` or an enabled API key with `usage:consume` and group authority, plus a unique `Idempotency-Key` header:

```json
{ "licenseId": "<id>", "usage": { "requests": "1" } }
```

Every increment must be strictly positive. Multi-meter charges commit or roll back atomically under per-licence serialisation across replicas, preventing double-spend while verifying current licence eligibility, counter `startsAt` instants and any active registration requirements. Successful responses report the operation `id`, timestamp, `replayed` flag, and per-counter before/after/limit strings alongside `counterId`, `definitionRevision`, `resetGeneration`, `periodId` and period bounds. Concurrent `POST /validate` calls read a consistent committed snapshot without blocking on or writing resets.

Retries of `POST /licenses/consume` must send the exact same `Idempotency-Key` and request body. Accepted consumption deduplicates permanently by `(licenseId, principalId, idempotencyKey)` in `usage_operations` across counter resets and licence rotations, while still rechecking the caller's live authentication, permissions and licence eligibility on replay (payload mismatches return `409`). Use `GET /usage/operations/:id` (`usage:read` plus historical group authority) to inspect retained receipts even after licence deletion, or `GET /usage/operations?licenseId=<id>` with the original `Idempotency-Key` header to recover a lost consumption response without charging again.

Administrative mutations use expiring idempotency receipts controlled by `idempotencyRetentionSeconds` (`86400` seconds / 24 hours by default). Credential/secret issuance and rotation endpoints require `Idempotency-Key`, never replay plaintext secrets, and return `409 SECRET_ALREADY_ISSUED` with `error.resourceIds` on duplicate retries. `POST /licenses/meters/adjust` requires `usage:adjust` and an explicit `action` (`set`, `increment`, `decrement` or `reset`; only `reset` omits `value`). Write timestamps (`expiresAt`, `startsAt`) accept at most millisecond precision (3 fractional digits).

## Reset boundaries

Reset schedules specify `interval` (`day`, `week`, `month` or `year`) and an IANA/PostgreSQL `timezone` (default `UTC`). Supply either explicit wall-clock fields with `time` (`HH:mm`—plus `dayOfWeek` `1`–`7` Monday–Sunday for `week`, `day` `1`–`31` for `month`, or `month` and `day` for `year`) or a timezone-local `anchorAt` timestamp without offset (for example `2028-02-29T09:00:00`), never both.

Reset periods are half-open `[periodStartedAt, periodEndsAt)`. Month-end anchors clamp to shorter months and restore the target day in longer months; leap-day yearly anchors clamp to February 28 in non-leap years. Optional counter `startsAt` is an absolute timestamp with UTC offset that blocks consumption prior to that instant without altering licence validity or `schedule.anchorAt` phase. PostgreSQL resolves forward DST gaps using the pre-transition offset and repeated wall times using the post-transition offset; see [PostgreSQL datetime rules](https://www.postgresql.org/docs/current/datetime-invalid-input.html).

`POST /validate` projects overdue counters as `"0"` read-only. Consumption, meter adjustments, licence updates and periodic background maintenance materialise overdue resets under row locks, collapsing multiple elapsed intervals into a single current-period write and tracking `nextResetAt`, `lastScheduledResetAt` and `lastResetAt` separately.

## Activity and WebSocket integrations

`GET /events` (`events:read`) returns authorised published events in monotonically increasing `sequence` string order (`limit` `1`–`100`, paged via `meta.page.nextCursor`). Omitting `cursor` starts from the oldest retained event; empty pages can still advance `nextCursor` past events outside the caller's grants.

Events follow versioned discriminated schemas carrying `id`, `epoch`, `sequence`, `resource:{type,id,revision}` and minimal domain identifiers. Treat events as invalidations rather than full state snapshots: serialise refetches per subject, track per-resource revision high-waters, and deduplicate irreversible side effects by `event.id`. For initial bootstrap or `410 CURSOR_EXPIRED` recovery, fetch `GET /events/watermark` (or capture the WebSocket `ready` frame watermark) **before** scanning resource pages into isolated staging storage, replay events from that watermark cursor, and atomically promote the staged projection only after catch-up completes (`hasMore:false`). Reset revision high-waters whenever `epoch` changes. Because an API key only receives event families matching its read scopes (and group-scoped keys never receive global `user.*` events), periodically rebuild composite projections when full field parity is required.

`GET /events/stream` (`events:subscribe`) upgrades to a server-to-server WebSocket authenticated with `Authorization: Bearer <credential>` and `X-Keyzori-Client-Version`. Query strings and URL credentials are rejected; if an `Origin` header is present (for example through an authenticated proxy), it must match `streamOrigins` in `/settings`.

1. Upon upgrade, the server acquires Redis stream leases (`5` per principal, `20` per resolved client IP across replicas, plus `100` active streams per process) and sends `{type:"ready",schemaVersion:1,watermark,sessionExpiresAt,...}`.
2. Send one `{"type":"subscribe","cursor":"<saved cursor>"}` frame (under 1 KiB) before the subscription timeout; omit `cursor` to replay from the retained floor, or disconnect after capturing `ready.watermark` to perform an off-socket resource scan before reconnecting with `watermark.cursor`.
3. Process `{type:"events",data:[...],cursor,hasMore}` frames (up to 256 KiB) in order and persist `cursor` atomically **after** committing each batch. Protocol errors emit `{type:"error",code}` prior to closing.

Sessions last at most 15 minutes. Slow consumers or capacity limits close with `1013`, server shutdown/restart closes with `1012`, and expired cursors, lease expiry or policy violations close with `1008`; reconnect with jittered exponential backoff from the last durably committed cursor. Cursors bind cryptographically to the principal, its grant generation and the active event `epoch`, so any grant edit or post-restore epoch rotation invalidates older cursors with `CURSOR_EXPIRED`. See [`examples/stream-events.ts`](examples/stream-events.ts) for a complete fenced consumer implementation.

## Audit history

`GET /audits` (`audits:read`) returns append-only administrative and security evidence filtered by current group authority (actor, action, target, request ID, client IP, hardware ID, reason, before/after diffs and timestamp). Plaintext secrets and hashes are never recorded, webhook audit rows redact callback paths/queries to the destination origin, and repeated failed-validation audit rows are rate-gated (`failureThreshold`, `failureWindowSeconds`, `failureCooldownSeconds` in `/settings`).

`audit_logs` and `usage_operations` are retained indefinitely—even after target licences, groups, users or API keys are deleted—and the runtime database role lacks `UPDATE`, `DELETE` and `TRUNCATE` privileges on both tables. Published integration events are retained indefinitely while `eventRetentionDays` in `/settings` is `null`; when set (`1`–`3650`), background pruning removes only a contiguous published prefix already passed by every enabled webhook. Terminal webhook deliveries and attempt rows prune after `webhookHistoryDays` (`30` days from `terminalAt` by default, or `null` to disable), leaving pending or claimed work untouched.

## Webhooks

Create a disabled webhook via `POST /webhooks` with a unique `Idempotency-Key` and `{"url":"https://example.net/keyzori","events":["usage.consumed"],"allGroups":false,"groupIds":["<group-id>"]}`. Persist the one-time 64-hex `data.secret` and `signingKeyId`, then enable via `POST /webhooks/enable`. Creating or operating an endpoint requires `webhooks:*`, `events:read`, and live read authority over every subscribed event family and group (wildcards expand on save; master-only events cannot be delegated to API-key-owned webhooks, and multi-group transfers require both owner and endpoint coverage of every historical group).

Outbound destinations default to public HTTPS URLs (up to 2,048 characters, no credentials, fragments or redirects). On every delivery attempt, `WebhookTransport` resolves DNS, verifies every returned IP against reserved/private/link-local blocklists, pins the TCP socket directly to a vetted IP (rotating across multiple vetted answers across retry attempts), and enforces TLS SNI and hostname certificate verification. For internal receivers, the master can configure `webhookPrivateDestinations` in `/settings` (up to 32 `{origin,cidrs}` rules, 1–32 CIDRs each); plain `http:` destinations additionally require an explicit matching `webhookPrivateDestinations` origin/CIDR rule, and non-empty `webhookAllowedOrigins` restricts all endpoints to listed origins.

Webhook signing secrets are encrypted at rest with AES-256-GCM using a 256-bit key derived from `KZ_MASTER_KEY` via HKDF-SHA256—back up `KZ_MASTER_KEY` together with PostgreSQL backups.

Each delivery `POST` carries `X-Keyzori-Delivery-Id`, `X-Keyzori-Event-Id`, `X-Keyzori-Timestamp` (Unix seconds), `X-Keyzori-Signing-Key-Id` and `X-Keyzori-Signature: v1=<hex>`. Compute HMAC-SHA256 using the hex-decoded signing secret over the exact bytes of `${timestamp}.${deliveryId}.` concatenated with the raw request body (max 32 KiB), verify in constant time within a 5-minute clock window, and durably deduplicate `deliveryId` / `event.id` before running side effects or returning `2xx`. Never parse and re-serialise JSON before checking the signature; see [`examples/verify-webhook.ts`](examples/verify-webhook.ts).

Network errors, timeouts (`webhookTimeoutSeconds`, default `10`s, range `1`–`60`s) and HTTP `408`, `425`, `429` or `5xx` retry up to **8 total attempts within 24 hours of enqueueing** using exponential backoff (`30`s base doubling to `30`m cap with ±20% jitter, honoring `Retry-After` up to 1 hour). Other `4xx` responses and egress-policy denials fail terminally. Delivery is at-least-once and unordered across deliveries.

Editing `url`, `events`, `allGroups` or `groupIds` disables the endpoint and cancels queued deliveries; enabling resumes from the current publication sequence without backfilling disabled intervals. Rotate signing secrets without downtime via `POST /webhooks/rotate-secret` (install the staged secret and `signingKeyId` on the receiver while active traffic continues using the current key), then cut over via `POST /webhooks/activate-secret` with `{id,signingKeyId}` and a fresh `Idempotency-Key` (retaining old receiver verification keys until previously queued deliveries drain).

Keyzori admits up to `100` webhook endpoints and `1,000` pending/claimed deliveries per endpoint (pausing enqueueing with `lastError:"backlog_full"` when saturated). Inspect status and history via `GET /webhooks` and `GET /webhooks/deliveries`. `POST /webhooks/recover` (`webhooks:recover`) re-schedules eligible pending or expired-lease deliveries within their original 24-hour budget and destination version; `POST /webhooks/replay` (`webhooks:replay`) creates a new 24-hour delivery linked via `replayOf` for terminal deliveries using current endpoint settings. Both require `{ids,confirm:true,reason}`, `Idempotency-Key`, an enabled endpoint and current authority.

## Operations and verification

Terminate external traffic over HTTPS, keep master and API credentials strictly server-side, back up PostgreSQL roles/grants and `KZ_MASTER_KEY` together, and monitor `/health`, `/health/diagnostics` and `/metrics`. Never delete persistent database volumes as a troubleshooting shortcut.

After restoring PostgreSQL from backup, keep every server replica stopped, restore matching database roles/grants and `KZ_MASTER_KEY`, and run offline restore preparation with an explicit schema-owner `KZ_MIGRATION_DATABASE_URL`:

```sh
bun --no-env-file src/apps/server/main.ts prepare-restore --confirm-restored-database
```

`prepare-restore` verifies schema history, runtime role restrictions and contiguous publication state, rotates the activity `epoch`, disables all enabled webhooks (`restore_requires_review`), cancels pending/claimed deliveries and incomplete attempts with unknown-outcome markers, and writes a `system.restore_prepared` audit record. Start replicas afterwards, re-synchronise stream/event consumers from `/events/watermark`, verify receiver deduplication and explicitly re-enable, recover or replay webhooks as appropriate.

Pre-parse admission limits bound HTTP request bodies to `1 MiB`, URLs to `8,192` characters and aggregate header text to `16,384` characters. Default settings enforce `120` validation requests per minute per client IP (and per validator principal/IP) and `300` administrative requests per minute per principal/IP, independent of the `600`/min immediate-peer cap. On `SIGINT` or `SIGTERM`, the server stops admitting new work, closes active WebSocket streams with `1012`, aborts in-flight webhook HTTP requests (leaving interrupted sends retryable within their remaining budget), allows `25` seconds for active work to drain (`29` seconds total including pool/client teardown), and exits `0` on clean drain, `2` on forced deadline expiry or `1` on shutdown error.

Verify changes locally with `bun doctor`, `bun check --types`, `bun lint`, `bun fmt <paths>` (`bun run format:check` for read-only verification) and `bun run test:unit` or scoped `bun run test <paths>`. `bun check` runs `doctor`, typecheck, lint, format check, `db:check` and the full test suite (requiring Docker); `bun run smoke:source`, `bun run smoke:container` and `bun run smoke:compose` exercise disposable runtime and container deployments. Respect active validation holds.

The [CI workflow](../../../.github/workflows/server.yml) qualifies Linux `x64` and `arm64` (plus PostgreSQL 17 minimum-version checks). On Windows, Bun terminates `SIGTERM` child processes abruptly, so Windows source smoke checks bounded process exit while Linux source/container/Compose smokes assert `1012` WebSocket restart frames, isolated TLS webhook dispatch and clean graceful drains. `v3` branch pushes run checks only; [release policy](../../../.github/RELEASE_POLICY.md) publishes digest-attested source and container releases from `main` without moving a `latest` tag.
