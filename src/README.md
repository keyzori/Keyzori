# Keyzori developer guide

Keyzori manages licence keys for internal developer integrations, including authentication-token validation. Groups organise related keys and control their eligibility. They do not represent application features. There is no Keyzori dashboard. `keyzori/Keyzori` is the server repository (`src/`); the official TypeScript SDK lives at [keyzori/sdk](https://github.com/keyzori/sdk) (npm package `keyzori`).

## Run

Use the exact [Bun pin](../CONTRIBUTING.md), PostgreSQL 17+ and Redis. From the repository root, run `bun install --frozen-lockfile`, copy [`.env.example`](../.env.example) to `.env`, and generate `KZ_MASTER_KEY` with `bun run master-key`.

For Compose, set `KZ_MASTER_KEY`, `KZ_POSTGRES_PASSWORD`, `KZ_SERVER_DATABASE_PASSWORD`, and `KZ_MIGRATION_DATABASE_PASSWORD`. Use independent random 32-byte values encoded as 64 hexadecimal characters for each database password; Compose inserts them into connection URLs.

If PostgreSQL initialisation was interrupted, keep the volume and rerun role setup with the intended Compose passwords. Stop the application first, take a backup and run the following from the Compose directory. Use the same Compose project, files and image settings as the deployment. For a source build, add `-f compose.build.yml` after `-f compose.yml` in the function below to keep using the local image.

```sh
compose() { docker compose -f compose.yml "$@"; }
compose stop server migrate
compose up -d postgres
compose exec -T postgres sh -ec '
  for attempt in $(seq 1 60); do
    if pg_isready -h 127.0.0.1 -U "$POSTGRES_USER" -d postgres; then exit 0; fi
    sleep 1
  done
  exit 1
'
```

Wait for the readiness command to succeed. The Compose health check depends on the roles being repaired. If initialisation stopped before the application database was ever created, create it with `compose exec -T postgres createdb -U keyzori keyzori`. If an existing database has gone missing, restore it from backup before proceeding.

```sh
compose exec -T postgres sh /docker-entrypoint-initdb.d/01-roles.sh
compose up -d
```

Role setup updates the two Compose login roles, schema ownership and default privileges in one transaction. It preserves existing rows and relation grants.

For a released V3 image, set `KZ_IMAGE` to its registry digest or `KZ_VERSION` to its published tag:

```sh
docker compose up --pull always -d
```

For a source checkout, including an unreleased beta, build locally:

```sh
docker compose -f compose.yml -f compose.build.yml build migrate
docker compose -f compose.yml -f compose.build.yml up --no-build -d
```

The `migrate` job applies SQL using `keyzori_migrator` before the `server` starts as `keyzori_server`. The runtime role cannot change schema or migration history, or update/delete audit and accepted-usage history. PostgreSQL uses a named persistent volume. Only `127.0.0.1:6284` is published; database and Redis ports stay inside the Compose network. The source container runs as UID 65532 with a read-only root filesystem.

Before applying the ordered history index migration, schedule downtime and stop every old Keyzori server replica and background worker that uses the database. The index changes can block reads and writes until the migration commits. With Compose, stop the old `server` service before bringing up the new stack. For a source deployment, run the migration command after stopping the old processes, then start the updated server after it succeeds.

For an externally managed database, provision separate migrator/runtime roles using [the role setup](../deploy/postgres/01-roles.sh) as the privilege contract. For production source execution, supply the environments separately through your process supervisor or secret store:

```sh
# Migration job: KZ_MIGRATION_DATABASE_URL for this database.
bun --no-env-file src/main.ts migrate

# Server: KZ_DATABASE_URL (restricted role), KZ_REDIS_URL, KZ_MASTER_KEY
# and applicable runtime settings. Do not give it migrator or bootstrap secrets.
bun --no-env-file src/main.ts serve
```

The migration command needs only database configuration. `KZ_MIGRATION_DATABASE_URL` selects its credential; for `migrate` only, `KZ_DATABASE_URL` is a fallback. `prepare-restore` requires the explicit migrator URL and checks authority before writing. Serving verifies history, effective runtime privileges and the publication checkpoint. It refuses incompatible state without migrating, resetting or repairing it. `bun run dev` runs source with automatic restarts.

When one service must apply migrations at startup, use `bun --no-env-file src/main.ts migrate-and-serve` from source or pass `migrate-and-serve` to the container entrypoint. Set both database URLs to the same database with separate migrator and runtime logins, alongside the usual Redis and server settings. The command requires `KZ_MIGRATION_DATABASE_URL`, closes its migration connection before serving with `KZ_DATABASE_URL`, and exits if migrations fail. The deployment service holds both credentials, so use the offline job when the migrator credential must stay outside the service.

`keyzori_server` is the canonical runtime privilege role. An external deployment can make it a `NOLOGIN` grantee and let its separately named runtime login inherit those privileges. Give the runtime role read access to the settings table. Keep ownership of the database and the public and drizzle schemas with separate roles. Serving checks the runtime login's effective and assumable authority, including whether it can rewrite the audit, usage ledger or migration journal. Keyzori configures its connections to resolve application tables in public. Restore database ownership and grants along with the data.

## Environment

| Variable                             | Meaning and default                                                                                                                                                                                   |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `KZ_MASTER_KEY`                      | Required unrestricted credential, generated by `bun run master-key`. Never stored as an API-key resource.                                                                                             |
| `KZ_DATABASE_URL`                    | Required runtime PostgreSQL connection URL.                                                                                                                                                           |
| `KZ_MIGRATION_DATABASE_URL`          | Separate migration connection URL; required for the role-separated deployment.                                                                                                                        |
| `KZ_REDIS_URL`                       | Required `redis:` or `rediss:` URL.                                                                                                                                                                   |
| `KZ_API_HOST`, `KZ_API_PORT`         | IP listener, default `0.0.0.0:6284`; example source environment binds loopback.                                                                                                                       |
| `KZ_DATABASE_POOL_SIZE`              | Total PostgreSQL connections per server process, default 10, range 1–1000. Above 1, activity publication reserves one connection. At 1 it shares the main pool.                                       |
| `KZ_LOG_LEVEL`                       | `debug`, `info`, `warn` or `error`; default `info`.                                                                                                                                                   |
| `KZ_TRUSTED_PROXIES`                 | Comma-separated trusted IPs/CIDRs; default none.                                                                                                                                                      |
| `KZ_CLIENT_IP_HEADERS`               | Ordered trusted headers: `cf-connecting-ip`, `x-real-ip`, `x-forwarded-for`; default none.                                                                                                            |
| `KZ_WEBHOOK_ENCRYPTION_KEY`          | Separate 32-byte key in 64 hexadecimal characters. Required for webhook secret creation/decryption/delivery, optional for other APIs.                                                                 |
| `KZ_WEBHOOK_ALLOWED_ORIGINS`         | Optional comma-separated exact origins, without paths/trailing slashes. Intersects the destination policy; HTTP entries also need an explicit private-destination rule.                               |
| `KZ_WEBHOOK_PRIVATE_DESTINATIONS`    | Optional JSON array of at most 32 `{origin,cidrs}` rules, each with 1–32 CIDRs. An exception requires both the exact origin and the actual connected address to match. Empty keeps public HTTPS only. |
| `KZ_STREAM_ORIGINS`                  | Comma-separated exact HTTP/HTTPS browser origins. Empty denies Origin-bearing clients; server clients may omit Origin.                                                                                |
| `KZ_MAX_IN_FLIGHT`                   | Per-process admission cap for requests other than liveness probes, default 128, range 1–4096.                                                                                                         |
| `KZ_PEER_REQUESTS_PER_MINUTE`        | Pre-authentication peer rate cap, default 600, range 1–100000.                                                                                                                                        |
| `KZ_MAX_STREAMS`                     | Per-process WebSocket cap, default 100, range 1–10000; shared principal/IP caps also apply.                                                                                                           |
| `KZ_MAX_CLIENT_VERSION_LAG`          | Maximum allowed client version lag behind the server, default 2, range 0–100 (`0` enforces exact lockstep).                                                                                           |
| `KZ_MAINTENANCE_RESET_ROWS`          | Licences claimed per reset pass, default 100, range 1–10000. All due counters on a claimed licence are reset together.                                                                                |
| `KZ_MAINTENANCE_RESET_TIME_MS`       | Reset pass time budget, default 5000 ms, range 1–60000.                                                                                                                                               |
| `KZ_MAINTENANCE_CLEANUP_ROWS`        | Shared row budget for expired receipts and terminal webhook history (including attempts) per maintenance pass. Default 1000, range 1–10000.                                                           |
| `KZ_MAINTENANCE_CLEANUP_TIME_MS`     | Cleanup pass time budget, default 5000 ms, range 1–60000.                                                                                                                                             |
| `KZ_MAINTENANCE_OBSERVATION_TIME_MS` | Backlog observation budget, default 1000 ms, range 1–60000.                                                                                                                                           |
| `KZ_MAINTENANCE_RETRY_BASE_MS`       | Failed-record retry base, default 60000 ms, range 1–86400000.                                                                                                                                         |
| `KZ_MAINTENANCE_RETRY_MAX_MS`        | Failed-record retry cap, default 3600000 ms, range 1–86400000 and at least the base.                                                                                                                  |
| `KZ_EVENT_RETENTION_DAYS`            | Optional event retention, 1–3650 days; unset/empty retains events indefinitely. Audit and accepted-usage identity have separate indefinite retention.                                                 |
| `KZ_VERSION`                         | Published image version; the release-specific default is recorded in [compose.yml](../compose.yml).                                                                                                   |
| `KZ_IMAGE`                           | Optional full registry image reference, including a digest. Overrides `KZ_VERSION` for both migrator and server.                                                                                      |

Compose has three separate bootstrap password inputs described above. Source runs load `.env` conventionally; the container uses supplied environment only. Never commit credentials or put master/API keys in URLs. A trusted proxy must replace forwarded headers, not append untrusted client claims. Only configured headers from a trusted immediate peer influence the client IP; right-to-left forwarded-chain parsing stops at the first untrusted hop.

## Responses and API access

API requests (including validation, consumption, administration and `/events/stream`) use `Authorization: Bearer <API or master credential>` and `X-Keyzori-Client-Version: <SemVer 2.0 client version>`. Every response includes `X-Keyzori-Server-Version`. Public probes (`/live`, `/health`), `OPTIONS /validate`, `/health/diagnostics` and `/metrics` are exempt from the client-version header. Missing or malformed versions return HTTP 400 (`CLIENT_VERSION_REQUIRED`); clients ahead of the server, on a different major version, or further behind than `KZ_MAX_CLIENT_VERSION_LAG` return HTTP 426 (`CLIENT_VERSION_UNSUPPORTED`). JSON mutations use `Content-Type: application/json`. API resources use the spelling `/licenses` in routes and JSON fields.

Every JSON response has the typed contract in [Response.ts](core/http/Response.ts):

```json
{
  "ok": true,
  "data": { "id": "..." },
  "error": null,
  "meta": { "requestId": "..." }
}
```

Errors set `ok:false`, `data:null`, and `error:{code,message,retryable}`. Invalid input may add safe `details:[{path,message}]`; a repeated secret issuance may add `resourceIds`. HTTP status remains meaningful: 400 input or missing client version, 401 authentication, 403 permission, 404 absent resource, 409 conflict, 410 expired event cursor, 413 body size, 415 content type, 426 unsupported client version, 429 rate limit, and 503 dependency/admission failure. A 401 includes `WWW-Authenticate: Bearer`; rate limits include `Retry-After` when available. Do not retry permanent errors merely because an integration normally retries.

Lists always return an array in `data` with `meta.page:{limit,nextCursor,hasMore}`. Default resource pages contain 50 entries, configurable up to 100. Use the returned cursor with unchanged filters, sorting and direction; pages are not snapshots. Resource cursors are bounded to 1024 characters. Read a single resource at `/licenses/:id`, `/groups/:id`, `/users/:id`, `/api-keys/:id`, `/webhooks/:id` or `/webhooks/deliveries/:id`; those collection routes reject `?id=`. Licence lists are summaries; single-licence reads return the full authorised view. Audit history uses the configured default page limit and a 4 MiB page budget. It can return one larger record intact. Follow the cursor even when a page contains fewer rows than requested. Audit ID filters still return arrays. Exact top-level scalar metadata filters use `metadata.<name>` or `metadataNumber.<name>` on metadata-enabled resources.

`/metrics` is a master-only Prometheus response. WebSocket frames use the protocol below, rather than the HTTP envelope. `/live` reports process liveness without probing dependencies. `/health` returns 200 when ready or 503 with a successful diagnostic envelope when dependencies are unhealthy; admission failure can instead return the normal error envelope. It includes `checkedAt` and `ageMs` for its shared probe, cached for up to roughly one second.

Liveness probes can overlap and remain subject to shutdown and request size limits. Validation, validation preflight, licence consumption and unmatched requests share a runtime budget. Its ceiling is the smallest of `KZ_MAX_IN_FLIGHT`, the Redis pending-command limit (256), and 16 requests per foreground PostgreSQL connection. The server reserves one slot per 16 places in that budget, rounded up and capped at eight, while leaving at least one runtime slot. The default configuration admits 120 concurrent runtime requests. Other declared routes can use the remaining capacity up to `KZ_MAX_IN_FLIGHT`. Peer and principal rate limits still apply.

Each API process has its own admission and PostgreSQL connection budget. When sizing replicas, count the sum of their pools against PostgreSQL's connection limit. Compare successful requests per second, successful p95 latency and publication lag as traffic rises.

`GET /health/diagnostics` is master-only and supplies redacted dependency causes. Use `/metrics` for publication lag, webhook backlog and stream pressure; check the observation timestamp before interpreting a zero backlog. Both operator endpoints require normal admission. A failed scrape during dependency loss does not mean the queue is empty.

Run `bun run openapi` to generate `dist/server/openapi.json` from the mounted routes. It describes JSON request bodies, response envelopes, required and conditional scopes, and the signed outbound webhook. It is an offline artifact.

## Permissions

Only the environment master can manage `/api-keys`, `/settings`, `/metrics` and `/health/diagnostics`. The master never appears in API listings or responses. API keys have fixed name/description fields and no custom metadata. Creation returns `data.credential` once and starts disabled, with `scopes:[]`, `allGroups:false`, and no group grants. The master updates permissions later with `PATCH /api-keys`, then explicitly enables the key.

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

Permissions are explicit actions such as `licenses:read`, `licenses:validate`, `licenses:create`, `usage:consume`, `usage:adjust`, `devices:register`, `ips:register`, `events:read`, `events:subscribe`, `audits:read` and `webhooks:create`. The complete list is in [scopes.ts](core/auth/scopes.ts). Resource wildcards such as `licenses:*` expand into currently known actions when saved; future actions are not inherited automatically.

Selected-group grants exclude ungrouped keys. `allGroups:true` includes all groups and ungrouped keys but does not grant actions. There is no individual-licence scoping. Group creation and user mutations require all-group authority because they create or affect shared resources. Deleting a group additionally requires `licenses:disable`; deleting a user additionally requires `licenses:delete`. Group-scoped user reads are limited to users linked to visible keys.

Group/user writes disclose full administrative records only with the corresponding read grant; write-only responses identify the affected records. Licence issuance always discloses the new credential once, but a create grant alone does not disclose the administrative detail of the licence or its parents. Existing grants to a deleted group may be retained or removed when editing a key's grants; new grants require a live group.

Event access also needs the corresponding resource-read permission: for example, `usage:read` for usage events, and `licenses:read` for licence/validation events. Global events and audit records are excluded from selected-group principals. API-key, settings and webhook lifecycle events are master-only; reading one's own webhook does not grant another owner's activity. Combined transfer history requires access to both historical groups, or all-group authority when ungrouped data is involved. Webhook ownership and current action/group authority are checked at administration, enqueue, claim and immediately before send. Transactions recheck current grants; an already-authorised transaction or network send cannot be recalled after revocation.

`licenses:read` explicitly authorises the composite administrative licence detail, including counter state and registered hardware/IP identifiers; it does not require separate `usage:read`, `devices:read` or `ips:read` grants. Historical usage lookup and usage events use `usage:read`. Registration permissions authorise their specific writes. Each bulk edit accepts up to 256 licence and meter pairs, counting both upserts and removals. Editing counter definitions through `PATCH /licenses` additionally requires `usage:adjust` as well as `licenses:update` and the applicable group authority.

## Groups, users and key state

Both `groupId` and `userId` are optional and may be null. New licences, groups, users, API keys and webhooks start disabled.

- Disabling a group makes its keys ineligible. Re-enabling it restores only keys otherwise enabled, unexpired and eligible.
- Deleting a group retains its keys, clears their group association and disables them. A pre-existing disabled reason is retained; otherwise the reason says the associated group was deleted. Explicit authorised enabling is required afterwards.
- Disabling a user makes linked keys ineligible. Deleting a user deletes linked keys. Audit, event and accepted-usage evidence remains retained.
- To move an enabled licence away from a disabled parent, explicitly disable the licence first. Reassign it, then use the enable operation if it should become eligible again.
- `POST /licenses/disable` accepts `{"ids":["<id>"],"reason":"Access suspended"}`. Validation returns that custom reason for the disabled key. Enabling clears its disabled reason but does not extend expiry or bypass parent state.

Deletes require `confirm:true` and a reason. Bulk requests accept at most 100 explicit IDs. Parent deletion affecting more than 1000 keys returns a conflict without partial deletion. For a large group, disable it first, then call `POST /groups/detach-licenses` with `{groupId,ids,reason}` and an `Idempotency-Key` in batches of at most 100. This operation requires group-deletion and licence-disable authority, atomically disables and detaches each selected key, preserves existing custom reasons and writes audit/event evidence. Delete the group after the remaining cascade fits the bound. For a large user, disable it first and deliberately delete linked licences in authorised, audited batches before deleting the user. Do not detach enabled keys to bypass the parent policy.

## First licence

Using the master or an appropriately authorised API key:

1. `POST /licenses` with `{}` and a unique `Idempotency-Key`. Save `data.id` and `data.credential` securely.
2. `POST /licenses/enable` with `{"ids":["<id>"]}`.
3. Call `POST /validate` from your backend with `Authorization: Bearer <master or scoped API credential>` (requiring `licenses:validate` and `allGroups:true` for ungrouped licences) and `{"license":"<credential>","expectedGroupId":null}`.

To organise the key, create and enable `/groups`, then supply its `groupId` when creating the licence. Enable any linked user too. A credential is disclosed only during creation/rotation and cannot be retrieved later.

## Validation and key exposure

`POST /validate` requires backend authentication (`licenses:validate` and group authority, or `allGroups:true` for ungrouped licences) and the licence credential in its JSON body. It does not consume usage, register devices or register IPs. An eligibility decision returns HTTP 200 with `data:{valid,code,reason,evaluatedAt,license}`. Both an unknown credential and a licence outside the caller's groups produce `LICENSE_INVALID` and `license:null`. A visible key returns its full validation view even when disabled, expired or rejected for the expected group. Infrastructure failures return an error such as 503, never a successful validity decision.

`expectedGroupId` has three meanings:

| Input        | Accepted association                     |
| ------------ | ---------------------------------------- |
| Omitted      | Any group or no group; no purpose check. |
| `null`       | Ungrouped keys only.                     |
| A group UUID | Only that group.                         |

Use the expected group when a credential should serve one purpose. Optional `userId` checks the linked user; optional `hardwareId` identifies a previously registered device. Expiry is exclusive: a key is expired when database time is greater than or equal to `expiresAt`.

**Possession of the key grants access to all validation data.** The view includes IDs, enabled/disabled state and reason, expiry, associated group/user names and metadata, licence metadata, key format, creator/updater IDs and timestamps, all named counters and limits/reset schedules, and device/IP caps. Registered hardware IDs, registered IP addresses and allowed IP rules require an authorised administrative licence read. It excludes administrative notes on the licence and nested group/user records, plaintext credentials, credential hashes, master/API secrets and webhook secrets. Metadata remains bearer-visible; notes belong to authorised administrative views.

An exhausted counter does not change `valid`. Your integration decides how to use returned usage data. Keyzori cannot stop an integration from ignoring a decision, sharing a key or storing it insecurely; protect the credential at the integration boundary.

With a null device/IP cap, validation does not require that kind of registration. A zero cap admits no registrations. Storage is bounded to 1,000 registered devices and 1,000 registered IPs per licence even when eligibility is uncapped. Lowering a positive cap preserves existing registrations and prevents new ones until there is capacity. Register through `POST /licenses/hardware/register` with `licenseId` and `hardwareId`, or `POST /licenses/ips/register` with `licenseId` and `ip`. Each route requires the relevant registration permission. A hardware ID is an identifier, not proof of a physical device.

## Usage counters and retries

Define optional named counters with `meters:{upsert:[...],remove:[...]}` on licence creation/update. At most 128 counters exist per key. New counters start at zero, default to integer precision 0, have unlimited capacity when `limit` is omitted/null, and never reset when `schedule` is omitted/null. A limit of `"0"` accepts no positive consumption. Decimal mode defaults to precision 6 and supports an explicit precision from 0 to 6.

Values, limits and increments are decimal **strings**, with at most `15 - precision` integer digits and `precision` significant fractional digits. Integer counters therefore allow 15 integer digits; precision-6 counters allow nine integer and six fractional digits. Keyzori uses exact PostgreSQL numeric arithmetic and rejects excess precision instead of rounding. Changing precision must preserve already recorded usage. Upserting an existing counter preserves omitted fields and its value.

Example monthly counter:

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

`POST /licenses/consume` requires an enabled **API key** with `usage:consume`, access to the licence's group and a unique `Idempotency-Key` for that logical operation. The environment master retains unrestricted access, including consumption. Licence credentials alone cannot consume:

```json
{ "licenseId": "<id>", "usage": { "requests": "1" } }
```

Every increment must be positive. All named increments either commit together or fail together; concurrent requests cannot spend the same remaining capacity. Consumption checks current key eligibility, consumption-start instants and registrations, then atomically records counter changes, audit evidence, an integration event and an accepted-usage receipt. `data` includes the operation ID, timestamp, `replayed`, and per-counter before/after/limit values, stable `counterId`, `definitionRevision`, `resetGeneration`, `periodId` and period bounds. A rejection rolls back due-reset writes and every requested counter together.

Charges for the same licence are serialised across API processes. Validation reads eligibility and all meters from one committed snapshot. A validation that overlaps a charge can see the preceding balance. A validation started after the charge succeeds sees that increment and any later committed changes.

Reuse the same idempotency key and identical body when retrying. Consumption deduplicates permanently by `(licenseId, API-principal ID, idempotency key)` while its accepted-usage ledger is retained. Counter resets and credential rotation do not erase that identity. Changed input conflicts. Current authentication, permissions and key eligibility are still checked on replay, so an earlier acceptance does not grant future authority. Use a different identity for a genuinely new operation. `GET /usage/operations/:id` retrieves accepted historical evidence using `usage:read` and current authority over its retained group context, including after the licence is deleted. If a response was lost, `GET /usage/operations?licenseId=<id>` with the original `Idempotency-Key` looks up the caller's original accepted operation without attempting consumption again.

Other administrative operations use expiring idempotency receipts: **24 hours by default**, configurable with `idempotencyRetentionSeconds`. After expiry, a repeated key may execute again. Issuance and rotation require an idempotency key; retries never re-disclose secrets and return `SECRET_ALREADY_ISSUED` with recovery resource IDs. Replay of administrative operations also checks current authority and request fingerprint. Licence rotation changes the credential, not the licence ID or counters.

`POST /licenses/meters/adjust` requires `usage:adjust` and an explicit action: `set`, `increment`, `decrement` or `reset`. Only `reset` omits the value. A schedule requires its interval; an existing counter retains its numeric mode and precision when a partial definition edit omits them. Licence/API-key expiry and counter start instants are stored to millisecond precision; supply at most three fractional digits on writes. Query cutoffs may be more precise.

## Reset boundaries

A schedule specifies `interval` (`day`, `week`, `month` or `year`) and uses `UTC` unless a supported PostgreSQL timezone name is supplied. Define calendar fields with `time` (`HH:mm`): weekly schedules require `dayOfWeek` 1–7, Monday through Sunday; monthly schedules require `day`; yearly schedules require `month` and `day`. Alternatively provide `anchorAt`, a local date/time such as `2028-02-29T09:00:00` without an offset, interpreted in the schedule's timezone. It supplies the recurring calendar phase in both directions; do not combine it with `time`/`dayOfWeek`/`day`/`month`. Extra interval-specific fields are rejected.

Periods are half-open: `[previous boundary, next boundary)`. At the next boundary, usage belongs to the new period. A monthly day beyond the month's end clamps to its last day, then returns to the requested day in later months; yearly February 29 clamps to February 28 outside leap years. Calendar periods are not fixed-duration rolling windows.

Optional counter-level `startsAt` is an absolute timestamp with an explicit UTC offset. Consumption is rejected before that instant and allowed at it. Omitted/null means no consumption-start restriction. It does not invalidate the licence or change the calendar phase. `schedule.anchorAt` defines recurring reset boundaries, not when spending begins. For example, a monthly January-31 anchor can recur on February's last day and return to March 31 while an independent future `startsAt` blocks consumption until the chosen activation instant.

PostgreSQL resolves local-time DST gaps using the offset immediately before the forward jump, and repeated times using the offset immediately after the backward jump. This can shift a nonexistent wall time forward and selects one occurrence of a repeated time. Calendar days may therefore last 23 or 25 hours. See [PostgreSQL's timestamp rules](https://www.postgresql.org/docs/current/datetime-invalid-input.html).

Validation projects overdue counters as zero without writing resets. Consumption/administrative updates and bounded maintenance materialise resets under locks. After downtime, missed periods collapse to the current period rather than generating one write per missed interval. `nextResetAt`, `lastScheduledResetAt` and `lastResetAt` distinguish planned boundaries from the time a reset was persisted.

## Activity and WebSocket integrations

`GET /events` requires `events:read`; it returns authorised, published integration events in increasing durable `sequence` order. Sequences are strings. Use `meta.page.nextCursor` with `cursor` and a `limit` of 1–100. No cursor starts at the beginning of available history. An empty page still advances the cursor over events the principal cannot see.

Events use versioned, event-specific schemas with a stable event ID, epoch, resource identity/revision and required data for that event type. Treat each event as an invalidation of its subject: re-read authorised state and serialize updates per subject. For initial synchronization or cursor expiry, obtain `GET /events/watermark` or the stream's ready watermark, stage the authorised resource pages, then replay from that watermark. Promote the staged state only after validating its cursor under current authority. Discard a staged snapshot on `CURSOR_EXPIRED`. On epoch change replace the previous snapshot **and its resource-revision high-waters**; keep separate event-ID deduplication for irreversible side effects.

The feed covers the event families a principal can read. For example, `licenses:read` returns composite detail but does not subscribe the caller to counter or registration events. Linked user changes are global events and are not delivered to selected-group readers. Periodically refetch these projections, and use live validation or consumption for access and accounting decisions. A successful empty replay is not proof that every field of a composite resource is unchanged.

Connect to `/events/stream` with `Authorization: Bearer <credential>` and `events:subscribe`. Server-side WebSocket clients can send this header; the standard browser WebSocket constructor cannot. Use your own authenticated backend relay for browser integrations. Keys/tickets in URLs are unsupported and any stream query string is rejected. Origin-bearing connections must match `KZ_STREAM_ORIGINS`; absent Origin is permitted for backend clients.

Wait for a version-1 `ready` frame. Its `watermark.cursor` is scoped to the authenticated subscriber; obtaining it does not grant `GET /events` access. Send exactly one `{"type":"subscribe","cursor":"<last processed cursor>"}` within the subscription window; omit `cursor` to start at the beginning of **retained** history. To capture a large snapshot, save the ready watermark, disconnect, collect state, then reconnect and subscribe from that cursor. Batches have `{type:"events",data:[...],cursor,hasMore}`. A batch may be empty. Errors may send `{type:"error",code}` before closure.

Persist a cursor only after durably processing the entire batch. Reconnect with bounded exponential backoff and jitter, reauthenticate, and subscribe using that processed cursor. Delivery is at least once when replayed; deduplicate by event ID. There is no per-event acknowledgement or exactly-once processing guarantee. Publication sequence determines stream order, not wall-clock creation time. Webhook delivery order is independent.

Limits are 5 active streams per principal and 20 per resolved client IP across the shared Redis service, plus `KZ_MAX_STREAMS` per process (default 100). Sessions expire after 15 minutes. Client frames are limited to 1 KiB; outgoing batch/backpressure bounds are 256 KiB. Slow consumers close with 1013; restart uses 1012; policy/session failures use 1008. Reconnect from the last processed cursor after closures. Redis leases fail closed when admission/renewal is unavailable.

Cursors bind to the principal, its grant generation, and the event-history epoch. An effective grant change invalidates older cursors even if the same grants are later restored. Explicit cursors below the retention floor or from another epoch expire (HTTP 410 or stream error); restart the snapshot procedure. Every batch rechecks current authority. A restore changes the epoch before clients resume; published sequences and webhook enqueue positions are not rebased.

See the [backend stream example](examples/stream-events.ts).

## Audit history

`GET /audits` requires `audits:read` and applies current group restrictions. Records contain actor, action, target, request ID, reason, timestamp and meaningful changed fields. Audit history is separate from integration events and JSON operational logs. Failed-validation evidence is rate-gated rather than a promise to retain every rejected request. Secret values and hashes are excluded from audit changes.

Audit records and accepted-usage operations are retained indefinitely, including after associated entities are deleted; their stable identity and historical authority context survive deletion. The runtime role cannot update or delete that evidence. Webhook lifecycle audit views show the destination origin rather than its callback path or query. The operational endpoint configuration still contains the full URL. Event retention is indefinite unless `KZ_EVENT_RETENTION_DAYS` is configured; a separate bounded worker prunes only a contiguous published prefix already passed by every enabled webhook. Webhook history defaults to 30 days **from the terminal transition** through `webhookHistoryDays`; null disables that pruning. Pending deliveries are not pruned. Administrative receipts expire independently and never replace accepted-operation deduplication.

## Webhooks

Create a disabled endpoint with `POST /webhooks`, a unique `Idempotency-Key`, and `{"url":"https://example.net/keyzori","events":["usage.consumed"],"allGroups":false,"groupIds":["<group-id>"]}`. Save its one-time `data.secret` and `signingKeyId`, then explicitly enable it. The owner needs webhook actions and read authority for every selected event/group. A wildcard event subscription expands at creation/update. Master-only events cannot be delegated through a webhook.

The receiver's group selection is an upper bound even when the owner is root. Combined transfer history reaches an endpoint only when both the owner and the endpoint selection cover all historical groups. Combined history involving an ungrouped side requires all-group authority and an all-group endpoint.

Destinations default to public HTTPS without embedded credentials or fragments. Public IP literals are permitted when vetted. DNS results are rechecked and the connection is pinned to a vetted address with TLS hostname verification; loopback, private, link-local and other non-public ranges are denied by default. Redirects are not followed.

For approved internal receivers, an operator can set `KZ_WEBHOOK_PRIVATE_DESTINATIONS` to JSON such as `[{"origin":"https://hooks.internal:8443","cidrs":["10.20.0.0/24"]}]`. Both the exact origin (including port) and every resolved address must match the configured rule on each attempt. API keys cannot create or widen these exceptions. `KZ_WEBHOOK_ALLOWED_ORIGINS`, when set, further restricts all destinations. HTTP requires its own explicit origin/CIDR rule; signatures authenticate the payload but HTTP does not encrypt it. Keep independent network egress controls appropriate to your deployment.

Signing secrets are encrypted with AES-256-GCM under `KZ_WEBHOOK_ENCRYPTION_KEY`, separate from the master key. Missing or unusable encryption configuration fails webhook secret operations/delivery explicitly; other service APIs can continue. Back up the encryption key with PostgreSQL. Replacing it does not re-encrypt existing secrets.

Delivery headers are `X-Keyzori-Delivery-Id`, `X-Keyzori-Event-Id`, `X-Keyzori-Timestamp` (Unix seconds), `X-Keyzori-Signing-Key-Id` and `X-Keyzori-Signature: v1=<hex>`. Verify HMAC-SHA256 over the exact UTF-8 bytes of `timestamp + "." + deliveryId + "." + rawBody`, using the issued hexadecimal secret decoded into bytes. Compare digests in constant time, enforce a receiver clock tolerance (for example five minutes), and atomically deduplicate delivery/event IDs before side effects. Never reserialize JSON before signature verification. See [verification example](examples/verify-webhook.ts).

Receivers should return 2xx after durable acceptance. Transport failures, 408, 425, 429 and 5xx are retried up to **8 total attempts within 24 hours of enqueueing**. Other unsuccessful statuses and destination denials are terminal. The first retry waits 24–36 seconds; the 30-second base doubles to a 30-minute cap with ±20% jitter. Valid `Retry-After` hints can increase the delay, bounded to one hour. The attempt timeout is `webhookTimeoutSeconds`, default 10 seconds, range 1–60, bounded by the delivery lease.

Delivery is at least once: a timeout or crash can occur after the receiver processed the body. Delivery IDs stay stable across retries; timestamps/signatures can change. Event IDs permit deduplication across subscriptions. Do not assume exactly-once delivery or globally ordered webhook arrivals.

Ownership and permissions are rechecked before delivery; revocation cancels/disables work when observed but cannot recall an in-flight send. Callers without the webhook read grant receive only endpoint IDs when updating, enabling or disabling webhooks. Changing URL/event/group filters disables the endpoint and cancels queued work; review and explicitly enable again. Enabling starts from the current publication position rather than replaying disabled-time history.

For signing-key cutover, call `POST /webhooks/rotate-secret` and install the returned secret and signing-key ID at the receiver. Activate it with `POST /webhooks/activate-secret`, supplying `{id,signingKeyId}` and a distinct `Idempotency-Key`. The active key stays in use while a replacement is staged. If the staging response is lost, stage a new secret instead of activating a key the receiver does not have. Activation checks the expected ID. Deliveries already queued retain their signing snapshots; keep previous receiver verification keys until those deliveries expire. Both operations require `webhooks:rotate-secret` and current endpoint authority.

The service admits at most 100 endpoints and 1000 pending/claimed deliveries per endpoint. A full backlog pauses enqueue progress and exposes `lastError:backlog_full`; durable integration events remain available. Read authorised status and bounded delivery history through `/webhooks` and `/webhooks/deliveries`.

`POST /webhooks/recover` requires `webhooks:recover`; it makes pending or expired-lease work eligible again while preserving its delivery ID, signing-key snapshot, attempt budget and original expiry. It refuses active leases, changed destination versions and exhausted/expired work. `POST /webhooks/replay` requires `webhooks:replay`; it creates a new delivery for terminal work, with `replayOf` linking the original delivery, the same event ID, the endpoint's current destination/signing key and a fresh 24-hour budget. Both require `{ids,confirm:true,reason}`, a unique `Idempotency-Key`, an enabled endpoint and current ownership/event/group authority. Replay can repeat a side effect even if the original delivery succeeded; receiver event-ID deduplication remains necessary.

## Operations and verification

Terminate remote traffic with HTTPS. Keep master/API credentials on trusted backends. Use separate database roles, back up persistent data and webhook encryption material, and monitor database growth, failed deliveries, expired cursors and dependency health. Do not remove persistent volumes as a recovery shortcut.

After restoring PostgreSQL from backup, keep all server replicas stopped and restore the matching webhook encryption material and database role grants. In a separate operator environment, set `KZ_MIGRATION_DATABASE_URL` explicitly to the restored database and prepare it before starting a replica:

```sh
bun --no-env-file src/main.ts prepare-restore --confirm-restored-database
```

The offline command verifies exact schema history, atomically changes the event epoch, disables webhook endpoints, cancels unfinished delivery/attempt state with unknown-outcome evidence, and records an audit entry. It does not run during ordinary startup. After starting the service, re-synchronize clients through `/events/watermark`, review current endpoint authority and receiver deduplication, and deliberately enable/recover/replay the appropriate webhook work. Enabling an endpoint does not automatically replay the interval while it was disabled. Restoring an old backup cannot undo side effects already processed by receivers.

Admission caps apply before expensive authenticated work. HTTP bodies are limited to 1 MiB, URLs to 8192 characters, and aggregate header text to 16384 characters. Validation defaults to 120 requests per resolved client IP per minute; administration defaults to 300 per principal/client-IP pair per minute, configurable in settings. The pre-authentication peer cap remains independent and is shared by clients behind the same immediate proxy. Bound batch sizes and timeouts protect service capacity; they do not establish a throughput promise.

Shutdown stops admission and new work, closes streams with a reconnect signal, cancels in-flight webhook transport and allows up to 25 seconds for active work to drain, with 29 seconds total including final cleanup. On a handled shutdown signal the process exits `0` for a clean drain, `2` for forced termination at the deadline, and `1` for failure. A cancelled send has an unknown receiver outcome; it remains retryable within its existing delivery budget. Endpoint-local failures back off separately from shared dependency failures.

Use `bun doctor`, `bun check --types`, native `bun lint`, native `bun fmt <paths>` and focused `bun run test <paths>`. `bun run format:check` checks formatting without writing; lint fixes are a separate `bun lint --fix <paths>` operation. Configure both native tools in `bunfig.toml`, with indentation supplied by `.editorconfig`. `bun check` includes lint and formatting checks and needs Docker; `bun run db:check` compares fresh generated SQL with committed migrations in isolated databases. Runtime checks are `bun run smoke:source`, `bun run smoke:container` and `bun run smoke:compose`. Follow active approval/validation limits. These commands describe coverage to run, not an assertion that the current checkout passed.

The [CI workflow](../.github/workflows/server.yml) targets Linux AMD64/ARM64. The pinned Windows Bun runtime forcibly terminates a child sent `SIGTERM`, so Windows source smoke verifies bounded termination rather than graceful signal handling. Linux source/container smoke requires WebSocket restart notification and a clean drain. Other operating-system runtime behavior is not established by type checks. `v3` pushes run checks only. [Release policy](../.github/RELEASE_POLICY.md) uses versioned source/container releases without automatic latest promotion.
