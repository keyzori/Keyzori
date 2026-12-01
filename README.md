<div align="center">

<img width="2560" height="720" alt="Keyzori banner" src=".github/assets/banner.png" />

[Wiki](https://github.com/keyzori/Keyzori/wiki) · [Get started](https://github.com/keyzori/Keyzori/wiki/Deployment) · [Releases](https://github.com/keyzori/Keyzori/releases)

</div>

Keyzori is a self-hosted API for issuing licence keys, checking access and tracking usage. It runs on Bun with PostgreSQL and Redis. There's no dashboard; your app decides what a valid key unlocks.

- Issue, rotate and disable licences.
- Scope API keys by action and group.
- Track usage, inspect audit history and send signed webhooks.

> [!IMPORTANT]
> **V3 is in beta.** It needs a fresh PostgreSQL database and is not compatible with the older API. See [deployment options](https://github.com/keyzori/Keyzori/wiki/Deployment).

[Server reference](src/README.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Support](SUPPORT.md) · [Changelog](CHANGELOG.md)

Licensed under [Apache 2.0](LICENSE).
