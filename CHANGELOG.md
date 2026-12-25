# Changelog

## Unreleased

### Breaking changes

* Authenticated HTTP and WebSocket endpoints (except `/live`, `/health`, `/health/diagnostics`, `/metrics`, and `OPTIONS /validate`) now require an `X-Keyzori-Client-Version` SemVer 2.0 header within 2 releases behind the running server version. Missing or malformed headers return HTTP 400 (`CLIENT_VERSION_REQUIRED`); outdated, ahead, or incompatible major versions return HTTP 426 (`CLIENT_VERSION_UNSUPPORTED`) before database authentication runs. Responses include `X-Keyzori-Server-Version`.
* Environment configuration has been reduced to 8 variables (`KZ_MASTER_KEY`, `KZ_DATABASE_URL`, `KZ_REDIS_URL`, optional `KZ_MIGRATION_DATABASE_URL`, `KZ_API_HOST`, `KZ_API_PORT`, `KZ_LOG_LEVEL`, and `KZ_TRUSTED_PROXIES`). Removed `KZ_WEBHOOK_ENCRYPTION_KEY` (webhook secret encryption is now derived from `KZ_MASTER_KEY` via HKDF-SHA256), `KZ_CLIENT_IP_HEADERS` (`KZ_TRUSTED_PROXIES` automatically resolves `X-Forwarded-For`), `KZ_DATABASE_POOL_SIZE`, `KZ_MAX_IN_FLIGHT`, `KZ_PEER_REQUESTS_PER_MINUTE`, `KZ_MAX_STREAMS`, `KZ_MAX_CLIENT_VERSION_LAG`, and all `KZ_MAINTENANCE_*` variables. Moved `eventRetentionDays`, `streamOrigins`, `webhookAllowedOrigins`, and `webhookPrivateDestinations` to master-only `/settings`.
* One-click Docker Compose (`compose.yml`) is now a self-contained 3-service stack (`server`, `postgres`, `redis`) with no local bind mounts, requiring only `KZ_MASTER_KEY` and `KZ_DATABASE_PASSWORD`. Removed `deploy/postgres/01-roles.sh`, the separate `migrate` Compose service, `KZ_VERSION`, `KZ_POSTGRES_PASSWORD`, `KZ_SERVER_DATABASE_PASSWORD`, and `KZ_MIGRATION_DATABASE_PASSWORD`. `migrate-and-serve` now automatically provisions least-privilege `keyzori_migrator` and `keyzori_server` roles when `KZ_MIGRATION_DATABASE_URL` is omitted.

## [3.0.0-beta.6](https://github.com/keyzori/Keyzori/compare/v3.0.0-beta.5...v3.0.0-beta.6) (2026-12-06)


### Features

