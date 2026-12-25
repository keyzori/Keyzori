# `@keyzori/sdk`

Official runtime client for [Keyzori](../../../README.md), distributed as a zero-dependency, ESM-first Node.js package.

It intentionally exposes only runtime operations (`POST /validate`, `POST /licenses/consume`, and `GET /ip`). Administrative APIs and `KZ_MASTER_KEY` are never used by the SDK.

## Install

```sh
npm install @keyzori/sdk
```

## Quick start

```ts
import { KeyzoriClient, KeyzoriError, KeyzoriHwidError } from "@keyzori/sdk";

const client = new KeyzoriClient({
  serverUrl: "https://keyzori.example.com",
  licenseKey: process.env.LICENSE_KEY!,
  apiKey: process.env.KEYZORI_API_KEY!, // scoped kz_key_<id>_<secret>
  // Optional inside Docker/OCI containers (mount a persistent volume):
  // hwidSeedPath: "/data/keyzori-hwid.seed",
});

const result = await client.validate();
if (!result.valid) {
  console.error(result.code, result.reason);
  process.exit(1);
}

const consumed = await client.consume({
  idempotencyKey: "job-2026-12-25-001",
  usage: { credits: "1" },
});
console.log(consumed.entries);
```

## API

### `new KeyzoriClient(options)`

| Option            | Required | Description                                                                                                                                           |
| ----------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `serverUrl`       | Yes      | Base `http:` or `https:` URL of your Keyzori server (no credentials, query, or hash). Trailing slashes are stripped while preserving any path prefix. |
| `licenseKey`      | Yes      | License credential to validate and consume against (1–4096 chars).                                                                                    |
| `apiKey`          | Yes      | Scoped API key (`kz_key_<uuidv7>_<64-hex>`). `KZ_MASTER_KEY` is rejected with a `TypeError`.                                                          |
| `hwid`            | No       | Explicit hardware ID override (1–512 chars, no NUL bytes), sent verbatim.                                                                             |
| `hwidSeedPath`    | No       | Persistent seed file path (created with mode `0600` using exclusive write if missing). Required for stable IDs in generic Docker/OCI containers.      |
| `expectedGroupId` | No       | Default expected group UUID (or `null` to require an ungrouped license).                                                                              |
| `timeoutMs`       | No       | Per-request timeout in milliseconds (default `10000`).                                                                                                |
| `fetch`           | No       | Custom `fetch` implementation (default `globalThis.fetch`).                                                                                           |

Secrets are stored in private fields and redacted from `util.inspect()` and `JSON.stringify()`.

### `client.validate(options?)`

Calls `POST /validate` with `X-Keyzori-Client-Version`, capturing `X-Keyzori-Client-Ip` and caching `license.id` whenever `license !== null` (even when `valid === false`). Automatically sends `hardwareId` from `client.info.hwid` unless `includeHwid: false` or `hardwareId: null` is passed.

### `client.consume(options)`

Calls `POST /licenses/consume` with a required printable ASCII `Idempotency-Key` (`options.idempotencyKey`) and a non-empty plain `usage` object mapping meter names to exact decimal strings. If `options.licenseId` is omitted and no license ID has been cached yet, `consume()` calls `validate()` first.

### `client.info.hwid` and `client.info.ip`

Both are lazy, single-flight cached `Promise<string>` getters. Rejected promises are cleared automatically so subsequent accesses retry.

- `client.info.ip` reuses the latest valid `X-Keyzori-Client-Ip` header observed from the server; otherwise it issues a single-flight `GET /ip` request.
- `client.info.hwid` hashes values with domain-separated SHA-256 (`keyzori:hwid:v1:<source>:<value>`) in this priority order:
  1. Explicit `options.hwid` (returned verbatim).
  2. Persistent seed file at `options.hwidSeedPath`.
  3. Pterodactyl (`P_SERVER_UUID`, with best-effort persistence to `/home/container/.keyzori-hwid`).
  4. Generic Docker/OCI/Kubernetes container detection on Linux throws `KeyzoriHwidError("CONTAINER_SEED_REQUIRED", ...)` because `/etc/machine-id` is ephemeral or shared across image layers.
  5. OS machine ID (`/etc/machine-id` or `/var/lib/dbus/machine-id` on Linux, `MachineGuid` via `reg.exe` on Windows, `IOPlatformUUID` via `/usr/sbin/ioreg` on macOS).

The SDK never reads MAC addresses, CPU/RAM counts, or root-only DMI tables.

## Error handling

- `KeyzoriError`: thrown for non-2xx HTTP responses, `ok: false` envelopes, invalid envelopes, timeouts (`TIMEOUT_ERROR`), aborts/network/redirect errors (`NETWORK_ERROR`), and malformed responses (`PROTOCOL_ERROR`). Exposes `code`, `status`, `retryable`, `requestId`, `retryAfterSeconds`, `details`, and `resourceIds`.
- `KeyzoriHwidError`: thrown when hardware ID resolution fails with `INVALID_HWID`, `SEED_IO_ERROR`, `CONTAINER_SEED_REQUIRED`, or `MACHINE_ID_UNAVAILABLE`.

```ts
try {
  await client.validate();
} catch (error) {
  if (error instanceof KeyzoriError) {
    console.error(error.code, error.status, error.retryable, error.requestId);
  } else if (error instanceof KeyzoriHwidError) {
    console.error(error.code, error.message);
  }
}
```
