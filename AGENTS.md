# Repository Guidelines

Keyzori is a self-hosted licence-key management API for internal developer integrations. It runs TypeScript directly on Bun with Elysia 2 (release candidate), Drizzle ORM (release candidate), PostgreSQL 17+ and Redis. Groups organise keys and control eligibility; they are not application feature entitlements. Do not add a Keyzori dashboard.

## Structure

`keyzori/Keyzori` is a Bun monorepo (`workspaces: ["src/apps/*"]`) containing the server under `src/apps/server/` (`@keyzori/server`) and the official Node.js ESM-first TypeScript SDK under `src/apps/sdk/` (`@keyzori/sdk`).

- `src/apps/server/main.ts`: CLI entrypoint (`serve`, `migrate-and-serve`, `migrate`, `prepare-restore`, `master-key`, `healthcheck`, `version`).
- `src/apps/server/app.ts`: HTTP and WebSocket route composition, admission, CORS, request parsing and response envelope validation.
- `src/apps/server/core/`: infrastructure (`auth/`, `config/`, `database/`, `http/`, `observability/`, `redis/`, `security/`, `ServerLifecycle.ts`, `ServerServices.ts`, `MaintenanceService.ts`).
- `src/apps/server/core/database/`: Drizzle schema (`schema/`), `RoleProvisioner.ts`, `MigrationService.ts`, `RestoreService.ts`, and immutable SQL migrations (`migrations/`).
- `src/apps/server/plugins/`: feature routes, TypeBox models and services (`activity`, `api-keys`, `audits`, `groups`, `health`, `licenses`, `metrics`, `settings`, `users`, `validate`, `webhooks`).
- `src/apps/server/types/`: shared TypeScript domain and contract types.
- `src/apps/server/examples/`: standalone licence-validation script (`check-licence.mjs`), resilient WebSocket consumer (`stream-events.ts`) and webhook signature verifier (`verify-webhook.ts`).
- `src/apps/server/scripts/`: verification, OpenAPI generation (`dist/server/openapi.json`) and smoke-test tooling.
- `src/apps/server/tests/{unit,http,integration}`: test suites and disposable container/runtime fixtures (`src/apps/server/tests/fixtures/`).
- `src/apps/sdk/`: zero-runtime-dependency Node.js ESM-first TypeScript SDK (`src/` with `.js` relative imports for `NodeNext`, `tests/` including type-level contract tests and Node.js runtime tests, `tsconfig.json`, `tsconfig.build.json`, `package.json`, `README.md`).
- `compose.yml`, `compose.build.yml`, `src/apps/server/Dockerfile`: self-contained 3-service Compose stack (`server`, `postgres`, `redis`) and non-root container build.

## Commands

Use the exact Bun runtime pinned by `.bun-version` and `.bun-revision`, and `bunx --bun` instead of `npm`/`npx`. See [CONTRIBUTING.md](CONTRIBUTING.md).

- `bun install --frozen-lockfile`: install locked workspace dependencies.
- `bun doctor`: verify the selected Bun revision and installed direct/override manifest pins across root and workspaces without modifying them.
- `bun run master-key`: generate a `KZ_MASTER_KEY` credential.
- `bun run dev` / `bun run start`: run TypeScript source (`serve` by default).
- `bun run build:sdk`: build `@keyzori/sdk` ESM output and declarations to `src/apps/sdk/dist/`.
- `bun run --filter @keyzori/sdk test:node`: run `@keyzori/sdk` runtime tests in native Node.js.
- `bun check --types`: run `tsc --noEmit` for both `@keyzori/server` and `@keyzori/sdk` without external services (available even while diagnosing a runtime mismatch).
- `bun lint`: run Bun's native linter (`--max-warnings 0`); warnings fail the project check.
- `bun fmt <paths>` / `bun run format:check`: run Bun's native formatter on scoped paths or check formatting read-only.
- `bun run test:unit`: run server unit tests and SDK tests without PostgreSQL or Redis.
- `bun run test <paths>`: run HTTP/integration tests against per-run disposable PostgreSQL and Redis containers (requires Docker).
- `bun run db:generate`: generate Drizzle SQL migrations from `src/apps/server/drizzle.config.ts`.
- `bun run db:check`: compare committed migrations against freshly generated Drizzle schema in disposable databases (requires Docker).
- `bun run db:migrate`: explicitly apply immutable migrations (`KZ_MIGRATION_DATABASE_URL`, falling back to `KZ_DATABASE_URL`).
- `bun run openapi`: generate `dist/server/openapi.json` offline without runtime services.
- `bun check`: run `doctor`, typecheck, lint, format check, migration schema verification and the full test suite (requires Docker).
- `bun run smoke:source`, `bun run smoke:container`, `bun run smoke:compose`: run disposable end-to-end runtime and packaging smoke checks (require Docker).

