/**
 * HoodLock write UI (R-141): the lock form, per-lock Extend / Withdraw, and the step-by-step review that hands each
 * exact transaction to the user's own wallet through TxFlow. Terms (token, amount, unlock time, HoodLock fee,
 * irreversibility) are printed above the review before the wallet can open.
 */
import { useEffect, useMemo, useState } from 'react';
import { AmountInput, Button, Receipt, Row, RuledList, Stamp, type AmountParse } from '@omega/design';
import { getAddress, isAddress } from 'viem';
import { createHoodLockAdapter, explorerAddressUrl, hoodLockAddress, explorerTxUrl, readErc20Balance, readErc20Metadata, supportsAtomicBatch, txErrorText } from '@omega/chain';
import { formatUnits, type Asset } from '@omega/domain';
import { useView, useJobs, useNow, useSettings, useWallet } from '../app/hooks.ts';
import { walletController } from '../state/app.ts';
import { evaluateWrite } from '../flows/writeGate.ts';
import { ExtLink, Note, shortHex } from '../app/ui.tsx';
import { readClient } from '../data/clients.ts';
import { queryCache, useQuery } from '../data/queryCache.ts';
import { useWalletHoldings } from '../data/hooks.ts';
import { openConnectWallet } from '../state/walletPanel.ts';
import { jobs } from '../jobs/jobStore.ts';
import { authorizeAndSubmit, openReview } from '../flows/execute.ts';
import { walletPort } from './TxFlow.tsx';
import { TOKENS_4663 } from '../flows/tokens.ts';
import { cleanTokenText, isLockLookalike, parseHoodLockWalletTokens, type HoodLockWalletToken } from '../flows/hoodlockTokens.ts';
import { batchEligible, hoodLockBatchRequest, planExtend, planLock, planWithdraw, problemText, parseUnlockInput, toUnlockInput, unlockRule, DEFAULT_LOCK_DAYS, type HoodLockPlan, type HoodLockStep, type HoodLockToken } from '../flows/hoodlock.ts';
import type { LockRow } from '../flows/rewards.ts';
import { TxFlow } from './TxFlow.tsx';
import { AnalysisView } from './Findings.tsx';
import { AssetIcon, AssetLogoTag, TokenChip } from './TokenPicture.tsx';

const CHAIN = 4663;
const iso = (s: bigint) => new Date(Number(s) * 1000).toISOString().replace('.000Z', ' UTC').replace('T', ' ');
const amt = (raw: bigint, t: HoodLockToken) => `${formatUnits(raw, t.decimals)} ${t.symbol}`;
// The official $OMEGA (when launched) comes first: locking it is what earns weekly rewards.
const LOCKABLE = TOKENS_4663.filter((t) => t.address !== 'native').sort((a, b) => Number(b.symbol === 'OMEGA') - Number(a.symbol === 'OMEGA'));

export interface ActivePlan {
  plan: HoodLockPlan;
  jobIds: string[];
}

/** Open one job per step (approve, then the HoodLock call). */
export function openPlan(plan: HoodLockPlan, env: 'mainnet' | 'testnet' | 'local'): ActivePlan {
  const jobIds = plan.steps.map(
    (st) =>
      openReview(jobs(), {
        kind: st.jobKind,
        material: st.material,
        meta: { title: st.title, route: '/rewards', summary: summaryOf(plan, st), environment: env, tokens: [{ chainId: CHAIN, address: plan.token.address.toLowerCase(), symbol: plan.token.symbol.slice(0, 32) }] },
        quote: { quoteId: `hoodlock:${plan.action}:${plan.block}:${st.material.calldataHash}`, expiresAt: plan.expiresAt, providerId: 'hoodlock' },
        simulatedAtBlock: plan.block,
      }).job.id,
  );
  return { plan, jobIds };
}

function summaryOf(p: HoodLockPlan, st: HoodLockStep): string {
  const t = p.terms;
  if (st.id === 'approve') return `Give HoodLock permission for exactly ${amt(t.amount!, p.token)}`;
  if (st.id === 'omega_fee' && p.omegaFee) return `Pay the Omega fee: ${amt(p.omegaFee.fee, p.token)}`;
  if (p.action === 'lock') return `Lock ${amt(t.amount!, p.token)} until ${iso(t.unlockTime)}`;
  if (p.action === 'extend') return `Extend lock #${t.lockId} to ${iso(t.unlockTime)}`;
  return `Withdraw lock #${t.lockId} (${amt(t.amount!, p.token)})`;
}

/** Re-read the locks list once a HoodLock job is included, so the new / changed lock shows up. */
export function useLocksRefreshOnInclusion(account: string | null): void {
  const all = useJobs();
  const sig = all
    .filter((j) => j.job.kind.startsWith('hoodlock_') || (j.job.kind === 'approve' && j.meta.route === '/rewards'))
    .map((j) => `${j.job.id}:${j.job.state}`)
    .join('|');
  useEffect(() => {
    if (account && /:(confirming|finalized)/.test(sig)) queryCache.invalidate(`wallet:hoodlock:${CHAIN}:`);
  }, [sig, account]);
}

// ---------------------------------------------------------------------------------------------------- lock form
/** Preset unlock lengths, like hoodlock.tech: days or calendar months from now. */
const PRESETS: { id: string; label: string; days?: number; months?: number }[] = [
  { id: '7d', label: '7D', days: 7 },
  { id: '1m', label: '1M', months: 1 },
  { id: '3m', label: '3M', months: 3 },
  { id: '6m', label: '6M', months: 6 },
  { id: '1y', label: '1Y', months: 12 },
];
function presetUnlock(p: (typeof PRESETS)[number], from = new Date()): string {
  const d = new Date(from);
  if (p.months) d.setMonth(d.getMonth() + p.months);
  else d.setDate(d.getDate() + (p.days ?? 0));
  return toUnlockInput(BigInt(Math.floor(d.getTime() / 1000)));
}
const durationText = (unlock: bigint | null, now: number): string => {
  if (unlock === null) return '…';
  const days = (Number(unlock) * 1000 - now) / 86_400_000;
  if (days <= 0) return '…';
  return days >= 1 ? `${Math.round(days).toLocaleString('en-US')} days` : `${Math.max(1, Math.round(days * 24))} hours`;
};

