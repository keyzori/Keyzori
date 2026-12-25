<div align="center">

<img width="2560" height="720" alt="Keyzori banner" src=".github/assets/banner.png" />

[Wiki](https://github.com/keyzori/Keyzori/wiki) · [Get started](https://github.com/keyzori/Keyzori/wiki/Deployment) · [Releases](https://github.com/keyzori/Keyzori/releases)

</div>

Keyzori is a self-hosted API for issuing licence keys, validating access and metering usage. It runs on Bun with PostgreSQL 17+ and Redis. There is no dashboard; groups organise keys and eligibility while your application decides what a valid key unlocks. This monorepo (`keyzori/Keyzori`) contains the server under `src/apps/server/` (`@keyzori/server`) and the official TypeScript SDK under [`src/apps/sdk/`](src/apps/sdk/README.md) (npm package `@keyzori/sdk`).

- Issue, rotate, disable and organise licences across optional groups and users.
- Scope API keys by explicit action and group authority, enforced with client-version parity.
- Meter exact usage counters, stream live invalidations, inspect append-only audit history and deliver signed webhooks.

Deploy a self-contained stack with [`compose.yml`](compose.yml) by setting `KZ_MASTER_KEY` and `KZ_DATABASE_PASSWORD`, then running `docker compose up --pull always -d`.

To check a licence from a standalone project, copy [`check-licence.mjs`](src/apps/server/examples/check-licence.mjs) into an empty folder. Set `KEYZORI_API_KEY` to an enabled API key granted `licenses:validate` and `allGroups:true`, set `KEYZORI_LICENCE` to an enabled ungrouped test licence, and run `bun check-licence.mjs`. It connects to `http://127.0.0.1:6284` by default; set `KEYZORI_URL` to your server's HTTPS origin for a remote deployment (and optional `KEYZORI_GROUP_ID` when checking a grouped licence). Exit codes are `0` for access granted, `1` for access denied and `2` when the service cannot supply a decision.

> [!IMPORTANT]
> **V3 is in beta.** It requires a fresh PostgreSQL 17+ database and is not compatible with older APIs or database schemas. See [deployment options](https://github.com/keyzori/Keyzori/wiki/Deployment).

[Server reference](src/apps/server/README.md) · [TypeScript SDK](src/apps/sdk/README.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Support](SUPPORT.md) · [Changelog](CHANGELOG.md)

Licensed under [Apache 2.0](LICENSE).