Follow the user's active validation limits. Do not treat Docker availability as permission to run a held check. Runtime or packaging changes require source, container and Compose smoke checks before claiming them verified. There is no compiled binary distribution target.

## Code and data

Use tabs, double quotes and extensionless TypeScript imports in `src/apps/server/` (use explicit `.js` relative imports in `src/apps/sdk/src/` for Node.js ESM `NodeNext` compatibility). Configure native lint and formatting in `bunfig.toml` alongside `.editorconfig`. Formatting does not apply lint fixes; run `bun lint --fix <paths>` separately when needed and inspect its diff. Keep generated migration assets and Release Please managed files excluded from formatting.

Keep focused services with explicit dependencies and runtime-validated TypeBox schemas on every declared operation (`src/apps/server/core/http/operations.ts`). Preserve exact PostgreSQL `numeric` arithmetic, transactional audit/event/usage writes, permanent consumption retry identities vs expiring administrative idempotency receipts, HKDF-derived secret material, right-to-left `KZ_TRUSTED_PROXIES` IP resolution and fail-closed authorization.

Environment configuration is intentionally minimal (`KZ_MASTER_KEY`, `KZ_DATABASE_URL`, `KZ_REDIS_URL`, optional `KZ_MIGRATION_DATABASE_URL`, `KZ_API_HOST`, `KZ_API_PORT`, `KZ_LOG_LEVEL`, `KZ_TRUSTED_PROXIES`). Webhook secret encryption derives from `KZ_MASTER_KEY` via HKDF-SHA256. Dynamic operational policies (`eventRetentionDays`, `streamOrigins`, `webhookAllowedOrigins`, `webhookPrivateDestinations`, CORS, rate limits and key format) belong in master-only `/settings`.

Authenticated HTTP and WebSocket endpoints require `Authorization: Bearer <credential>` and `X-Keyzori-Client-Version` within 2 releases behind the server version (`/live`, `/health`, `OPTIONS /validate`, `/health/diagnostics` and `/metrics` are exempt). Every response includes `X-Keyzori-Server-Version`; authenticated responses also include `X-Keyzori-Client-Ip` (exposed via CORS). New resources—including API keys—start disabled, and new API keys have no scopes or group grants. Enforce current action and group authority transactionally at each service operation and SQL read. Never expose `KZ_MASTER_KEY` in resources or responses. `GET /ip` requires `licenses:validate`, rejects query strings, shares the runtime admission lane and returns `{ data: { ip } }`. `POST /validate` requires `licenses:validate` and applicable group authority, never consumes counters or registers devices/IPs, and omits registered hardware IDs, registered IPs and allowed IP rules.

`serve` verifies exact migration history, restricted runtime privileges (no DDL, no migration-journal writes, append-only `audit_logs` and `usage_operations`) and publication state without migrating, resetting or repairing data. `migrate-and-serve` either uses explicit `KZ_MIGRATION_DATABASE_URL` + `KZ_DATABASE_URL` or atomically provisions `keyzori_migrator` and `keyzori_server` from a privileged bootstrap `KZ_DATABASE_URL`. Never edit applied migrations or discard persistent data to mask corruption. Tests must use disposable data only.

## Delivery

Use Conventional Commits; Husky runs commitlint. Review `git status` and `git diff` and stage only task changes. Release Please targets `main` (updating `package.json`, `compose.yml`, `src/apps/server/examples/check-licence.mjs`, `src/apps/sdk/src/version.ts` and `src/apps/sdk/package.json`), and `@keyzori/sdk` publishes to npm in lockstep via OIDC Trusted Publishing (`--provenance`); `v3` pushes run CI checks only. A commit or push is not a deployment or release.

Update affected types, OpenAPI metadata, `src/apps/server/examples/*` and documentation (`README.md`, `src/apps/server/README.md`, `src/apps/sdk/README.md`) alongside API changes. Record breaking changes in `CHANGELOG.md`; do not add compatibility layers or in-place migration shims for the V3 beta redesign. Never commit secrets or local `.env` files. Report security vulnerabilities privately per [SECURITY.md](SECURITY.md).