/** Every token in a wallet on Robinhood Chain, from HoodLock's index (the same list hoodlock.tech shows). */
export const HOODLOCK_WALLET_TOKENS = 'https://hoodlock.tech/api/wallet/tokens';
async function fetchHoodLockWalletTokens(owner: string): Promise<HoodLockWalletToken[]> {
  const res = await fetch(`${HOODLOCK_WALLET_TOKENS}?address=${owner}`, { credentials: 'omit', referrerPolicy: 'no-referrer', headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`HoodLock ${res.status}`);
  // Names and symbols come from the token contract and can be anything: cleaned and shortened here.
  return parseHoodLockWalletTokens(await res.json()).map(({ rawSymbol: _raw, ...t }) => t);
}

/** "$SKYNET", never "$$SKYNET": some tokens already put the dollar sign in their symbol. */
const ticker = (symbol: string) => `$${symbol.replace(/^\$+/, '')}`;

/**
 * Token logos as hoodlock.tech shows them: HoodLock resolves each token's logo (on-chain logo(), Dexscreener,
 * contractURI) and serves it from its own site or a known CDN. Omega's listed tokens keep their shipped logo, and
 * anything HoodLock has no logo for falls back to the address pattern. Only these hosts are allowed by the CSP.
 */
const HOODLOCK = 'https://hoodlock.tech';
const LOGO_HOSTS = new Set(['hoodlock.tech', 'cdn.dexscreener.com', 'dd.dexscreener.com', 'cdn.robinhood.com']);
async function fetchHoodLockLogo(addr: string): Promise<string | null> {
  // 503 = HoodLock is fetching that logo right now: ask again shortly, never store it as "no logo".
  let res = await fetch(`${HOODLOCK}/api/tokenlogo/${addr.toLowerCase()}?from=omega`, { credentials: 'omit', referrerPolicy: 'no-referrer' });
  for (let i = 0; res.status === 503 && i < 3; i++) {
    await new Promise((r) => setTimeout(r, 2500 * (i + 1)));
    res = await fetch(`${HOODLOCK}/api/tokenlogo/${addr.toLowerCase()}?from=omega`, { credentials: 'omit', referrerPolicy: 'no-referrer' });
  }
  if (res.status === 503) throw new Error('logo warming');
  if (!res.ok) return null;
  const u = ((await res.json()) as { url?: unknown }).url;
  if (typeof u !== 'string' || !u) return null;
  try {
    const url = new URL(u, HOODLOCK);
    return url.protocol === 'https:' && LOGO_HOSTS.has(url.hostname) ? url.href : null;
  } catch {
    return null;
  }
}
function HoodLockTokenIcon({ address, symbol, size, verified, lookalike = false }: { address: `0x${string}`; symbol: string; size: number; verified: boolean; lookalike?: boolean }) {
  // A look-alike never gets a picture from a third-party list (it could be the real token's logo).
  const logo = useQuery(verified || lookalike ? null : `hl:logo:${address}`, async () => ({ data: await fetchHoodLockLogo(address), source: 'hoodlock.tech' }), { maxAgeMs: 3_600_000, timeoutMs: 30_000 });
  const [broken, setBroken] = useState(false);
  if (!verified && !lookalike && logo.data && !broken) {
    return <img className="hl-logo" src={logo.data} alt="" width={size} height={size} loading="lazy" referrerPolicy="no-referrer" onError={() => setBroken(true)} />;
  }
  return <AssetIcon asset={{ chainId: CHAIN, address, symbol }} size={size} {...(verified ? { trusted: true } : {})} />;
}

interface PickToken {
  address: `0x${string}`;
  symbol: string;
  name?: string;
  decimals: number;
  balance?: bigint;
  verified: boolean;
  /** Not on Omega's list, but uses (or imitates) a listed or well-known symbol. */
  lookalike?: boolean;
}

/**
 * Lock form, laid out like hoodlock.tech: one "Token / CA address" field (paste a contract, or click it to pick from
 * the tokens in your wallet), amount with Max, unlock date with 7D…1Y presets, and a summary to check before review.
 */
// ------------------------------------------------------------------------------------------------- one-click lock
/** Why a plan can't be sent, in plain words; null when it can. Same rules as the step-by-step review. */
function planBlocker(plan: HoodLockPlan): string | null {
  if (plan.problems.length) return plan.problems.map(problemText).join(' ');
  if (plan.simulation.status === 'reverted') return `We test-ran it and HoodLock would refuse it (${plan.simulation.reason}). Nothing was sent.`;
  return null;
}

async function atomicBatchSupported(account: `0x${string}`): Promise<boolean> {
  const p = walletController().provider();
  if (!p) return false;
  try {
    return supportsAtomicBatch(await p.request({ method: 'wallet_getCapabilities', params: [account, [`0x${CHAIN.toString(16)}`]] } as never), CHAIN);
  } catch {
    return false;
  }
}

class Stopped extends Error {}

/** Send the plan as one atomic EIP-5792 batch and wait for it. Returns the transaction hashes. */
async function sendHoodLockBatch(plan: HoodLockPlan, from: `0x${string}`, onWaiting: () => void): Promise<string[]> {
  const p = walletController().provider();
  if (!p) throw new Stopped('Connect your wallet first.');
  let id = '';
  try {
    const r = (await p.request(hoodLockBatchRequest(plan, from) as never)) as unknown;
    id = typeof r === 'string' ? r : String((r as { id?: unknown })?.id ?? '');
  } catch (e) {
    if ((e as { code?: number }).code === 4001) throw new Stopped('You said no in your wallet. Nothing was sent.');
    throw new Stopped(txErrorText(e).message);
  }
  if (!id) throw new Stopped('The wallet did not return a batch id.');
  onWaiting();
  for (let i = 0; i < 180; i++) {
    const res = (await p.request({ method: 'wallet_getCallsStatus', params: [id] } as never).catch(() => null)) as { status?: unknown; receipts?: { transactionHash?: string; status?: string }[] } | null;
    const code = res?.status;
    if (code === 200 || code === 'CONFIRMED') {
      const receipts = res?.receipts ?? [];
      if (receipts.some((x) => x.status && x.status !== '0x1' && x.status !== 'success')) throw new Stopped('A step failed. Nothing was changed if your wallet ran it all at once.');
      return receipts.map((x) => x.transactionHash ?? '').filter(Boolean);
    }
    if (typeof code === 'number' && code >= 400) throw new Stopped('The wallet reports that it failed. Nothing was changed.');
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Stopped('No answer from the wallet yet. Check your wallet’s activity before trying again.');
}

/** Send one step through the normal checked path (same checks as the review screen) and wait until it is included. */
async function sendStep(jobId: string, step: HoodLockStep, env: 'mainnet' | 'testnet' | 'local'): Promise<string> {
  if (!step.checks.every((c) => c.ok)) throw new Stopped('The transaction doesn’t match what was checked, so we stopped it. Nothing was sent.');
  const w = walletController().store.get();
  const gate = evaluateWrite({ kind: step.writeKind, environment: env, txChainId: step.tx.chainId, wallet: { connected: w.status === 'connected', chainId: w.chainId }, liveAck: true });
  if (!gate.allowed) throw new Stopped(gate.reason);
  const r = await authorizeAndSubmit(jobs(), jobId, step.material, step.tx, walletPort());
  if (r.status === 'rejected') throw new Stopped('You said no in your wallet. Nothing was sent.');
  if (r.status !== 'submitted') throw new Stopped(r.message);
  jobs().patchMeta(jobId, { environment: env, liveAck: true });
  for (let i = 0; i < 240; i++) {
    const st = jobs().get(jobId)?.job.state;
    if (st === 'confirming' || st === 'finalized') return r.txHash;
    if (st === 'failed') throw new Stopped('The network refused it. Check Activity for details.');
    await new Promise((res) => setTimeout(res, 1000));
  }
  throw new Stopped('Sent, but not confirmed yet. Check Activity before trying again.');
}

export function LockForm() {
  const v = useView();
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<HoodLockToken | null>(null);
  const [customErr, setCustomErr] = useState<string | null>(null);
  const [loadingMeta, setLoadingMeta] = useState(false);
  const [text, setText] = useState('');
  const [parsed, setParsed] = useState<AmountParse>({ raw: null, error: null });
  const [unlock, setUnlock] = useState(() => presetUnlock(PRESETS[1]!));
  const [preset, setPreset] = useState<string | null>('1m');
  const [busy, setBusy] = useState(false);
  const [stage, setStage] = useState<string | null>(null);
  const [done, setDone] = useState<{ hash: string | null; text: string } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const now = useNow(15_000);
  const holdings = useWalletHoldings(CHAIN, v.account);
  const hlToks = useQuery(
    v.account ? `hl:wtoks:${v.account.toLowerCase()}` : null,
    async () => ({ data: await fetchHoodLockWalletTokens(v.account!), source: 'hoodlock.tech' }),
    { maxAgeMs: 60_000, timeoutMs: 15_000 },
  );

  const unlockTime = parseUnlockInput(unlock);
  const unlockProblem = unlockRule(unlockTime, now);
  const signer = v.accountSource === 'wallet' ? v.account : null;

  // Every token in the wallet (HoodLock's index), plus Omega's listed tokens read on chain; listed ones are verified.
  const walletTokens: PickToken[] = useMemo(() => {
    const rows = holdings.data ?? [];
    const listed = new Map(LOCKABLE.map((t) => [String(t.address).toLowerCase(), t]));
    const byAddr = new Map<string, PickToken>();
    for (const t of LOCKABLE) {
      const raw = rows.find((h) => h.assetId === `${CHAIN}:${String(t.address).toLowerCase()}`)?.raw;
      if ((raw ?? 0n) > 0n) byAddr.set(String(t.address).toLowerCase(), { address: String(t.address).toLowerCase() as `0x${string}`, symbol: t.symbol, name: t.name, decimals: t.decimals, verified: true, balance: raw! });
    }
    for (const t of hlToks.data ?? []) {
      if (byAddr.has(t.address)) continue;
      const reg = listed.get(t.address);
      byAddr.set(t.address, reg ? { address: t.address, symbol: reg.symbol, name: reg.name, decimals: reg.decimals, verified: true, balance: t.balance } : { ...t, verified: false, lookalike: isLockLookalike(t.address, t.symbol, LOCKABLE) });
    }
    // Listed tokens first, then the rest by symbol, look-alikes last.
    return [...byAddr.values()].sort((a, b) => Number(b.verified) - Number(a.verified) || Number(!!a.lookalike) - Number(!!b.lookalike) || a.symbol.localeCompare(b.symbol));
  }, [holdings.data, hlToks.data]);

  const q = query.trim().toLowerCase();
  const isAddr = isAddress(query.trim(), { strict: false });
  const hits = walletTokens.filter((t) => !q || isAddr || t.symbol.toLowerCase().includes(q) || (t.name ?? '').toLowerCase().includes(q) || t.address.startsWith(q));

  // A pasted contract: listed tokens are verified, anything else is read from the contract itself.
  useEffect(() => {
    setCustomErr(null);
    const raw = query.trim();
    if (!isAddress(raw, { strict: false })) {
      setPicked(null);
      return;
    }
    const a = getAddress(raw).toLowerCase() as `0x${string}`;
    const reg = LOCKABLE.find((t) => String(t.address).toLowerCase() === a);
    if (reg) {
      setPicked({ address: a, symbol: reg.symbol, decimals: reg.decimals, verified: true });
      return;
    }
    let live = true;
    setLoadingMeta(true);
    setPicked(null);
    readErc20Metadata(readClient(CHAIN), a)
      .then((m) => {
        if (!live) return;
        if (m.decimals === null) setCustomErr('That address is not a token on Robinhood Chain. Check the contract address.');
        else setPicked({ address: a, symbol: cleanTokenText(m.symbol, 24) || 'UNKNOWN', decimals: m.decimals, verified: false });
      })
      .catch(() => live && setCustomErr('Could not read that token just now. Try again in a moment.'))
      .finally(() => live && setLoadingMeta(false));
    return () => {
      live = false;
    };
  }, [query]);

  const token = picked;
  const pickedLookalike = !!token && !token.verified && isLockLookalike(token.address, token.symbol, LOCKABLE);
  const balQ = useQuery<bigint>(
    token && v.account ? `hl:bal:${token.address}:${v.account.toLowerCase()}` : null,
    async () => {
      const b = await readErc20Balance(readClient(CHAIN), token!.address, v.account!);
      return { data: b.raw, source: b.provider, block: b.blockNumber };
    },
    { maxAgeMs: 20_000, timeoutMs: 10_000 },
  );
  const feeQ = useQuery<bigint>(
    'hl:fee',
    async () => {
      const rc = readClient(CHAIN);
      return { data: await createHoodLockAdapter(rc).fee(), source: rc.provider };
    },
    { maxAgeMs: 5 * 60_000, timeoutMs: 10_000 },
  );

  const pick = (t: PickToken) => {
    setQuery(getAddress(t.address));
    setOpen(false);
  };

  /** One click, like HoodLock's own site: check and test-run, then send each step to the wallet straight away. */
  const lockNow = async () => {
    if (!signer || !token || !parsed.raw || unlockTime === null || unlockRule(unlockTime, Date.now())) return;
    const amount = parsed.raw;
    setBusy(true);
    setErr(null);
    setDone(null);
    try {
      setStage('Checking HoodLock…');
      let plan = await planLock(readClient(CHAIN), signer, token, amount, unlockTime);
      const blocked = planBlocker(plan);
      if (blocked) throw new Stopped(blocked);
      if (walletController().store.get().chainId !== CHAIN) {
        setStage('Switch network in your wallet…');
        await walletController().switchNetwork(CHAIN);
      }
      if (batchEligible(plan) && (await atomicBatchSupported(signer))) {
        setStage('Confirm in your wallet…');
        const hashes = await sendHoodLockBatch(plan, signer, () => setStage('Locking…'));
        queryCache.invalidate(`wallet:hoodlock:${CHAIN}:`);
        setDone({ hash: hashes.at(-1) ?? null, text: `Locked ${amt(amount, plan.token)}.` });
        setText('');
        setParsed({ raw: null, error: null });
        return;
      }
      let feePaid = false;
      for (let round = 0; round < 2; round++) {
        const active = openPlan(plan, v.env);
        for (const [i, step] of plan.steps.entries()) {
          // The lock is test-run again once the permission is in place: we never send a lock we haven't test-run.
          if (step.id === 'lock' && plan.steps[0]?.id === 'approve') break;
          setStage(step.id === 'approve' ? 'Step 1: allow HoodLock in your wallet…' : step.id === 'omega_fee' ? 'Confirm the Omega fee in your wallet…' : 'Confirm the lock in your wallet…');
          const hash = await sendStep(active.jobIds[i]!, step, v.env);
          if (step.id === 'omega_fee') feePaid = true;
          if (step.id === 'lock') {
            queryCache.invalidate(`wallet:hoodlock:${CHAIN}:`);
            setDone({ hash, text: `Locked ${amt(amount, plan.token)}.` });
            setText('');
            setParsed({ raw: null, error: null });
            return;
          }
        }
        setStage('Checking the lock again…');
        plan = await planLock(readClient(CHAIN), signer, token, amount, unlockTime, Date.now(), { omegaFeeAlreadyPaid: feePaid || /already paid/.test(plan.omegaFeeText) });
        const again = planBlocker(plan);
        if (again) throw new Stopped(again);
      }
      throw new Stopped('HoodLock still has no permission for this amount. Try again.');
    } catch (e) {
      setErr(e instanceof Stopped ? e.message : (e as Error).message.slice(0, 300));
    } finally {
      setBusy(false);
      setStage(null);
    }
  };

  const ready = !!signer && !!token && !!parsed.raw && !parsed.error && !unlockProblem && !busy;
  const unlockDate = unlockTime !== null ? new Date(Number(unlockTime) * 1000) : null;

  return (
    <div className="hl-form" data-testid="hoodlock-lock-form" data-locker={hoodLockAddress(CHAIN)}>
      <div className="hl-field">
        <label className="hl-label" htmlFor="hl-token">
          Token / CA address <span className="hl-label__hint">Robinhood Chain</span>
        </label>
        <div className="hl-combo">
          <input
            id="hl-token"
            className="om-input hl-combo__input"
            value={query}
            placeholder="0x… or pick from your wallet"
            spellCheck={false}
            autoComplete="off"
            role="combobox"
            aria-expanded={open}
            aria-controls="hl-token-list"
            onFocus={() => setOpen(true)}
            onBlur={() => setTimeout(() => setOpen(false), 150)}
            onKeyDown={(e) => e.key === 'Escape' && setOpen(false)}
            onChange={(e) => {
              setQuery(e.target.value);
              setOpen(true);
            }}
          />
          {open && !isAddr ? (
            <div className="hl-dd" id="hl-token-list" role="listbox" aria-label="Tokens in your wallet">
              {!v.account ? (
                <p className="hl-dd__note">Connect your wallet to pick from your tokens, or paste a contract address.</p>
              ) : !hlToks.data && !hlToks.error && !holdings.data ? (
                <p className="hl-dd__note">Loading your tokens…</p>
              ) : hits.length ? (
                hits.map((t) => (
                  <button
                    key={t.address}
                    type="button"
                    role="option"
                    aria-selected={token?.address === t.address}
                    className="hl-dd__item"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      pick(t);
                    }}
                  >
                    <HoodLockTokenIcon address={t.address} symbol={t.symbol} size={28} verified={t.verified} lookalike={!!t.lookalike} />
                    <span className="hl-dd__t">
                      <b>{ticker(t.symbol)}</b>
                      <span>
                        {shortHex(t.address, 4)}
                        {t.lookalike ? <span className="hl-warn" data-testid="hl-lookalike"> · Look-alike</span> : null}
                      </span>
                    </span>
                    <span className="hl-dd__bal">{t.balance !== undefined ? formatUnits(t.balance, t.decimals, { fixedDecimals: 4 }) : ''}</span>
                  </button>
                ))
              ) : q ? null : hlToks.error && !hlToks.data ? (
                <p className="hl-dd__note">Couldn’t read your tokens just now. Paste a contract address, or click the field again in a moment.</p>
              ) : (
                <p className="hl-dd__note">No tokens found in this wallet on Robinhood Chain. Paste a contract address instead.</p>
              )}
            </div>
          ) : null}
        </div>
        {loadingMeta ? <p className="hl-hint">Reading the token…</p> : null}
        {customErr ? <p className="hl-hint is-bad">{customErr}</p> : null}
        {token ? (
          <p className="hl-hint hl-picked">
            <span className="hl-picked__tok">
              <HoodLockTokenIcon address={token.address} symbol={token.symbol} size={20} verified={token.verified} lookalike={pickedLookalike} />
              <b>{ticker(token.symbol)}</b>
            </span>
            {!token.verified && pickedLookalike ? (
              <span className="hl-warn" data-testid="hl-picked-lookalike">
                Look-alike: same name as another token, different contract ({shortHex(token.address, 4)}).
              </span>
            ) : null}
          </p>
        ) : null}
      </div>

      <AmountInput
        label="Amount"
        value={text}
        onChange={(t, p) => {
          setText(t);
          setParsed(p);
        }}
        decimals={token?.decimals ?? 18}
        symbol={token?.symbol ?? ''}
        {...(balQ.data !== undefined ? { balance: balQ.data } : {})}
        disabled={!token}
      />

      <div className="hl-field">
        <label className="hl-label" htmlFor="hl-unlock">
          Unlock date
        </label>
        <input
          id="hl-unlock"
          type="datetime-local"
          className="om-input"
          value={unlock}
          min={toUnlockInput(BigInt(Math.floor(now / 1000) + 660))}
          aria-invalid={!!unlockProblem}
          {...(unlockProblem ? { 'aria-describedby': 'hl-unlock-note' } : {})}
          onChange={(e) => {
            setUnlock(e.target.value);
            setPreset(null);
          }}
        />
        <div className="hl-chips" role="group" aria-label="Lock for">
          {PRESETS.map((p) => (
            <button
              key={p.id}
              type="button"
              className="hl-chip"
              aria-pressed={preset === p.id}
              onClick={() => {
                setUnlock(presetUnlock(p));
                setPreset(p.id);
              }}
            >
              {p.label}
            </button>
          ))}
        </div>
        {unlockProblem ? (
          <p className="om-field__error" id="hl-unlock-note" role="alert" data-testid="hl-unlock-rule">
            {unlockProblem}
          </p>
        ) : null}
      </div>

      <div className="hl-sum" aria-label="Lock summary">
        <div className="hl-sum__h">Lock summary</div>
        <div className="hl-sum__row">
          <span>Token</span>
          <b>{token ? ticker(token.symbol) : '…'}</b>
        </div>
        <div className="hl-sum__row">
          <span>Amount</span>
          <b>{parsed.raw && token ? formatUnits(parsed.raw, token.decimals) : '…'}</b>
        </div>
        <div className="hl-sum__row">
          <span>Unlocks</span>
          <b>{unlockDate ? unlockDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '…'}</b>
        </div>
        <div className="hl-sum__row">
          <span>Duration</span>
          <b className="is-good">{durationText(unlockTime, now)}</b>
        </div>
        <div className="hl-sum__row">
          <span>HoodLock fee</span>
          <b data-testid="hl-fee" {...(feeQ.data !== undefined ? { 'data-fee-wei': feeQ.data.toString() } : {})}>{feeQ.data !== undefined ? (feeQ.data === 0n ? 'None' : `${formatUnits(feeQ.data, 18)} ETH`) : '…'}</b>
        </div>
        {err ? <Note k="Please check" tone="warn">{err}</Note> : null}
        {done ? (
          <Note k="Done" tone="plain">
            {done.text} It shows under Your HoodLock locks.{' '}
            {done.hash ? <ExtLink href={explorerTxUrl(CHAIN, done.hash as never) ?? '#'}>See the transaction</ExtLink> : null}
          </Note>
        ) : null}
        {!signer && v.account ? <p className="hl-hint">You’re only looking at this address. Connect the wallet that owns it to lock.</p> : null}
        {signer ? (
          <Button variant="ink" className="hl-sum__go" disabled={!ready} onClick={() => void lockNow()} data-testid="hl-lock">
            {busy ? (stage ?? 'Working…') : ready ? 'Lock' : 'Fill in the details'}
          </Button>
        ) : (
          <Button variant="ink" className="hl-sum__go" onClick={openConnectWallet}>
            Connect wallet
          </Button>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------- per-lock actions
export function LockActions({ lock, onPlan }: { lock: LockRow; onPlan: (p: ActivePlan) => void }) {
  const v = useView();
  const [extending, setExtending] = useState(false);
  // 30 days past the current unlock, or past now if that already passed (always a valid, later time).
  const [unlock, setUnlock] = useState(() => {
    const nowS = BigInt(Math.floor(Date.now() / 1000));
    return toUnlockInput((lock.unlockTime > nowS ? lock.unlockTime : nowS) + BigInt(DEFAULT_LOCK_DAYS) * 86_400n);
  });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const signer = v.accountSource === 'wallet' ? v.account : null;
  if (lock.withdrawn || !signer || lock.owner !== signer.toLowerCase()) return null;
  const token: HoodLockToken = { address: lock.token, symbol: lock.symbol, decimals: lock.decimals ?? 0, verified: lock.tokenVerified };
  const run = async (f: () => Promise<HoodLockPlan>) => {
    setBusy(true);
    setErr(null);
    try {
      onPlan(openPlan(await f(), v.env));
      setExtending(false);
    } catch (e) {
      setErr((e as Error).message.slice(0, 200));
    } finally {
      setBusy(false);
    }
  };
  const newTime = parseUnlockInput(unlock);
  return (
    <div className="w-stack">
      <div className="w-row">
        <button type="button" className="om-linkbtn" disabled={busy} onClick={() => setExtending((x) => !x)} aria-expanded={extending}>
          Extend
        </button>
        {lock.unlocked ? (
          <button type="button" className="om-linkbtn" disabled={busy} onClick={() => void run(() => planWithdraw(readClient(CHAIN), signer, lock.id, token))}>
            Withdraw
          </button>
        ) : (
          <span className="w-fresh">Withdraw after {iso(lock.unlockTime)}</span>
        )}
      </div>
      {extending ? (
        <div className="w-row">
          <label className="om-micro" htmlFor={`hl-ext-${lock.id}`}>
            New unlock
          </label>
          <input id={`hl-ext-${lock.id}`} type="datetime-local" className="om-input" value={unlock} onChange={(e) => setUnlock(e.target.value)} />
          <button type="button" className="om-linkbtn" disabled={busy || newTime === null || newTime <= lock.unlockTime} onClick={() => newTime !== null && void run(() => planExtend(readClient(CHAIN), signer, lock.id, token, newTime))}>
            Review extension
          </button>
          {newTime !== null && newTime <= lock.unlockTime ? <span className="w-fresh">Must be later than {iso(lock.unlockTime)}.</span> : null}
        </div>
      ) : null}
      {err ? <span className="w-fresh">{err}</span> : null}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------- review
export function HoodLockReview({ active, onClose, onReplan }: { active: ActivePlan; onClose: () => void; onReplan?: () => void }) {
  const { plan, jobIds } = active;
  const all = useJobs();
  // Advance past a step only once it was sent; a rejected or failed step stays on screen with its outcome.
  const firstOpen = jobIds.findIndex((id) => {
    const st = all.find((j) => j.job.id === id)?.job.state;
    return st !== 'submitted' && st !== 'confirming' && st !== 'finalized';
  });
  const [current, setCurrent] = useState(Math.max(0, firstOpen));
  useEffect(() => {
    if (firstOpen >= 0 && firstOpen !== current) setCurrent(firstOpen);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [firstOpen]);
  const step = plan.steps[current]!;
  const approveState = plan.steps[0]?.id === 'approve' ? all.find((j) => j.job.id === jobIds[0])?.job.state : undefined;
  const approvalIncluded = approveState === 'confirming' || approveState === 'finalized';
  const t = plan.terms;
  const tok = plan.token;
  // One wallet confirmation (EIP-5792 wallet_sendCalls) when the plan allows it AND the wallet reports atomic batches.
  const batch = useAtomicBatch(batchEligible(plan) && current === 0);
  const [stepByStep, setStepByStep] = useState(false);

  return (
    <div className="w-stack" data-testid="hoodlock-review">
      <Receipt title={`HoodLock terms · ${plan.action}`} stamp={<Stamp kind="pending" size="sm" detail="not approved yet" />} pending aria-label="HoodLock terms">
        <RuledList aria-label="Lock terms">
          <Row
            label="Token"
            value={
              <>
                <TokenChip asset={{ chainId: CHAIN, address: tok.address, symbol: tok.symbol }} size={20} {...(tok.verified ? { trusted: true } : {})} /> · {tok.address} <AssetLogoTag asset={{ chainId: CHAIN, address: tok.address, symbol: tok.symbol }} {...(tok.verified ? { trusted: true } : {})} />
              </>
            }
            hint={tok.verified ? ' · verified' : ' · unverified'}
          />
          {t.amount !== undefined ? <Row label="Amount" value={`${amt(t.amount, tok)}`} hint={` · ${t.amount} base units`} className="om-row--strong" /> : null}
          {t.lockId !== undefined ? <Row label="Lock" value={`#${t.lockId}`} /> : null}
          {t.previousUnlockTime !== undefined ? <Row label="Current unlock" value={iso(t.previousUnlockTime)} /> : null}
          <Row label={plan.action === 'extend' ? 'New unlock' : 'Unlock time'} value={iso(t.unlockTime)} hint={` · unix ${t.unlockTime}`} />
          <Row label="HoodLock fee" value={t.feeWei === 0n ? 'None' : `${formatUnits(t.feeWei, 18)} ETH`} hint={t.feeWei === 0n ? '' : ` · ${t.feeWei} wei, read from fee() at block ${plan.block}; not refunded`} />
          <Row label="Omega fee" value={plan.omegaFeeText} hint={plan.omegaFee ? " · in the locked token, paid to Omega's fee address in its own step; Omega has no role in the locker" : ' · Omega has no role in the locker'} />
          <Row label="Network fee" value={plan.networkFeeWei !== undefined ? `≤ ${formatUnits(plan.networkFeeWei, 18)} ETH (estimate)` : 'Set by your wallet'} />
          <Row label="Reversible" value={plan.action === 'withdraw' ? 'Final: the lock closes' : 'No'} />
          <Row label="Locker" value={<ExtLink href={explorerAddressUrl(CHAIN, t.locker) ?? '#'}>{t.locker}</ExtLink>} />
          <Row label="Simulation" value={plan.simulation.status === 'ok' ? `Succeeds at block ${plan.simulation.block}${plan.simulation.status === 'ok' && plan.simulation.returnedId !== undefined ? ` · new lock #${plan.simulation.returnedId}` : ''}` : plan.simulation.status === 'reverted' ? `Reverts: ${plan.simulation.reason}` : plan.simulation.reason} />
          <Row label="Read at" value={`block ${plan.block.toLocaleString('en-US')}`} hint={` · ${plan.provider}`} />
        </RuledList>
        <ul className="w-doc" aria-label="What this means">
          {t.statements.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ul>
        {t.warnings.map((w) => (
          <Note key={w} k="Warning" tone="warn">
            {w}
          </Note>
        ))}
      </Receipt>
      {plan.problems.length ? (
        <Note k="Can’t continue" tone="warn">
          {plan.problems.map(problemText).join(' ')} You can’t approve this yet.
        </Note>
      ) : null}
      {plan.simulation.status === 'reverted' ? (
        <Note k="Test run failed" tone="warn">
          We test-ran it and HoodLock would refuse it ({plan.simulation.reason}). You can’t approve this.
        </Note>
      ) : null}
      {plan.steps.length > 1 ? (
        <ol className="w-steps" aria-label="HoodLock steps">
          {plan.steps.map((st, i) => (
            <li key={st.id} className={`w-step ${i < current ? 'is-done' : i === current ? 'is-current' : 'is-todo'}`}>
              <span className="w-step__n">{i + 1}</span>
              <div>
                <p className="w-step__t">{st.title}</p>
                <p className="w-step__d">{st.id === 'approve' ? 'First, give HoodLock permission for exactly this amount, never more.' : st.id === 'omega_fee' ? "The Omega fee, a plain transfer of exactly this amount to Omega's fee address." : 'Then the lock itself. Once the permission is confirmed, we check again and test-run the lock before you approve it.'}</p>
              </div>
            </li>
          ))}
        </ol>
      ) : null}
      {batch === true && !stepByStep ? (
        <HoodLockBatch plan={plan} onStepByStep={() => setStepByStep(true)} onClose={onClose} />
      ) : step.id === 'lock' && plan.steps[0]?.id === 'approve' ? (
        <div className="w-stack">
          <Note k="Next">{approvalIncluded ? 'The permission is confirmed. Check again to test-run the lock, then approve it.' : 'Wait until the permission is confirmed, then check again. We never let you approve a lock we haven’t test-run.'}</Note>
          <div className="w-row">
            <Button variant="ink" arrow disabled={!approvalIncluded || !onReplan} onClick={() => onReplan?.()}>
              Check again and review the lock
            </Button>
            <Button variant="outline" size="sm" onClick={onClose}>
              Close
            </Button>
          </div>
        </div>
      ) : (
        <StepReview step={step} jobId={jobIds[current]!} plan={plan} onClose={onClose} />
      )}
    </div>
  );
}

/** null while asking the wallet; true when it reports atomic batches on Robinhood Chain; false otherwise (or not wanted). */
function useAtomicBatch(wanted: boolean): boolean | null {
  const w = useWallet();
  const [ok, setOk] = useState<boolean | null>(null);
  useEffect(() => {
    let cancelled = false;
    const p = walletController().provider();
    if (!wanted || !p || !w.account) {
      setOk(false);
      return;
    }
    setOk(null);
    p.request({ method: 'wallet_getCapabilities', params: [w.account, [`0x${CHAIN.toString(16)}`]] })
      .then((caps) => !cancelled && setOk(supportsAtomicBatch(caps, CHAIN)))
      .catch(() => !cancelled && setOk(false));
    return () => {
      cancelled = true;
    };
  }, [wanted, w.account, w.chainId]);
  return ok;
}

type BatchState = { kind: 'idle' } | { kind: 'sending' } | { kind: 'waiting'; id: string } | { kind: 'done'; hashes: string[] } | { kind: 'rejected' } | { kind: 'failed'; message: string };

/**
 * The whole lock in ONE wallet confirmation: approval (if needed) → Omega fee → lock, sent as an atomic EIP-5792
 * batch (all succeed or none does). Same calls and the same checks as the step-by-step review.
 */
function HoodLockBatch({ plan, onStepByStep, onClose }: { plan: HoodLockPlan; onStepByStep: () => void; onClose: () => void }) {
  const s = useSettings();
  const w = useWallet();
  const [ack, setAck] = useState(false);
  const [st, setSt] = useState<BatchState>({ kind: 'idle' });
  const from = plan.steps[0]!.material.from as `0x${string}`;
  const chainId = plan.steps[0]!.tx.chainId;
  const gate = evaluateWrite({ kind: 'hoodlock', environment: s.environment, txChainId: chainId, wallet: { connected: w.status === 'connected', chainId: w.chainId }, liveAck: ack });
  const sameAccount = !!w.account && w.account.toLowerCase() === from.toLowerCase();
  const allChecks = plan.steps.flatMap((x) => x.checks);
  const tok = plan.token;
  const submit = async () => {
    const p = walletController().provider();
    if (!p || !gate.allowed || !sameAccount || !batchEligible(plan)) return;
    setSt({ kind: 'sending' });
    try {
      const r = (await p.request(hoodLockBatchRequest(plan, from) as never)) as unknown;
      const id = typeof r === 'string' ? r : String((r as { id?: unknown })?.id ?? '');
      if (!id) throw new Error('The wallet did not return a batch id.');
      setSt({ kind: 'waiting', id });
      for (let i = 0; i < 180; i++) {
        const res = (await p.request({ method: 'wallet_getCallsStatus', params: [id] } as never).catch(() => null)) as { status?: unknown; receipts?: { transactionHash?: string; status?: string }[] } | null;
        const code = res?.status;
        if (code === 200 || code === 'CONFIRMED') {
          const receipts = res?.receipts ?? [];
          if (receipts.some((x) => x.status && x.status !== '0x1' && x.status !== 'success')) throw new Error('A call in the batch failed. Nothing was changed if your wallet ran it atomically.');
          queryCache.invalidate(`wallet:hoodlock:${CHAIN}:`);
          setSt({ kind: 'done', hashes: receipts.map((x) => x.transactionHash ?? '').filter(Boolean) });
          return;
        }
        if (typeof code === 'number' && code >= 400) throw new Error('The wallet reports that the batch failed. Nothing was changed.');
        await new Promise((r) => setTimeout(r, 1000));
      }
      throw new Error('No answer from the wallet yet. Check your wallet’s activity before trying again.');
    } catch (e) {
      const code = (e as { code?: number }).code;
      if (code === 4001) setSt({ kind: 'rejected' });
      else setSt({ kind: 'failed', message: txErrorText(e).message });
    }
  };
  return (
    <div className="w-stack" data-testid="hoodlock-batch">
      <Note k="One confirmation">Your wallet can do all {plan.steps.length} steps in one confirmation. Either all of them happen, or none does.</Note>
      <ol className="w-steps" aria-label="Calls in this confirmation">
        {plan.steps.map((x, i) => (
          <li key={x.id} className="w-step is-current">
            <span className="w-step__n">{i + 1}</span>
            <div>
              <p className="w-step__t">{x.title}</p>
              <p className="w-step__d">{x.checks.filter((c) => c.ok).length}/{x.checks.length} safety checks match · to {shortHex(x.tx.to)}</p>
            </div>
          </li>
        ))}
      </ol>
      <RuledList dense aria-label="Batch summary">
        <Row label="You lock" value={amt(plan.terms.amount ?? 0n, tok)} className="om-row--strong" />
        <Row label="Omega fee" value={plan.omegaFeeText} />
        <Row label="HoodLock fee" value={plan.terms.feeWei === 0n ? 'None' : `${formatUnits(plan.terms.feeWei, 18)} ETH`} />
        <Row label="Safety checks" value={`${allChecks.filter((c) => c.ok).length}/${allChecks.length} match`} />
      </RuledList>
      {st.kind === 'done' ? (
        <div className="w-stack" data-testid="batch-done">
          <Note k="Done">Locked. All steps went through in one confirmation.</Note>
          {st.hashes.map((h) => (
            <p key={h} className="w-fresh">
              <ExtLink href={explorerTxUrl(CHAIN, h as `0x${string}` as never) ?? '#'}>{shortHex(h)}</ExtLink>
            </p>
          ))}
          <Button variant="outline" size="sm" onClick={onClose}>
            Close
          </Button>
        </div>
      ) : (
        <>
          {!sameAccount ? <Note k="Account" tone="warn">Your wallet is on a different account than the one this lock was prepared for. Prepare it again.</Note> : null}
          {!gate.allowed && gate.block !== 'live_ack_required' ? <Note k="Can’t send" tone="warn">{gate.reason}</Note> : null}
          {st.kind === 'rejected' ? <Note k="Declined">You declined in your wallet. Nothing was sent.</Note> : null}
          {st.kind === 'failed' ? <Note k="Failed" tone="warn">{st.message}</Note> : null}
          {st.kind === 'waiting' ? <Note k="Status">Sent. Waiting for the network to confirm…</Note> : null}
          <label className="w-row">
            <input type="checkbox" data-testid="batch-live-ack" checked={ack} onChange={(e) => setAck(e.target.checked)} /> I understand this is a live transaction on Robinhood Chain with my own funds.
          </label>
          <div className="w-row">
            <Button variant="ink" arrow data-testid="batch-submit" disabled={!gate.allowed || !sameAccount || st.kind === 'sending' || st.kind === 'waiting'} onClick={() => void submit()}>
              Approve all in one confirmation
            </Button>
            <button type="button" className="om-linkbtn" data-testid="batch-step-by-step" onClick={onStepByStep}>
              Do it step by step instead
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function StepReview({ step, jobId, plan, onClose }: { step: HoodLockStep; jobId: string; plan: HoodLockPlan; onClose: () => void }) {
  const t = plan.terms;
  const tok = plan.token;
  const blocked = plan.problems.length > 0 || plan.simulation.status === 'reverted';
  const checks = useMemo(() => [...step.checks, ...(blocked ? [{ label: 'Pre-flight checks and simulation pass', ok: false, detail: [...plan.problems.map(problemText), plan.simulation.status === 'reverted' ? plan.simulation.reason : ''].filter(Boolean).join(' ') }] : [])], [step, blocked, plan]);
  const values = useMemo(
    () => ({
      origin: 'Omega web (this page)',
      account: step.material.from,
      chain: `Robinhood Chain ${step.tx.chainId}`,
      recipient: step.id === 'approve' ? `Who may spend: ${t.locker} (HoodLock locker)` : step.id === 'omega_fee' ? `Omega fee address ${step.material.recipient}` : step.id === 'withdraw' ? `${step.material.from} (you, the lock owner)` : `HoodLock locker ${t.locker}`,
      amount: step.id === 'approve' ? `Permission for exactly ${amt(t.amount!, tok)}` : step.id === 'omega_fee' && plan.omegaFee ? `Omega fee ${amt(plan.omegaFee.fee, tok)}` : step.id === 'lock' ? `Lock ${amt(t.amount!, tok)} until ${iso(t.unlockTime)}` : step.id === 'extend' ? `Extend #${t.lockId} to ${iso(t.unlockTime)}` : `Withdraw #${t.lockId}: ${amt(t.amount!, tok)}`,
      balanceChange:
        step.id === 'lock'
          ? [
              { label: `− ${tok.symbol} (locked)`, value: formatUnits(t.amount!, tok.decimals) },
              { label: '− ETH (HoodLock fee)', value: formatUnits(t.feeWei, 18) },
            ]
          : step.id === 'withdraw'
            ? [{ label: `+ ${tok.symbol}`, value: formatUnits(t.amount!, tok.decimals) }]
            : step.id === 'omega_fee' && plan.omegaFee
              ? [{ label: `− ${tok.symbol} (Omega fee)`, value: formatUnits(plan.omegaFee.fee, tok.decimals) }]
              : [],
      permissions: step.id === 'approve' ? [`${tok.symbol} allowance for the HoodLock locker: exactly ${formatUnits(t.amount!, tok.decimals)}`] : [],
      feeProvider: step.id === 'lock' ? `${formatUnits(t.feeWei, 18)} ETH HoodLock fee (not refunded)` : 'None',
      feeNetwork: plan.networkFeeWei !== undefined && step.id !== 'approve' ? `≤ ${formatUnits(plan.networkFeeWei, 18)} ETH (estimate)` : 'Set by your wallet',
      feeOmega: step.id === 'approve' ? 'None for this step' : plan.omegaFeeText,
      slippage: 'Not applicable',
      minReceived: 'Not applicable',
      expiresAt: plan.expiresAt,
    }),
    [step, t, tok, plan],
  );
  return (
    <div className="w-split" style={{ marginTop: 16 }}>
      <div>
        <TxFlow jobId={jobId} kind={step.writeKind} tx={step.tx} material={step.material} action={step.title} values={values} checks={checks} onClose={onClose} />
      </div>
      <div className="w-stack">
        <p className="om-micro">What you are approving, read back from the transaction itself</p>
        <AnalysisView report={step.analysis} source="Local analyzer" />
        <details>
          <summary className="om-micro">Details for experts: raw transaction</summary>
          <pre className="w-pre" data-testid="raw-tx">{JSON.stringify({ chainId: step.tx.chainId, from: step.material.from, to: step.tx.to, value: step.tx.value.toString(), data: step.tx.data }, null, 2)}</pre>
        </details>
        <p className="w-fresh">
          Contract: <ExtLink href={explorerAddressUrl(CHAIN, step.tx.to) ?? '#'}>{shortHex(step.tx.to, 6)}</ExtLink>
        </p>
      </div>
    </div>
  );
}
