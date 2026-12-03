<div align="center">

<img width="2560" height="720" alt="Keyzori banner" src=".github/assets/banner.png" />

[Wiki](https://github.com/keyzori/Keyzori/wiki) · [Get started](https://github.com/keyzori/Keyzori/wiki/Deployment) · [Releases](https://github.com/keyzori/Keyzori/releases)

</div>

Keyzori is a self-hosted API for issuing licence keys, checking access and tracking usage. It runs on Bun with PostgreSQL and Redis. There's no dashboard; your app decides what a valid key unlocks.

- Issue, rotate and disable licences.
- Scope API keys by action and group.
- Track usage, inspect audit history and send signed webhooks.

To check a licence from a new project, copy [check-licence.mjs](src/apps/server/examples/check-licence.mjs) into an empty folder. Set `KEYZORI_LICENCE` to an enabled, ungrouped test licence and run `bun check-licence.mjs`. The example connects to localhost by default. Set `KEYZORI_URL` to your server's HTTPS base URL for a remote deployment. Exit codes are 0 for access granted, 1 for access denied and 2 when the service cannot supply a decision.

> [!IMPORTANT]
> **V3 is in beta.** It needs a fresh PostgreSQL database and is not compatible with the older API. See [deployment options](https://github.com/keyzori/Keyzori/wiki/Deployment).

[Server reference](src/apps/server/README.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Support](SUPPORT.md) · [Changelog](CHANGELOG.md)

Licensed under [Apache 2.0](LICENSE).
