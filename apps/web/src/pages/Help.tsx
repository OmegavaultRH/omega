import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { EmptyState } from '@omega/design';
import { PageHeader, Link, ExtLink } from '../app/ui.tsx';
import { renderMarkdown } from '../lib/markdown.tsx';
import { Icon } from '../glass/icons.tsx';
import { GROUPS, GUIDES, guideBySlug, guideHeadings, guideText, type Guide } from '../help/guides.ts';
import './help.css';

/** Old docs-site slugs (/help/user/…) that still arrive from bookmarks and other pages. */
const OLD_SLUGS: Record<string, string> = {
  'user/index': '',
  'user/what-is-omega': 'getting-started',
  'user/getting-started': 'getting-started',
  'user/supported-networks-and-wallets': 'wallet',
  'user/key-custody': 'wallet',
  'user/vaults-vs-wallet-balances': 'vaults',
  'user/device-pairing': 'vaults',
  'user/recovery': 'vaults',
  'user/quantum-resistance-explained': 'vaults',
  'user/wallet-security-screening': 'security',
  'user/privacy-visibility': 'privacy',
  'user/swaps': 'swap',
  'user/bridges': 'bridge',
  'user/liquidity': 'liquidity-rewards',
  'user/rewards-and-omega-token': 'liquidity-rewards',
  'user/fees': 'fees',
  'user/troubleshooting': 'troubleshooting',
  'user/official-support-and-anti-impersonation': 'support',
};

export default function Help({ params }: { params: Record<string, string> }) {
  const raw = (params['*'] ?? '').replace(/\/$/, '');
  const slug = raw in OLD_SLUGS ? OLD_SLUGS[raw]! : raw;
  const guide = slug ? guideBySlug(slug) : undefined;
  useEffect(() => {
    if (!guide) return;
    const hash = window.location.hash.slice(1);
    if (hash) document.getElementById(hash)?.scrollIntoView();
    else window.scrollTo({ top: 0 });
  }, [guide?.slug]);
  if (!slug) return <HelpIndex />;
  if (!guide) {
    return (
      <div className="w-page">
        <PageHeader kicker="Help" title="Help" lede="Short guides in plain words." />
        <EmptyState title="Guide not found" body="This guide doesn’t exist anymore." />
        <Link to="/help" className="om-link">
          ← All guides
        </Link>
      </div>
    );
  }
  return <GuidePage g={guide} />;
}

function HelpIndex() {
  const [q, setQ] = useState('');
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const hits = useMemo(() => (words.length ? GUIDES.filter((g) => words.every((w) => guideText(g).includes(w))) : null), [q]);
  return (
    <div className="w-page">
      <PageHeader kicker="Help" title="Help" lede="Short guides in plain words: everything you need to use OMEGA safely." />
      <div className="hc-search">
        <Icon name="search" size={20} />
        <input className="om-input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search the guides, e.g. bridge, fee, recovery" aria-label="Search the guides" spellCheck={false} autoComplete="off" data-testid="help-search" />
      </div>
      {hits ? (
        hits.length ? (
          <div className="hc-grid" data-testid="help-results">
            {hits.map((g) => (
              <GuideCard key={g.slug} g={g} />
            ))}
          </div>
        ) : (
          <EmptyState title="No guide matches" body="Try another word, or browse the guides below." />
        )
      ) : null}
      {!hits || !hits.length
        ? GROUPS.map((grp) => (
            <section key={grp.id} className="hc-group">
              <h2>{grp.title}</h2>
              <div className="hc-grid">
                {GUIDES.filter((g) => g.group === grp.id).map((g) => (
                  <GuideCard key={g.slug} g={g} />
                ))}
              </div>
            </section>
          ))
        : null}
    </div>
  );
}

function GuideCard({ g }: { g: Guide }) {
  return (
    <Link to={`/help/${g.slug}`} className="hc-card" data-testid={`help-card-${g.slug}`}>
      <span className="hc-card__ic">
        <Icon name={g.icon} size={22} />
      </span>
      <span className="hc-card__t">
        <b>{g.title}</b>
        <small>{g.summary}</small>
      </span>
    </Link>
  );
}

function GuidePage({ g }: { g: Guide }) {
  const heads = guideHeadings(g);
  const i = GUIDES.indexOf(g);
  const more = [GUIDES[(i + 1) % GUIDES.length]!, GUIDES[(i + 2) % GUIDES.length]!, GUIDES[(i + 3) % GUIDES.length]!];
  const link = (href: string, children: ReactNode, key: string) => {
    if (href.startsWith('guide:')) {
      return (
        <Link key={key} to={`/help/${href.slice(6)}`} className="om-link">
          {children}
        </Link>
      );
    }
    if (href.startsWith('/')) {
      return (
        <Link key={key} to={href} className="om-link">
          {children}
        </Link>
      );
    }
    if (href.startsWith('#')) {
      return (
        <a key={key} href={href} className="om-link">
          {children}
        </a>
      );
    }
    return /^https:\/\//.test(href) ? (
      <ExtLink key={key} href={href}>
        {children}
      </ExtLink>
    ) : (
      <span key={key}>{children}</span>
    );
  };
  return (
    <div className="w-page">
      <Link to="/help" className="om-link hc-back">
        ← All guides
      </Link>
      <PageHeader kicker="Help" title={g.title} lede={g.summary} />
      <div className="hc-layout">
        <article className="w-doc hc-doc" data-testid="help-article">
          {renderMarkdown(g.body.trim(), link)}
          {g.open ? (
            <p className="hc-open">
              <Link to={g.open.to} className="om-btn om-btn--ink om-btn--md">
                {g.open.label} →
              </Link>
            </p>
          ) : null}
        </article>
        <aside className="hc-side">
          {heads.length > 1 ? (
            <nav aria-label="On this page">
              <p className="om-micro">On this page</p>
              <ul>
                {heads.map((h) => (
                  <li key={h.id}>
                    <a href={`#${h.id}`}>{h.text}</a>
                  </li>
                ))}
              </ul>
            </nav>
          ) : null}
        </aside>
      </div>
      <section className="hc-group hc-more">
        <h2>More guides</h2>
        <div className="hc-grid">
          {more.map((m) => (
            <GuideCard key={m.slug} g={m} />
          ))}
        </div>
      </section>
    </div>
  );
}
