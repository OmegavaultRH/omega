---
title: Versioning and releases
section: developers
order: 10
summary: How OMEGA versions apps, packages, contracts and the API, and how releases are verified.
status: Live
---

# Versioning and releases

> Status: Live. The web app and docs are released; the browser extension is coming soon to the Chrome Web Store and Firefox Add-ons;
> packages are private at version `0.1.0`.

## Version schemes

| Artifact | Scheme |
| --- | --- |
| Packages (`@omega/*`) | Semantic versioning. `0.x` means unstable APIs |
| Web app, extension, mobile | Semantic versioning, shown in Settings → About |
| Public API | Path major version (`/v1`). See [API](api.md) |
| Contracts | Each deployment recorded with chain id, address, source commit, compiler version and verification link. Contracts are not upgraded in place; a new version is a new deployment |
| Signed payloads | Carry an explicit version field, checked by the contract |
| Docs | Versioned with the product; each page shows its status |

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
