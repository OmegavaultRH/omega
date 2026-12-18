import { PRODUCTS } from './products.ts';

/** Minimal feature shape so this module works in the build script (no workspace import) and in the app. */
export interface FeatureLite { id: string; name: string; availability: string; availabilityText: string; blockers: readonly string[] }

export interface RouteMeta { path: string; title: string; description: string; ogImage: string; changefreq?: string; priority?: string }

export const LEGAL_PAGES = [
  { slug: 'privacy', file: 'privacy-policy', title: 'Privacy policy' },
  { slug: 'terms', file: 'terms-of-use', title: 'Terms of use' },
  { slug: 'risk', file: 'risk-disclosures', title: 'Risk disclosures' },
  { slug: 'rewards', file: 'rewards-disclosure', title: 'Rewards disclosure' },
] as const;

const SUFFIX = ' | OMEGA';

export function buildRouteMeta(features: readonly FeatureLite[]): RouteMeta[] {
  const feat = (id: string) => features.find((f) => f.id === id);
  // Flips at launch: the omega-token entry becomes Live once OMEGA_TOKEN[4663] is set in @omega/domain.
  const omegaLive = feat('omega-token')?.availability === 'Live';
  const splitLive = feat('revenue-split')?.availability === 'Live';
  const routes: RouteMeta[] = [
    { path: '/', title: 'OMEGA | Quantum-ready custody.', ogImage: '/og/home.png', priority: '1.0',
      description: 'Post-quantum vaults and private pools for digital assets, by HoodLock. Vault moves need an ML-DSA-65 signature verified on-chain. Omega’s core contracts are live on Robinhood Chain; this site itself never touches your funds.' },
    { path: '/lab', title: 'Privacy Lab' + SUFFIX, ogImage: '/og/lab.png', priority: '0.8',
      description: 'Try privacy before you trust it. A playable sandbox: mock deposit, transaction approval, simulated shielded transfer, mock recovery and a synthetic data comparison. Every exhibit is a simulation. No wallet, no signing, no network.' },
    { path: '/proof', title: 'Proof Machine' + SUFFIX, ogImage: '/og/proof.png', priority: '0.8',
      description: 'Where Omega’s product fees go: 50% to people who lock $OMEGA on HoodLock (weekly, once rewards start), 40% buys and burns $LOCK, 10% team. ' + (splitLive ? 'Omega’s product fees are charged, collected and split by contract on Robinhood Chain.' : 'Omega’s product fees are charged and collected on Robinhood Chain; the split starts when the $LOCK buyback is connected.') },
    { path: '/token', title: '$OMEGA token' + SUFFIX, ogImage: '/og/token.png', priority: '0.8',
      description: (omegaLive ? '$OMEGA is live on Robinhood Chain; its official address is on this page.' : '$OMEGA launches on Pons (Robinhood Chain) and has not launched yet.') + ' Lock it on HoodLock to earn 50% of Omega’s product fees, paid weekly once rewards start. Official address, how to get it, the 40/50/10 split, status and risks.' },
    { path: '/trust', title: 'Trust, ecosystem and docs' + SUFFIX, ogImage: '/og/home.png', priority: '0.7',
      description: 'Non-custodial by design. Verified addresses, supported networks, security model, fees, the HoodLock relationship and $OMEGA status' + (omegaLive ? ' (live on Robinhood Chain).' : ' (launches on Pons, not launched yet).') },
    { path: '/extension', title: 'Omega wallet in your browser' + SUFFIX, ogImage: '/og/home.png', priority: '0.6',
      description: 'Create a wallet right in your browser, nothing to install. Open the Omega web app at app.omegavault.tech, create or import a wallet, and review every transaction before you sign. Keys never go to Omega’s servers.' },
    { path: '/status', title: 'Status' + SUFFIX, ogImage: '/og/home.png', priority: '0.4',
      description: 'Live status of the OMEGA public API and indexer (lag behind the finalized block), contract deployment state, and every feature by state.' },
    { path: '/privacy-policy', title: 'Privacy policy' + SUFFIX, ogImage: '/og/home.png', priority: '0.3',
      description: 'What the OMEGA website and web app (including its built-in wallet) store on your device, which servers they contact, and what those servers can see. No analytics, no tracking, no accounts.' },
    { path: '/terms', title: 'Terms of use' + SUFFIX, ogImage: '/og/home.png', priority: '0.2',
      description: 'Terms of use for OMEGA software and services.' },
  ];
  for (const p of PRODUCTS) {
    const states = p.featureIds.map((id) => feat(id)?.availability).filter(Boolean);
    const lead = states[0] ?? 'Coming soon';
    routes.push({
      path: `/products/${p.id}`, title: p.name + SUFFIX, ogImage: '/og/home.png', priority: '0.6',
      description: `${p.qualifier ? p.qualifier + '. ' : ''}${p.line} Status: ${lead}.`,
    });
  }
  for (const l of LEGAL_PAGES) {
    routes.push({ path: `/legal/${l.slug}`, title: l.title + SUFFIX, ogImage: '/og/home.png', priority: '0.2',
      description: `${l.title} for OMEGA software and services.` });
  }
  return routes;
}

export function metaFor(routes: RouteMeta[], path: string): RouteMeta {
  return routes.find((r) => r.path === path) ?? {
    path, title: 'Not found' + SUFFIX, description: 'This page does not exist.', ogImage: '/og/home.png',
  };
}
