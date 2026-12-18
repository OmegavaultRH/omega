// The marketing site needs only the feature registry and the revenue split. Both subpaths are dependency-free;
// the @omega/domain index would also pull zod into the first-load bundle.
export * from '@omega/domain/maturity';
export * from '@omega/domain/revenue';
export * from '@omega/domain/omegaToken';
