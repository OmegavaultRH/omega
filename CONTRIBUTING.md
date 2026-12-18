# Contributing to OMEGA

Thanks for your interest. Security problems go to [`SECURITY.md`](SECURITY.md), never to a public issue.

## Working together

- `main` is always the working version; production deploys are made from it.
- Never push to `main` directly. Create a branch (`git switch -c your-name/short-topic`), commit there, push it and
  open a pull request.
- CI runs typecheck, tests and the contract tests on every pull request (`.github/workflows/ci.yml`). Merge only when
  it is green.
- Pull `main` often (`git pull --rebase origin main`) to keep your branch close to everyone else's work.
- Never commit secrets: `.env` files stay local (see the `.env.example` files in `infra/env/` and
  `infra/railway/env/`). Never commit a private key or seed phrase, not even a "test" one, unless it is a well-known
  public test key (for example the anvil/hardhat `test test … junk` phrase) and marked as such.

## Before you open a pull request

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm test:mobile                  # if you touched apps/mobile or shared packages it uses
pnpm test:contracts               # if you touched contracts/
node scripts/feature-matrix.mjs   # if you touched packages/domain/src/maturity.ts
pnpm --filter @omega/docs content # if you touched apps/docs/content or docs/
```

## Rules the code relies on

- **One source of truth for what exists.** Feature availability lives only in `packages/domain/src/maturity.ts`
  and uses three labels: Live, Launching soon, Coming soon. Change a label only with evidence (a deployed contract,
  a passing check), and regenerate `FEATURE_MATRIX.md`.
- **Nothing signs on its own.** Builders return calldata; only the user's wallet or device key signs, after a review
  that decodes the transaction locally. Partner API answers are checked against the decoded call, never trusted as-is.
- **Amounts are `bigint` base units end to end.**
- **Fees come from the governed fee table** (`OmegaFeeConfig`), read live and shown before approval. Never hard-code a
  fee in a UI.
- **Contracts are not upgradeable.** A contract change means a new deployment through a plan
  (`contracts/script/deploy/plan.mjs`) with its own `Verify*.s.sol` script. Add unit, fuzz or invariant tests with
  every contract change, and fork tests when it touches live protocols.

## Copy and wording

User-facing text is plain, accurate English. Privacy features make deposit and withdrawal accounts unlinkable;
amounts, tokens and timing stay public, and copy must never suggest otherwise. Post-quantum features protect
authorization only; never call anything "quantum-proof". Security checks report "no known risk found", never
"safe". Avoid "anonymous", "untraceable" and "invisible".

## Licence of contributions

Pull requests from outside the team are not merged. Open an issue for bugs and ideas, and report security
issues as described in [`SECURITY.md`](SECURITY.md).
