# infra/

Deployment files. Production runs on Railway (`railway/`: the API with the indexer, and the relayer with the ASP;
see `railway/README.md`) and Vercel (website, web app, docs; see `domains.md`). The other files below describe a
local or single-host layout.

| Path | What | State |
| --- | --- | --- |
| `env/*.env.example` | Per-service environment templates (no secrets, example values only) | example |
| `docker-compose.yml` | Local/single-host layout of the services sharing one SQLite volume | local layout |
| `ci/ci.yml` | Reference GitHub Actions workflow with SHA-pinned actions; the enabled workflow is `.github/workflows/ci.yml` | reference |

Rules:

- Copy an example to `.env` locally (`.env` and `.env.*` are gitignored except `*.env.example`). Never commit real
  values.
- In `docker-compose.yml` the relayer runs in anvil mode only (it refuses 4663 and 46630 there and holds no key).
  The production relayer runs in live mode on Railway with its key in a Railway secret (`railway/README.md`).
- The API mounts the database read-only. Monitoring and ops bind to 127.0.0.1.
- CI runs from `.github/workflows/` (`ci.yml`, manual `mobile-build.yml`); its actions are pinned by tag.

See `docs/runbooks/cost-drivers.md` for sizing and `docs/runbooks/ops-access.md` for console access.
