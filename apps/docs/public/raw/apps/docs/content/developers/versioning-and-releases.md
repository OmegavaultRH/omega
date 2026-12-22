---
title: Versioning and releases
section: developers
order: 11
summary: How OMEGA versions apps, packages, contracts and the API, and how releases are verified.
status: Live
---

# Versioning and releases

:::unless sdkOnNpm
> Status: Live. The web app and docs are released; the browser extension is coming soon to the Chrome Web Store and
> Firefox Add-ons; the SDK packages are ready to publish on npm as `@omegavaultrh/*` at version `0.1.0` but are not
> published yet.
:::
:::when sdkOnNpm
> Status: Live. The web app and docs are released; the browser extension is coming soon to the Chrome Web Store and
> Firefox Add-ons; the SDK packages are published on npm as `@omegavaultrh/*`.
:::

## Version schemes

| Artifact | Scheme |
| --- | --- |
| SDK and agent packages (`@omegavaultrh/*` on npm) | Semantic versioning, all released together with one version. `0.x` means unstable APIs |
| Internal packages (`@omega/*` in the repository) | Not published; versioned with the repository |
| Web app, extension, mobile | Semantic versioning, shown in Settings → About |
| Public API | Path major version (`/v1`). See [API](api.md) |
| Contracts | Each deployment recorded with chain id, address, source commit, compiler version and verification link. Contracts are not upgraded in place; a new version is a new deployment |
| Signed payloads | Carry an explicit version field, checked by the contract |
| Docs | Versioned with the product; each page shows its status |

## SDK releases

The six SDK packages (`@omegavaultrh/domain`, `crypto`, `chain`, `security`, `sdk`, `privacy`, see [SDK](sdk.md)) and
the three agent packages (`@omegavaultrh/mcp`, `agent-tools`, `x402-seller`, see [AI agents](agents.md)) are published
together, with one version, from the repository by `scripts/publish-sdk.sh`, which:

1. checks that every package, `SDK_VERSION` and the MCP server's version are the same version, then installs from the
   lockfile, type-checks and tests the packages;
2. builds them (ES modules and TypeScript declarations), stages each one under its npm name and checks what would be
   published: only built files, README and LICENSE; every import a declared dependency; no proving keys or key
   files;
3. packs the tarballs and installs them into a fresh project outside the repository, runs the examples and the x402
   seller middleware there and type-checks against the published declarations;
4. publishes in dependency order (domain, crypto, chain, security, sdk, privacy, mcp, agent-tools, x402-seller),
   skipping any package already on npm at that version, so a run that stopped half-way can be repeated. Without
   `--publish` it only runs `npm publish --dry-run`.

Releases are made by the founder's npm account with two-factor authentication. Every version is tagged in git as
`sdk-v<version>` and has a [changelog](../changelog.md) entry. A broken release is deprecated with `npm deprecate` and
fixed by a new version; published versions are never unpublished.

## Release channels

| Channel | Meaning |
| --- | --- |
| Local | Developer builds |
| Testnet | After founder approval |
| Production | Website, web app, docs and public API today; the browser extension after its store review; Omega contracts after founder approval |

## Release requirements

- CI passes: format, lint, type checks, unit and integration tests, contract tests, builds, dependency and secret
  scans.
- Lockfiles pinned. Reproducible builds where the platform allows.
- Releases signed where appropriate (extension package, mobile binaries).
- Every release has a [changelog](../changelog.md) entry and a rollback plan.
- Contract addresses are added to the registry only after deployment is verified on chain.

## Rollback

- Apps: previous signed build stays available; the update channel can be pointed back.
- Contracts: cannot be rolled back. A faulty deployment is replaced, and users are told how to exit. This is why
  every deployment is dry-run on a local fork first and signed step by step by the founder.
- Database migrations have a written down-migration or restore plan.

## Distribution

Only links in the [official links registry](../user/official-support-and-anti-impersonation.md) are official:
omegavault.tech, app.omegavault.tech, docs.omegavault.tech and api.omegavault.tech.
