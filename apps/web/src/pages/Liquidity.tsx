import { useState } from 'react';
import { EmptyState, Receipt, Row, RuledList, Stamp } from '@omega/design';
import { formatUnits } from '@omega/domain';
import { PageHeader, Section, FeatureStamp, StateWord, Note, Freshness, QueryView, shortHex } from '../app/ui.tsx';
import { useView, useNow } from '../app/hooks.ts';
import { useQuery } from '../data/queryCache.ts';
import { readClient } from '../data/clients.ts';
import { TokenChip } from '../components/TokenPicture.tsx';
import { NPM_4663, readPositions, removeLiquidityDesign, type Position, type PositionsRead } from '../flows/liquidity.ts';
import { ConnectWalletPrompt } from '../components/ConnectWalletPrompt.tsx';

const CHAIN = 4663;
const STATUS: Record<Position['status'], string> = { in_range: 'Earning fees', out_of_range: 'Not earning, price is outside your range', closed: 'Closed (empty)', unknown: 'Unknown (couldn’t load the pool)' };

export default function Liquidity() {
  const v = useView();
  const now = useNow(5000);
  const q = useQuery<PositionsRead>(v.account ? `wallet:lp:${CHAIN}:${v.account}` : null, () => readPositions(readClient(CHAIN), v.account!), { timeoutMs: 30_000, maxAgeMs: 60_000 });
  const [open, setOpen] = useState<string | null>(null);
  return (
    <div className="w-page">
      <PageHeader
        kicker="Move · 06"
        title="Liquidity"
        stamps={
          <>
            <StateWord label="Live" detail="real positions" />
            <FeatureStamp id="protected-liquidity" />
          </>
        }
        lede="Make your Uniswap pool protected, kept inside your OMEGA vault."
      />
        <Section n="01" title="Your positions" aside={v.account ? <Freshness q={q} now={now} brief /> : null}>
          {!v.account ? (
            <ConnectWalletPrompt />
          ) : (
            <QueryView q={q} label="positions" rows={4}>
              {(d) =>
                d.positions.length === 0 ? (
                  <EmptyState title="No pool positions" body="This address has no Uniswap pool positions" />
                ) : (
                  <div className="w-stack">
                    {d.truncated ? <Note k="Not all shown">Showing the first {d.positions.length} of {d.total.toString()} positions.</Note> : null}
                    {d.positions.map((p) => {
                      const id = p.tokenId.toString();
                      return (
                        <Receipt key={id} title={`Position #${id} · ${p.token0.symbol}/${p.token1.symbol} · ${(p.fee / 10_000).toFixed(2)}%`} stamp={<Stamp kind={p.status === 'unknown' ? 'unknown' : 'final'} size="sm" detail={STATUS[p.status].split(',')[0]!} />}>
                          <RuledList dense>
                            <Row
                              label="Pair"
                              data={false}
                              value={
                                <span className="w-pairline">
                                  {[p.token0, p.token1].map((t) => (
                                    <span key={t.address} className="w-pairline__tok">
                                      <TokenChip asset={{ chainId: CHAIN, address: t.address.toLowerCase(), symbol: t.symbol }} size={20} tag {...(t.verified ? { trusted: true } : {})} />
                                      <span className="om-data w-hex w-tokaddr">{t.address}</span>
                                    </span>
                                  ))}
                                </span>
                              }
                            />
                            <Row label="Range (ticks)" value={`${p.tickLower} … ${p.tickUpper}`} hint={p.currentTick !== null ? ` · current ${p.currentTick}` : ''} />
                            <Row label="Status" value={STATUS[p.status]} data={false} />
                            <Row label="Liquidity" value={p.liquidity.toString()} />
                            <Row label="Fees owed (checkpoint)" value={`${p.token0.decimals !== null ? formatUnits(p.tokensOwed0, p.token0.decimals) : p.tokensOwed0} ${p.token0.symbol} · ${p.token1.decimals !== null ? formatUnits(p.tokensOwed1, p.token1.decimals) : p.tokensOwed1} ${p.token1.symbol}`} hint=" · excludes fees accrued since the last checkpoint" />
                            <Row label="Protected" value="No, held by your wallet, not a vault" />
                            {!p.token0.verified || !p.token1.verified ? <Row label="Tokens" value="Unverified token in this pair, symbol may be misleading" unknown /> : null}
                          </RuledList>
                          <button type="button" className="om-linkbtn" aria-expanded={open === id} onClick={() => setOpen(open === id ? null : id)}>
                            {open === id ? 'Hide' : 'How removing will work (not built yet)'}
                          </button>
                          {open === id ? (
                            <div className="w-stack">
                              <StateWord label="Coming soon" />
                              {removeLiquidityDesign(p, v.account!).map((s) => (
                                <div key={s.step}>
                                  <p className="om-micro">{s.step}</p>
                                  <dl className="w-kv">
                                    {s.fields.map(([k, val]) => (
                                      <div key={k} style={{ display: 'contents' }}>
                                        <dt>{k}</dt>
                                        <dd>{val}</dd>
                                      </div>
                                    ))}
                                  </dl>
                                </div>
                              ))}
                              <p className="w-fresh">Not built yet. When it is, you’ll see exactly how much of each token you get back, plus your earned fees, before you approve.</p>
                            </div>
                          ) : null}
                        </Receipt>
                      );
                    })}
                  </div>
                )
              }
            </QueryView>
          )}
        </Section>
    </div>
  );
}