* **server:** run migrations before serving on startup ([#154](https://github.com/keyzori/Keyzori/issues/154)) ([cafb14a](https://github.com/keyzori/Keyzori/commit/cafb14aa9a37e78bb095f60a187a5eb5833e18b4))

## [3.0.0-beta.5](https://github.com/keyzori/Keyzori/compare/v3.0.0-beta.4...v3.0.0-beta.5) (2026-12-04)


### Features

* **http:** enforce client version parity with X-Keyzori-Client-Version ([#152](https://github.com/keyzori/Keyzori/issues/152)) ([812cd66](https://github.com/keyzori/Keyzori/commit/812cd666cb0e2bdd1a3259f456969964b0ea608d))

## [3.0.0-beta.4](https://github.com/keyzori/Keyzori/compare/v3.0.0-beta.3...v3.0.0-beta.4) (2026-12-04)


### ⚠ BREAKING CHANGES

* **validate:** require bearer auth and restore flat src/ server layout ([#151](https://github.com/keyzori/Keyzori/issues/151))

### Features

* **validate:** require bearer auth and restore flat src/ server layout ([#151](https://github.com/keyzori/Keyzori/issues/151)) ([1b1c8f7](https://github.com/keyzori/Keyzori/commit/1b1c8f745fdd73da7f3f01a14a947087e71cc716))


### Bug Fixes

* **ci:** grant Docker release jobs access to drafts ([103cd8d](https://github.com/keyzori/Keyzori/commit/103cd8d4bdcf3dcdd589d627ac8cced719826814))
* **ci:** separate standard provenance from image source attestation ([a524051](https://github.com/keyzori/Keyzori/commit/a524051cc7033d1c71a9d7aff96aca2afb9c397c))

## [3.0.0-beta.3](https://github.com/keyzori/Keyzori/compare/v3.0.0-beta.2...v3.0.0-beta.3) (2026-12-02)


### Breaking changes

* Licence validation omits registered hardware IDs, registered IPs and allowed IP rules. Authorised licence detail reads still include these fields.
* Webhook updates and enable or disable commands return ID-only acknowledgements for callers without `webhooks:read`, including on replay.
* Bulk licence updates accept up to 256 requested licence-meter pairs, counting both upserts and removals across the selected licences.
* Runtime database credentials need settings read access and must not own the database or application schemas. Stop all old server replicas and background workers before applying the new index migration, then start the updated server.

### Features

* harden security and high-traffic handling ([#148](https://github.com/keyzori/Keyzori/issues/148)) ([e05acef](https://github.com/keyzori/Keyzori/commit/e05aceff338b8e265af194aec1ed44b5c6fa0819))

## [3.0.0-beta.2](https://github.com/keyzori/Keyzori/compare/v3.0.0-beta.1...v3.0.0-beta.2) (2026-11-18)


### ⚠ BREAKING CHANGES

* v2 replaces the v1 HTTP API, settings, credential formats and database schema. V1 databases require a separate fresh v2 deployment; no in-place upgrade is supported. The console, installable plugins and Stripe integration are not included. Stable deployment support is Linux x64 and ARM64; Windows remains experimental and macOS runtime behaviour is untested. Elysia 2 beta remains a pinned dependency.

### Features

* integrate v2 licensing server into main ([e00df80](https://github.com/keyzori/Keyzori/commit/e00df8031882274ca08c00088afd34eae2af0701))


### Bug Fixes

* handle auth edge cases and refresh bun workflows ([#143](https://github.com/keyzori/Keyzori/issues/143)) ([6bf99c1](https://github.com/keyzori/Keyzori/commit/6bf99c17ded544b42b236d4255de57ea29acc081))
* harden v3 licensing, recovery and delivery ([#147](https://github.com/keyzori/Keyzori/issues/147)) ([cd86e22](https://github.com/keyzori/Keyzori/commit/cd86e220ce58ebaa6195441457fcc286e0b312ae))
* **release:** locate staged drafts through the release list ([c0f60fd](https://github.com/keyzori/Keyzori/commit/c0f60fd43495ca649e641d5873493e058aec9666))
* **release:** stage immutable release assets before publication ([d705316](https://github.com/keyzori/Keyzori/commit/d705316975e642af213a8d210e43bab643cc2b26))
* restore listener host isolation ([#135](https://github.com/keyzori/Keyzori/issues/135)) ([ba3ba16](https://github.com/keyzori/Keyzori/commit/ba3ba16fc0ce9b586b73103bd83502213fcb8be0))

## 3.0.0-beta.1 (unreleased)

### Breaking changes

- Redesign the beta API and database schema around optional groups and users. Groups are neutral key containers; deleting a group retains and disables its keys, while deleting a user deletes their keys.
- Make licence-key-only validation return key/group/user/metadata/usage data and raw registered identities while excluding administrative notes recursively. Add expected-group checks and custom disabled reasons. Validation no longer consumes usage or registers devices/IPs.
- Separate exact atomic consumption and registration into authorised endpoints. Consumption requires an API key, retains permanent retry identities and provides separately authorised historical lookup; administrative idempotency receipts have an independent default 24-hour window. Named counters distinguish consumption `startsAt` from calendar `anchorAt`, with stable definition/period/reset identities.
- Introduce a consistent typed response/error/pagination contract and explicit resource detail paths; collection responses always contain arrays. New API keys start disabled with no grants; the environment master alone manages API-key permissions and operational settings. Group restrictions apply across administration, historical receipts, streams and webhooks.
- Add typed, versioned WebSocket event replay, snapshot watermarks and authorised audit access. Separate audit evidence, integration events and operational logs. Retain audit/accepted-usage identity independently of entity deletion; event retention and restore epochs have an explicit resynchronization protocol.
- Replace webhook delivery with encrypted signing secrets, HMAC signatures, bounded retries, owner-authority checks, public-HTTPS egress validation and delivery history.
- Run TypeScript source with the pinned Bun runtime. Use separate explicit migration and runtime roles; serving verifies exact schema history without modifying it. Remove compiled-application build/release machinery.
- Bound request admission, cascade work, event streams, webhook backlogs, background retries and fixture subprocesses. Keep exact arithmetic, transactional writes, secure credentials, trusted-proxy handling and fail-closed dependencies.
- Require an explicit counter adjustment action and schedule interval. Timestamp writes use millisecond precision. Disable an enabled licence before moving it off a disabled parent. Write-only group, user and licence operations return identifiers instead of existing administrative detail; newly issued credentials are still returned once.
- Bind combined history to receiver group selections as well as owner grants. Stage webhook signing-key rotation, install the new key at the receiver and explicitly activate its ID. Measure webhook history retention from the terminal transition.
- Bind event cursors to grant generations, include a snapshot watermark in the stream ready frame, and start cursorless replay at the retained floor. Reject incompatible administrative receipts without repeating an unexpired operation.
- Require explicit migrator credentials for restore preparation and restricted privileges for serving. Apply the forward migration before restarting replicas; serving no longer reconstructs a missing event checkpoint.

V3 is beta. Incompatible databases are refused without resetting or deleting their data. The developer and implementation guides describe the resulting contract; no compatibility layer or in-place data conversion is supplied.

## Historical releases

The entries below describe past releases, not current deployment instructions or verification results.

### [2.0.3](https://github.com/keyzori/Keyzori/compare/v2.0.2...v2.0.3) (2026-10-22)

- Handle authentication edge cases and refresh Bun workflows ([#143](https://github.com/keyzori/Keyzori/issues/143), [6bf99c1](https://github.com/keyzori/Keyzori/commit/6bf99c17ded544b42b236d4255de57ea29acc081)).

### [2.0.2](https://github.com/keyzori/Keyzori/compare/v2.0.1...v2.0.2) (2026-10-04)

- Locate staged drafts through the release list ([c0f60fd](https://github.com/keyzori/Keyzori/commit/c0f60fd43495ca649e641d5873493e058aec9666)).

### [2.0.1](https://github.com/keyzori/Keyzori/compare/v2.0.0...v2.0.1) (2026-10-04)

- Stage immutable release assets before publication ([d705316](https://github.com/keyzori/Keyzori/commit/d705316975e642af213a8d210e43bab643cc2b26)).

### 2.0.0 (2026-10-04)

- Replace the previous API, settings, credentials and database schema with the v2 service ([e00df80](https://github.com/keyzori/Keyzori/commit/e00df8031882274ca08c00088afd34eae2af0701)).
- Restore listener host isolation ([#135](https://github.com/keyzori/Keyzori/issues/135), [ba3ba16](https://github.com/keyzori/Keyzori/commit/ba3ba16fc0ce9b586b73103bd83502213fcb8be0)).
- Refuse incompatible or unversioned databases before changing stored data, and verify published multi-platform image identity ([#138](https://github.com/keyzori/Keyzori/pull/138)).
