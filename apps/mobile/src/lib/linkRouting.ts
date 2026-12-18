/** Maps a validated deep link to an internal route. Rejected links go to an explanation screen, never to a guess. */
import { parseDeepLink, type ParseResult } from './deeplink';

export function routeForLink(r: ParseResult): string {
  if (!r.ok) return `/link-rejected?reason=${r.error}`;
  const l = r.link;
  switch (l.kind) {
    case 'open':
      return l.tab === 'core' ? '/' : `/${l.tab}`;
    case 'activity':
      return `/activity?job=${encodeURIComponent(l.jobId)}`;
    case 'pair':
      return `/pair/scan?offer=${encodeURIComponent(l.offer)}`;
    case 'watch':
      return `/connect?address=${l.address}&chain=${l.chainId}`;
    case 'wallet_callback':
      return `/wallet-callback?state=${l.state}&result=${l.result}${l.account ? `&account=${l.account}` : ''}${l.chainId ? `&chain=${l.chainId}` : ''}`;
  }
}

/** System URL → internal path. Plain internal paths (app-originated) pass through only if they are "/". */
export function redirectForSystemUrl(url: string, opts: { dev?: boolean; verifiedHosts?: readonly string[] } = {}): string {
  if (url === '/' || url === '') return '/';
  if (opts.dev && /^exps?:\/\//.test(url)) return '/';
  return routeForLink(parseDeepLink(url, opts.verifiedHosts ? { verifiedHosts: opts.verifiedHosts } : {}));
}
