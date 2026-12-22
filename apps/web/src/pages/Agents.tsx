/**
 * Agent wallets (/agents): the owner's side of Omega agent wallets (docs/agents/agent-wallets.md). The connected wallet
 * creates wallets that an AI agent operates within limits the contract enforces, and manages them: deposit, withdraw,
 * pause, limits, agents and recipients. Robinhood Chain (4663), Base (8453) and Arbitrum One (42161), Mainnet environment only. Every
 * transaction is built by @omega/chain, simulated from the owner, carries an explicit gas limit, passes the write gate
 * (agentWalletTxRule) and is signed in the owner's own wallet. The agent's key never touches this page.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { BASE, ROBINHOOD, formatUnits, networkByChainId } from '@omega/domain';
import { VIEW_NETWORK, isRemoteView, type NetworkView, type RemoteView } from '../flows/multichain.ts';
import { Address as AddressView, Button, EmptyState, Field, Tabs, useFeedback } from '@omega/design';
import {
  AGENT_ETH_ASSET,
  AGENT_PERIOD_HOURS,
  AgentWalletError,
  agentExpectedOutflow,
  agentWalletCreateFactory,
  agentWalletFactory,
  agentWalletFactoryV2,
  buildAgentDepositTx,
  buildAgentOwnerTx,
  buildCreateAgentWalletTx,
  capRemainingText,
  describeAgentCall,
  parseAgentAddress,
  parseAgentAmount,
  periodText,
  planAgentWallet,
  type AgentAssetInfo,
  type AgentOwnerAction,
  type AgentOwnerTx,
  type AgentProposal,
  type AgentWalletPlan,
} from '@omega/chain';
import { getAddress, type Address } from 'viem';
import { PageHeader, Section, Note, ExtLink } from '../app/ui.tsx';
import { useJobs, useView } from '../app/hooks.ts';
import { useStore } from '../lib/store.ts';
import { useQuery } from '../data/queryCache.ts';
import { apiClient, readClient } from '../data/clients.ts';
import { openReview } from '../flows/execute.ts';
import { jobs } from '../jobs/jobStore.ts';
import { txMaterial } from '../flows/vault.ts';
import { openConnectWallet } from '../state/walletPanel.ts';
import { AutoSend, SENT_STATES } from '../components/AutoSend.tsx';
import { NetworkSwitch, multichainOffered, useNetworkView } from '../components/Networks.tsx';
import { agentWalletsOpen } from '../flows/writeGate.ts';
import { AGENT_DOCS_URL, agentAssets, agentWalletRisk, agentNotePools, agentNoteViews, agentWalletHintsStore, assetOf, checkAddedWallet, droppableAgentNote, forgetAgentWallet, knownAgentWalletBlock, knownAgentWallets, knownAgentWalletsStore, makeAgentNotes, mcpSnippet, ownerAgentWallets, pendingAgentProposals, predictAgentWallet, prepareOwnerTx, readAgentWalletView, rememberAgentWallet, rememberRequestTx, requestTxsOf, uncappedBalances, withAgentNotes, withoutAgentNotes, type AgentNoteView, type AgentWalletIndex, type AgentWalletView } from '../flows/agentWallets.ts';
import { loadNoteVault, noteVaultStore, updateNotes } from '../privacy/noteVault.ts';
import type { BuiltTx } from '../flows/swap.ts';
import './agents.css';

/** Omega's index, asked only when the network refuses an event search (a hint: every entry is checked on chain). */
const agentIndex: AgentWalletIndex = {
  walletsOf: async (chainId, owner) => (await apiClient().agentWalletsOf(chainId, owner)).items.map((i) => ({ wallet: getAddress(i.wallet), blockNumber: i.blockNumber })),
  requestTxs: async (chainId, wallet) => (await apiClient().agentWalletProposals(chainId, wallet, { limit: 64 })).items.map((i) => i.txHash),
};

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const same = (a: string | undefined | null, b: string | undefined | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const netName = (chainId: number) => (chainId === BASE.chainId ? BASE.name : (networkByChainId(chainId) && !networkByChainId(chainId)!.home ? networkByChainId(chainId)!.name : ROBINHOOD.name));
const dateOf = (t: bigint) => new Date(Number(t) * 1000).toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' });
const PERIODS: readonly { hours: number; label: string }[] = [
  { hours: 1, label: 'Hour' },
  { hours: 24, label: 'Day' },
  { hours: 24 * 7, label: 'Week' },
  { hours: 24 * 30, label: '30 days' },
];

export default function Agents() {
  const view = useNetworkView();
  const v = useView();
  // The next networks (Arbitrum One, OP Mainnet, Ethereum) join once an agent wallet factory is in their deployments file.
  const next = (Object.keys(VIEW_NETWORK) as RemoteView[]).filter((x) => x !== 'base' && agentWalletsOpen(VIEW_NETWORK[x].chainId));
  const views: NetworkView[] = ['robinhood', 'base', ...next];
  const chainId = view === 'base' ? BASE.chainId : isRemoteView(view) && next.includes(view) ? VIEW_NETWORK[view].chainId : ROBINHOOD.chainId;
  const pick = multichainOffered() ? <NetworkSwitch views={views} value={views.includes(view) ? view : 'robinhood'} label="Network for agent wallets" /> : null;
  return (
    <div className="w-page" data-testid="agents-page" data-chain={chainId} {...(agentWalletFactory(chainId) ? { 'data-agent-factory': agentWalletFactory(chainId)!.toLowerCase() } : {})} {...(agentWalletFactoryV2(chainId) ? { 'data-agent-factory-v2': agentWalletFactoryV2(chainId)!.toLowerCase() } : {})}>
      {pick}
      <PageHeader
        kicker={`Protect · Agents · ${netName(chainId)}`}
        title="Agent wallets"
        lede="Give an AI agent its own wallet, with spending limits you set. The limits are enforced on chain. You can withdraw, pause or remove the agent at any time."
      />
      {v.env !== 'mainnet' ? (
        <Note k="Mainnet only" tone="warn" testId="agents-env">
          Agent wallets live on Robinhood Chain and Base mainnet. Switch the environment to Mainnet in Settings to use them.
        </Note>
      ) : !agentWalletsOpen(chainId) ? (
        <Note k="Launching soon" testId="agents-soon">
          Agent wallets open on {netName(chainId)} once Omega’s agent wallet factory is deployed there.
        </Note>
      ) : !v.account || v.accountSource !== 'wallet' ? (
        <EmptyState title="Connect your wallet" body="Your wallet owns the agent wallets you create. Connect it to see and manage them." action={<Button variant="ink" arrow onClick={openConnectWallet}>Connect wallet</Button>} />
      ) : (
        <AgentsHome key={`${chainId}:${v.account}`} chainId={chainId} owner={getAddress(v.account)} />
      )}
      <HowItWorks />
    </div>
  );
}

function HowItWorks() {
  return (
    <Section title="How it works">
      <ul className="ag-how">
        <li><b>Your agent gets a key, you keep the money.</b> The agent signs with its own key, created on its machine by the Omega MCP server. It never sees your wallet.</li>
        <li><b>Limits per transaction and per period.</b> The wallet checks every agent transaction against them. Assets without a limit can’t be moved by the agent at all.</li>
        <li><b>Only Omega’s swap, bridge and send contracts.</b> Swapped tokens always come back to the wallet. Payments and bridges go only to recipients you allow.</li>
        <li><b>Rolling limits and requests (v2 wallets).</b> A limit holds for any stretch of time as long as the period, and above it the agent can only ask: nothing moves until you approve the request here.</li>
        <li><b>You stay in charge.</b> Withdraw, pause, change limits or remove the agent whenever you want. The agent key also expires on the date you pick.</li>
      </ul>
      <p className="w-fresh">
        For developers: <ExtLink href={AGENT_DOCS_URL}>Agent wallets and the MCP server</ExtLink>.
      </p>
    </Section>
  );
}

// ------------------------------------------------------------------------------------------------ sending one owner transaction
type Prepared = BuiltTx & { description: string; gasEstimate: bigint };

/**
 * Prepare → plain-words preview → sign in the owner's wallet. One at a time per panel. `onConfirmed` runs once the
 * network confirms.
 */
function useOwnerSend(chainId: number, owner: Address, agentWallet: string | undefined, onConfirmed: (tx: Prepared) => void) {
  const v = useView();
  const all = useJobs();
  const [prepared, setPrepared] = useState<Prepared | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [job, setJob] = useState<{ id: string; tx: Prepared } | null>(null);
  const st = job ? all.find((j) => j.job.id === job.id)?.job.state : undefined;
  const confirmed = st === 'confirming' || st === 'finalized';
  useEffect(() => {
    if (!confirmed || !job) return;
    onConfirmed(job.tx);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [confirmed]);

  const prepare = async (build: () => AgentOwnerTx) => {
    setErr(null);
    setPrepared(null);
    setJob(null);
    setBusy(true);
    try {
      setPrepared(await prepareOwnerTx(readClient(chainId).client, owner, build()));
    } catch (e) {
      setErr(e instanceof AgentWalletError ? e.message : ((e as { shortMessage?: string }).shortMessage ?? (e as Error).message ?? 'Something went wrong.'));
    } finally {
      setBusy(false);
    }
  };
  const sign = async () => {
    if (!prepared) return;
    setErr(null);
    try {
      const material = txMaterial(owner.toLowerCase() as `0x${string}`, prepared);
      const block = await readClient(chainId).client.getBlockNumber();
      const rec = openReview(jobs(), { kind: 'agent_wallet', material, meta: { title: prepared.description.slice(0, 140), route: '/agents', summary: prepared.description.slice(0, 300), environment: v.env }, simulatedAtBlock: block });
      setJob({ id: rec.job.id, tx: prepared });
      setPrepared(null);
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  const reset = () => (setPrepared(null), setJob(null), setErr(null));

  const panel = (
    <div className="w-stack" aria-live="polite">
      {err ? <Note k="Not sent" tone="warn" testId="agent-error">{err}</Note> : null}
      {prepared ? (
        <div className="ag-preview" data-testid="agent-preview">
          <p className="om-micro">You are about to</p>
          <p className="ag-preview__what">{prepared.description}.</p>
          <p className="w-fresh">
            On {netName(chainId)} from your wallet {short(owner)}. {prepared.value > 0n && prepared.data === '0x' ? `Sends ${formatUnits(prepared.value, 18)} ETH. ` : 'Sends no ETH. '}Network fee: gas limit {prepared.gas?.toString()}.
          </p>
          <div className="w-row">
            <Button variant="ink" arrow onClick={() => void sign()} data-testid="agent-sign">
              Sign in wallet
            </Button>
            <Button variant="quiet" onClick={reset}>
              Cancel
            </Button>
          </div>
        </div>
      ) : null}
      {job ? (
        <div className="w-stack" data-testid="agent-sending" data-state={st ?? 'review'}>
          {st && SENT_STATES.has(st) ? (
            <p className="w-fresh" role="status">{confirmed ? 'Done. Confirmed by the network.' : 'Sent. Waiting for the network…'}</p>
          ) : st === 'failed' || st === 'dropped' ? (
            <Note k="Did not go through" tone="warn">It failed on the network. Nothing else was sent.</Note>
          ) : null}
          {st === 'review' ? <AutoSend key={job.id} jobId={job.id} kind="agent_wallet" step={{ tx: job.tx, material: txMaterial(owner.toLowerCase() as `0x${string}`, job.tx), checks: [] }} {...(agentWallet ? { agentWallet } : {})} onStopped={(m) => (setJob(null), setErr(m))} /> : null}
        </div>
      ) : null}
    </div>
  );
  const ended = confirmed || st === 'failed' || st === 'dropped';
  return { prepare, panel, busy, idle: !prepared && (!job || ended) };
}

// ------------------------------------------------------------------------------------------------ the owner's wallets
function AgentsHome({ chainId, owner }: { chainId: number; owner: Address }) {
  const known = useStore(knownAgentWalletsStore);
  const mine = knownAgentWallets(known, chainId, owner);
  const list = useQuery(`agents:list:${chainId}:${owner.toLowerCase()}:${mine.join(',')}`, async () => {
    const rc = readClient(chainId);
    return { data: await ownerAgentWallets(rc.client, chainId, owner, mine, agentIndex), source: rc.provider };
  }, { refetchMs: 60_000, maxAgeMs: 30_000, timeoutMs: 30_000 });
  const [creating, setCreating] = useState(false);
  const wallets = list.data?.wallets ?? [];
  return (
    <>
      <div className="w-row">
        <Button variant="ink" arrow onClick={() => setCreating(true)} disabled={creating} data-testid="agent-create-open">
          Create agent wallet
        </Button>
      </div>
      {creating ? (
        <CreateAgentWallet
          chainId={chainId}
          owner={owner}
          onClose={() => setCreating(false)}
          onCreated={(w, fromBlock) => {
            rememberAgentWallet(chainId, owner, w, Date.now(), fromBlock);
            list.refetch();
          }}
        />
      ) : null}
      <Section title={`Your agent wallets on ${netName(chainId)}`}>
        {list.data?.searchError ? (
          <Note k="Partial list" testId="agents-search-error">
            {netName(chainId)} did not answer the search for your wallets, so only the ones made or added in this browser are shown. Add one by its address below.
          </Note>
        ) : null}
        {list.status === 'loading' && !list.data ? (
          <p className="w-fresh" role="status">Looking for your agent wallets…</p>
        ) : list.error && !list.data ? (
          <Note k="Could not read" tone="warn">Could not reach {netName(chainId)}: {list.error}</Note>
        ) : wallets.length === 0 ? (
          <EmptyState title="No agent wallet yet" body="Create one, then give its address to your agent." />
        ) : (
          <div className="w-stack" data-testid="agent-wallets">
            {wallets.map((w) => (
              <AgentWalletCard key={w} chainId={chainId} owner={owner} wallet={w} onForget={mine.some((x) => same(x, w)) ? () => forgetAgentWallet(chainId, owner, w) : undefined} />
            ))}
          </div>
        )}
        <AddExisting chainId={chainId} owner={owner} onAdded={() => list.refetch()} />
      </Section>
    </>
  );
}

function AddExisting({ chainId, owner, onAdded }: { chainId: number; owner: Address; onAdded: () => void }) {
  const [open, setOpen] = useState(false);
  const [addr, setAddr] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!open) {
    return (
      <button type="button" className="w-textlink" onClick={() => setOpen(true)} data-testid="agent-add-open">
        Add an agent wallet by its address
      </button>
    );
  }
  const add = async () => {
    setErr(null);
    setBusy(true);
    try {
      const w = parseAgentAddress(addr, 'Wallet address');
      await checkAddedWallet(readClient(chainId).client, chainId, w, owner);
      rememberAgentWallet(chainId, owner, w);
      setAddr('');
      setOpen(false);
      onAdded();
    } catch (e) {
      setErr((e as Error).message.split('\n')[0] ?? 'Could not add it.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="w-stack ag-add" onSubmit={(e) => (e.preventDefault(), void add())}>
      <Field label="Agent wallet address" error={err ?? undefined}>
        {(c) => <input {...c} className="om-input" value={addr} onChange={(e) => setAddr(e.target.value)} placeholder="0x…" autoComplete="off" spellCheck={false} data-testid="agent-add-address" />}
      </Field>
      <div className="w-row">
        <Button type="submit" variant="outline" busy={busy}>
          Add
        </Button>
        <Button variant="quiet" onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

// ------------------------------------------------------------------------------------------------ create
interface CapRow {
  perTx: string;
  perPeriod: string;
}

function CreateAgentWallet({ chainId, owner, onClose, onCreated }: { chainId: number; owner: Address; onClose: () => void; onCreated: (wallet: Address, fromBlock: bigint) => void }) {
  const assets = agentAssets(chainId);
  const [agent, setAgent] = useState('');
  const [periodHours, setPeriodHours] = useState(24);
  const [days, setDays] = useState('30');
  const [caps, setCaps] = useState<Record<string, CapRow>>({});
  const [recipients, setRecipients] = useState<string>(owner);
  const [plan, setPlan] = useState<(AgentWalletPlan & { predicted: Address; fromBlock: bigint }) | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [created, setCreated] = useState<Address | null>(null);
  const made = agentWalletCreateFactory(chainId)!;
  const factory = made.factory;
  const send = useOwnerSend(chainId, owner, undefined, () => {
    if (!plan) return;
    setCreated(plan.predicted);
    onCreated(plan.predicted, plan.fromBlock);
  });
  const setCap = (a: string, k: keyof CapRow, val: string) => (setPlan(null), setCaps((c) => ({ ...c, [a]: { perTx: c[a]?.perTx ?? '', perPeriod: c[a]?.perPeriod ?? '', [k]: val } })));

  const preview = async () => {
    setErr(null);
    setPlan(null);
    setChecking(true);
    try {
      const rc = readClient(chainId);
      const head = await rc.client.getBlock();
      const now = head.timestamp;
      const p = planAgentWallet({
        chainId,
        owner,
        agent,
        agentValidDays: Number(days),
        periodHours,
        caps: assets.map((asset) => ({ asset, perTx: caps[asset.address]?.perTx ?? '', perPeriod: caps[asset.address]?.perPeriod ?? '' })),
        recipients: recipients.split(/[\s,]+/).filter(Boolean),
        now,
        version: made.version,
      });
      const code = await rc.client.getCode({ address: p.agent });
      if (code && code !== '0x') throw new AgentWalletError('Agent address: this is a contract. Use the address of the agent’s own key (omega_agent_key_create gives it).');
      const predicted = await predictAgentWallet(rc.client, factory, p);
      // The wallet is created in a later block than this one: requests are searched from here on.
      setPlan({ ...p, predicted, fromBlock: (head.number ?? 0n) + 1n });
    } catch (e) {
      setErr(e instanceof AgentWalletError ? e.message : ((e as { shortMessage?: string }).shortMessage ?? (e as Error).message));
    } finally {
      setChecking(false);
    }
  };

  if (created) {
    return (
      <Section title="Agent wallet created">
        <div className="w-stack" data-testid="agent-created" data-wallet={created.toLowerCase()}>
          <p>
            Your agent wallet is <AddressView address={created} full />. Deposit into it below, then give the address to your agent.
          </p>
          <McpSnippet chainId={chainId} wallet={created} version={made.version} />
          <div>
            <Button variant="outline" onClick={onClose}>
              Close
            </Button>
          </div>
        </div>
      </Section>
    );
  }

  return (
    <Section title="New agent wallet">
      <form className="w-stack ag-form" data-testid="agent-create" onSubmit={(e) => (e.preventDefault(), void preview())}>
        <Field label="Agent address" hint="The address of your agent’s own key. With the Omega MCP server, omega_agent_key_create makes the key on the agent’s machine and shows only this address.">
          {(c) => <input {...c} className="om-input" value={agent} onChange={(e) => (setPlan(null), setAgent(e.target.value))} placeholder="0x…" autoComplete="off" spellCheck={false} data-testid="agent-address" />}
        </Field>
        <div className="w-stack">
          <p className="om-micro">Limits</p>
          <div className="w-seg" role="group" aria-label="Limit period">
            {PERIODS.map((p) => (
              <button key={p.hours} type="button" aria-pressed={periodHours === p.hours} onClick={() => (setPlan(null), setPeriodHours(p.hours))} data-period={p.hours}>
                {p.label}
              </button>
            ))}
          </div>
          <p className="w-fresh">Leave an asset empty and the agent can’t move it. The agent pays its own network fees from its key.</p>
          <div className="w-table-wrap">
            <table className="w-table ag-caps">
              <thead>
                <tr>
                  <th>Asset</th>
                  <th>Most in one transaction</th>
                  <th>Most per {periodText(periodHours * 3600)}</th>
                </tr>
              </thead>
              <tbody>
                {assets.map((a) => (
                  <tr key={a.address} data-asset={a.symbol}>
                    <td>
                      <b>{a.symbol}</b>
                    </td>
                    <td>
                      <input className="om-input" inputMode="decimal" aria-label={`${a.symbol} most in one transaction`} value={caps[a.address]?.perTx ?? ''} onChange={(e) => setCap(a.address, 'perTx', e.target.value)} placeholder="0" data-testid={`cap-${a.symbol}-tx`} />
                    </td>
                    <td>
                      <input className="om-input" inputMode="decimal" aria-label={`${a.symbol} most per period`} value={caps[a.address]?.perPeriod ?? ''} onChange={(e) => setCap(a.address, 'perPeriod', e.target.value)} placeholder="0" data-testid={`cap-${a.symbol}-period`} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
        <Field label="Agent key works for (days)" hint="After this the agent can do nothing until you extend it.">
          {(c) => <input {...c} className="om-input" inputMode="numeric" value={days} onChange={(e) => (setPlan(null), setDays(e.target.value))} data-testid="agent-days" />}
        </Field>
        <Field label="Who the agent may pay or bridge to" hint="One address per line. Your own wallet is there by default.">
          {(c) => <textarea {...c} className="om-input" rows={3} value={recipients} onChange={(e) => (setPlan(null), setRecipients(e.target.value))} spellCheck={false} data-testid="agent-recipients" />}
        </Field>
        {err ? <Note k="Check this" tone="warn" testId="agent-create-error">{err}</Note> : null}
        {!plan ? (
          <div className="w-row">
            <Button type="submit" variant="ink" arrow busy={checking} data-testid="agent-preview-open">
              Preview
            </Button>
            <Button variant="quiet" onClick={onClose}>
              Cancel
            </Button>
          </div>
        ) : null}
      </form>
      {plan ? (
        <div className="w-stack ag-plan" data-testid="agent-plan" data-predicted={plan.predicted.toLowerCase()} data-version={plan.version}>
          <p className="om-micro">In plain words</p>
          <ul className="ag-how">
            {plan.summary.map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
          <p className="w-fresh">
            The wallet’s address will be <AddressView address={plan.predicted} full />. You own it from the first block.
          </p>
          {send.idle ? (
            <div className="w-row">
              <Button variant="ink" arrow busy={send.busy} onClick={() => void send.prepare(() => buildCreateAgentWalletTx(factory, plan))} data-testid="agent-create-submit">
                Create in your wallet
              </Button>
              <Button variant="quiet" onClick={() => setPlan(null)}>
                Change
              </Button>
            </div>
          ) : null}
          {send.panel}
        </div>
      ) : null}
    </Section>
  );
}

// ------------------------------------------------------------------------------------------------ one wallet
type Tab = 'deposit' | 'withdraw' | 'limits' | 'agents' | 'recipients' | 'privacy' | 'connect';

function AgentWalletCard({ chainId, owner, wallet, onForget }: { chainId: number; owner: Address; wallet: Address; onForget?: (() => void) | undefined }) {
  const q = useQuery(`agents:wallet:${chainId}:${wallet.toLowerCase()}`, async () => {
    const rc = readClient(chainId);
    const s = await readAgentWalletView(rc.client, chainId, wallet);
    const extra = await uncappedBalances(rc.client, s);
    return { data: { s, extra }, source: rc.provider };
  }, { refetchMs: 20_000, maxAgeMs: 5_000, timeoutMs: 20_000 });
  // Who created it and what is unsafe in its policy: read once per policy change (security review 2026-12).
  const risk = useQuery(`agents:risk:${chainId}:${wallet.toLowerCase()}:${q.data?.s.policyNonce ?? 'x'}`, async () => {
    const rc = readClient(chainId);
    const s0 = q.data?.s ?? (await readAgentWalletView(rc.client, chainId, wallet));
    return { data: await agentWalletRisk(rc.client, chainId, s0), source: rc.provider };
  }, { maxAgeMs: 600_000, timeoutMs: 60_000 });
  const [ack, setAck] = useState(false);
  const [tab, setTab] = useState<Tab>('deposit');
  const s = q.data?.s;
  const mine = !!s && same(s.owner, owner);
  const send = useOwnerSend(chainId, owner, wallet, () => q.refetch());
  if (!s) {
    return (
      <div className="ag-card" data-testid="agent-wallet" data-wallet={wallet.toLowerCase()} data-state="loading">
        <p className="ag-card__addr"><AddressView address={wallet} /></p>
        <p className="w-fresh" role="status">{q.error ? `Could not read it: ${q.error}` : 'Reading the wallet…'}</p>
        {q.error && onForget ? (
          <Button variant="quiet" size="sm" onClick={onForget}>
            Remove from this list
          </Button>
        ) : null}
      </div>
    );
  }
  const act = (a: AgentOwnerAction) => void send.prepare(() => buildAgentOwnerTx(chainId, wallet, a));
  const warnings = risk.data?.warnings ?? [];
  // Funding and approving wait for the owner to confirm they know this wallet's agents and recipients.
  const held = warnings.length > 0 && !ack;
  const tabs = [
    { id: 'deposit', label: 'Deposit' },
    { id: 'withdraw', label: 'Withdraw' },
    { id: 'limits', label: 'Limits' },
    { id: 'agents', label: 'Agents' },
    { id: 'recipients', label: 'Recipients' },
    ...(s.version === 2 ? [{ id: 'privacy', label: 'Privacy notes' }] : []),
    { id: 'connect', label: 'Connect agent' },
  ];
  return (
    <article className="ag-card" data-testid="agent-wallet" data-wallet={wallet.toLowerCase()} data-state={s.paused ? 'paused' : 'active'} data-nonce={s.policyNonce.toString()} data-version={s.version}>
      <header className="ag-card__head">
        <div>
          <p className="om-micro">Agent wallet{s.version === 2 ? ' v2' : ''} · {netName(chainId)}</p>
          <p className="ag-card__addr"><AddressView address={wallet} full /></p>
        </div>
        <div className="w-row">
          <span className={`ag-status ${s.paused ? 'is-paused' : 'is-active'}`} data-testid="agent-status">{s.paused ? 'Paused' : 'Active'}</span>
          {mine ? (
            <Button variant="outline" size="sm" disabled={!send.idle} onClick={() => act({ kind: s.paused ? 'unpause' : 'pause' })} data-testid={s.paused ? 'agent-unpause' : 'agent-pause'}>
              {s.paused ? 'Unpause' : 'Pause'}
            </Button>
          ) : null}
        </div>
      </header>
      {!mine ? <Note k="Not yours" tone="warn">This wallet belongs to {s.owner}. Connect that wallet to manage it.</Note> : null}
      {s.fromFactory === false ? <Note k="Not from Omega" tone="warn">This address was not made by Omega’s agent wallet factory.</Note> : null}
      {warnings.length ? (
        <Note k="Check before funding" tone="warn" testId="agent-wallet-warning">
          <span className="w-stack">
            {warnings.map((w, k) => (
              <span key={k}>{w}</span>
            ))}
            <span>
              Agents: {s.agents.map((a) => a.agent).join(', ') || 'none'}. Recipients: {s.recipients.map((r) => (same(r, s.owner) ? `${r} (you)` : r)).join(', ') || 'none'}.
            </span>
            {mine ? (
              <label className="w-check">
                <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} data-testid="agent-wallet-ack" />
                <span>I know every agent key and recipient of this wallet. Let me deposit and approve requests.</span>
              </label>
            ) : null}
          </span>
        </Note>
      ) : null}
      <Balances s={s} extra={q.data!.extra} />
      {s.version === 2 ? <Proposals chainId={chainId} s={s} mine={mine} disabled={!send.idle} approveHeld={held} onSend={act} /> : null}
      {send.panel}
      {mine ? (
        <Tabs label="Agent wallet actions" items={tabs} value={tab} onChange={(x) => setTab(x as Tab)} numbered={false} className="ag-tabs">
          <div hidden={tab !== 'deposit'}><DepositPanel chainId={chainId} s={s} disabled={!send.idle || held} onSend={(asset, amount) => void send.prepare(() => buildAgentDepositTx(chainId, wallet, asset, amount))} /></div>
          <div hidden={tab !== 'withdraw'}><WithdrawPanel s={s} owner={owner} extra={q.data!.extra} disabled={!send.idle} onSend={act} /></div>
          <div hidden={tab !== 'limits'}><LimitsPanel s={s} disabled={!send.idle} onSend={act} /></div>
          <div hidden={tab !== 'agents'}><AgentsPanel s={s} disabled={!send.idle} onSend={act} /></div>
          <div hidden={tab !== 'recipients'}><RecipientsPanel s={s} owner={owner} disabled={!send.idle} onSend={act} /></div>
          {s.version === 2 ? <div hidden={tab !== 'privacy'}><NotesPanel chainId={chainId} s={s} disabled={!send.idle} onSend={act} /></div> : null}
          <div hidden={tab !== 'connect'}><McpSnippet chainId={chainId} wallet={wallet} version={s.version} /></div>
        </Tabs>
      ) : null}
    </article>
  );
}

function Balances({ s, extra }: { s: AgentWalletView; extra: { asset: AgentAssetInfo; balance: bigint }[] }) {
  return (
    <div className="w-table-wrap">
      {s.version === 2 ? <p className="w-fresh" data-testid="agent-rolling">Rolling limits: in any stretch of time as long as the period, the agent never moves more than the limit. Each spend counts until about a twelfth of a period after the period ends.</p> : null}
      <table className="w-table" data-testid="agent-caps">
        <thead>
          <tr>
            <th>Asset</th>
            <th className="num">Balance</th>
            <th className="num">Per transaction</th>
            <th className="num">Per period</th>
            <th className="num">Left now</th>
          </tr>
        </thead>
        <tbody>
          {s.caps.map((c) => {
            const a = assetOf(s, c.asset);
            const r = capRemainingText(c, a, s.now, s.version);
            const capped = c.perPeriod > 0n;
            return (
              <tr key={c.asset} data-asset={a.symbol} data-per-tx={c.perTx.toString()} data-per-period={c.perPeriod.toString()} data-balance={c.balance.toString()} data-left={c.remainingInWindow.toString()} data-counted={c.spent.toString()}>
                <td><b>{a.symbol}</b></td>
                <td className="num">{formatUnits(c.balance, a.decimals)}</td>
                <td className="num">{capped ? formatUnits(c.perTx, a.decimals) : '—'}</td>
                <td className="num">{capped ? `${formatUnits(c.perPeriod, a.decimals)} / ${periodText(c.period)}` : '—'}</td>
                <td className="num">
                  {r.left}
                  {r.resets ? <span className="w-fresh"> · {s.version === 2 ? 'more frees up' : 'resets'} {new Date(r.resets).toLocaleString()}</span> : null}
                  {s.version === 2 && c.spent > 0n ? <span className="w-fresh"> · {formatUnits(c.spent, a.decimals)} counted now</span> : null}
                </td>
              </tr>
            );
          })}
          {extra.map((x) => (
            <tr key={x.asset.address} data-asset={x.asset.symbol} data-balance={x.balance.toString()}>
              <td><b>{x.asset.symbol}</b></td>
              <td className="num">{formatUnits(x.balance, x.asset.decimals)}</td>
              <td className="num" colSpan={3}>No limit set: the agent can’t move it</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function AssetPick({ assets, value, onChange, label }: { assets: AgentAssetInfo[]; value: string; onChange: (a: string) => void; label: string }) {
  return (
    <div className="w-seg" role="group" aria-label={label}>
      {assets.map((a) => (
        <button key={a.address} type="button" aria-pressed={same(value, a.address)} onClick={() => onChange(a.address)} data-asset={a.symbol}>
          {a.symbol}
        </button>
      ))}
    </div>
  );
}

function amountOrError(text: string, a: AgentAssetInfo, field: string): bigint | string {
  try {
    return parseAgentAmount(text, a.decimals, field);
  } catch (e) {
    return (e as Error).message;
  }
}

function DepositPanel({ chainId, s, disabled, onSend }: { chainId: number; s: AgentWalletView; disabled: boolean; onSend: (asset: AgentAssetInfo, amount: bigint) => void }) {
  const assets = agentAssets(chainId);
  const [asset, setAsset] = useState<string>(AGENT_ETH_ASSET);
  const [amount, setAmount] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const a = assetOf({ assets }, asset);
  const capped = s.caps.some((c) => same(c.asset, a.address) && c.perPeriod > 0n);
  return (
    <form className="w-stack" onSubmit={(e) => {
      e.preventDefault();
      const v = amountOrError(amount, a, 'Amount');
      if (typeof v === 'string') return setErr(v);
      setErr(null);
      onSend(a, v);
    }}>
      <p className="w-fresh">From your wallet into the agent wallet. Anyone can send to it; only you can take money out.</p>
      <AssetPick assets={assets} value={asset} onChange={setAsset} label="Asset to deposit" />
      <Field label={`Amount (${a.symbol})`} error={err ?? undefined}>
        {(c) => <input {...c} className="om-input" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.0" data-testid="agent-deposit-amount" />}
      </Field>
      {!capped ? <p className="w-fresh">{a.symbol} has no limit on this wallet, so the agent can’t use it until you set one.</p> : null}
      <div>
        <Button type="submit" variant="ink" disabled={disabled} data-testid="agent-deposit">
          Deposit
        </Button>
      </div>
    </form>
  );
}

function WithdrawPanel({ s, owner, extra, disabled, onSend }: { s: AgentWalletView; owner: Address; extra: { asset: AgentAssetInfo; balance: bigint }[]; disabled: boolean; onSend: (a: AgentOwnerAction) => void }) {
  const held = [...s.caps.filter((c) => c.balance > 0n).map((c) => ({ asset: assetOf(s, c.asset), balance: c.balance })), ...extra];
  const [asset, setAsset] = useState<string>(held[0]?.asset.address ?? AGENT_ETH_ASSET);
  const [amount, setAmount] = useState('');
  const [to, setTo] = useState<string>(owner);
  const [err, setErr] = useState<string | null>(null);
  if (!held.length) return <p className="w-fresh">Nothing to withdraw yet.</p>;
  const h = held.find((x) => same(x.asset.address, asset)) ?? held[0]!;
  return (
    <form className="w-stack" onSubmit={(e) => {
      e.preventDefault();
      const v = amount.trim().toLowerCase() === 'all' ? h.balance : amountOrError(amount, h.asset, 'Amount');
      if (typeof v === 'string') return setErr(v);
      if (v > h.balance) return setErr(`The wallet holds ${formatUnits(h.balance, h.asset.decimals)} ${h.asset.symbol}.`);
      let dest: Address;
      try {
        dest = parseAgentAddress(to, 'To');
      } catch (x) {
        return setErr((x as Error).message);
      }
      setErr(null);
      onSend({ kind: 'withdraw', asset: h.asset, to: dest, amount: v });
    }}>
      <p className="w-fresh">Works at any time, also while the wallet is paused. No limits apply to you.</p>
      <AssetPick assets={held.map((x) => x.asset)} value={h.asset.address} onChange={setAsset} label="Asset to withdraw" />
      <Field label={`Amount (${h.asset.symbol})`} aside={<button type="button" className="w-textlink" onClick={() => setAmount(formatUnits(h.balance, h.asset.decimals))}>All: {formatUnits(h.balance, h.asset.decimals)}</button>} error={err ?? undefined}>
        {(c) => <input {...c} className="om-input" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.0" data-testid="agent-withdraw-amount" />}
      </Field>
      <Field label="To">
        {(c) => <input {...c} className="om-input" value={to} onChange={(e) => setTo(e.target.value)} spellCheck={false} data-testid="agent-withdraw-to" />}
      </Field>
      <div>
        <Button type="submit" variant="ink" disabled={disabled} data-testid="agent-withdraw">
          Withdraw
        </Button>
      </div>
    </form>
  );
}

function LimitsPanel({ s, disabled, onSend }: { s: AgentWalletView; disabled: boolean; onSend: (a: AgentOwnerAction) => void }) {
  const [asset, setAsset] = useState<string>(AGENT_ETH_ASSET);
  const cur = s.caps.find((c) => same(c.asset, asset));
  const a = assetOf(s, asset);
  const [perTx, setPerTx] = useState('');
  const [perPeriod, setPerPeriod] = useState('');
  const [hours, setHours] = useState(24);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    setPerTx(cur && cur.perPeriod > 0n ? formatUnits(cur.perTx, a.decimals) : '');
    setPerPeriod(cur && cur.perPeriod > 0n ? formatUnits(cur.perPeriod, a.decimals) : '');
    setHours(cur && cur.period > 0 ? cur.period / 3600 : 24);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asset, s.policyNonce]);
  const submit = () => {
    const t = amountOrError(perTx || '0', a, 'Most in one transaction');
    const p = amountOrError(perPeriod || '0', a, 'Most per period');
    if (typeof t === 'string') return setErr(t);
    if (typeof p === 'string') return setErr(p);
    if (t > p) return setErr('The amount per transaction is above the amount per period.');
    if (hours < AGENT_PERIOD_HOURS.min || hours > AGENT_PERIOD_HOURS.max) return setErr('The period must be from 1 hour to 1 year.');
    setErr(null);
    onSend({ kind: 'setCap', asset: a, perTx: t, perPeriod: p, period: Math.round(hours * 3600) });
  };
  return (
    <form className="w-stack" onSubmit={(e) => (e.preventDefault(), submit())}>
      <p className="w-fresh">Changing a limit takes effect for the agent’s next transaction. Spending already counted this period stays counted.</p>
      <AssetPick assets={s.assets} value={asset} onChange={setAsset} label="Asset" />
      <div className="w-seg" role="group" aria-label="Limit period">
        {PERIODS.map((p) => (
          <button key={p.hours} type="button" aria-pressed={hours === p.hours} onClick={() => setHours(p.hours)}>
            {p.label}
          </button>
        ))}
      </div>
      <div className="ag-pair">
        <Field label={`Most in one transaction (${a.symbol})`}>
          {(c) => <input {...c} className="om-input" inputMode="decimal" value={perTx} onChange={(e) => setPerTx(e.target.value)} placeholder="0" data-testid="agent-cap-tx" />}
        </Field>
        <Field label={`Most per ${periodText(hours * 3600)} (${a.symbol})`}>
          {(c) => <input {...c} className="om-input" inputMode="decimal" value={perPeriod} onChange={(e) => setPerPeriod(e.target.value)} placeholder="0" data-testid="agent-cap-period" />}
        </Field>
      </div>
      {err ? <Note k="Check this" tone="warn">{err}</Note> : null}
      <div className="w-row">
        <Button type="submit" variant="ink" disabled={disabled} data-testid="agent-cap-save">
          Save limit
        </Button>
        {cur && cur.perPeriod > 0n ? (
          <Button variant="outline" disabled={disabled} onClick={() => onSend({ kind: 'removeCap', asset: a })} data-testid="agent-cap-remove">
            Remove limit (agent can’t move {a.symbol})
          </Button>
        ) : null}
      </div>
    </form>
  );
}

function AgentsPanel({ s, disabled, onSend }: { s: AgentWalletView; disabled: boolean; onSend: (a: AgentOwnerAction) => void }) {
  const [agent, setAgent] = useState('');
  const [days, setDays] = useState('30');
  const [err, setErr] = useState<string | null>(null);
  const add = (who: string, d: string) => {
    try {
      const a = parseAgentAddress(who, 'Agent address');
      const n = Number(d);
      if (!Number.isFinite(n) || n <= 0 || n > 3650) throw new AgentWalletError('Days: more than 0 and at most 3650.');
      setErr(null);
      onSend({ kind: 'setAgent', agent: a, validUntil: s.now + BigInt(Math.round(n * 86400)) });
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  return (
    <div className="w-stack">
      {s.agents.length ? (
        <ul className="ag-list" data-testid="agent-agents">
          {s.agents.map((x) => (
            <li key={x.agent} data-agent={x.agent.toLowerCase()} data-active={String(x.validUntil >= s.now)}>
              <AddressView address={x.agent} />
              <span className="w-fresh">{x.validUntil >= s.now ? `works until ${dateOf(x.validUntil)}` : `expired ${dateOf(x.validUntil)}`}</span>
              <span className="w-row">
                <Button variant="quiet" size="sm" disabled={disabled} onClick={() => add(x.agent, days)}>
                  Extend {days} days
                </Button>
                <Button variant="outline" size="sm" disabled={disabled} onClick={() => onSend({ kind: 'revokeAgent', agent: x.agent })} data-testid="agent-revoke">
                  Remove
                </Button>
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="w-fresh">No agent can use this wallet now.</p>
      )}
      <form className="w-stack" onSubmit={(e) => (e.preventDefault(), add(agent, days))}>
        <div className="ag-pair">
          <Field label="Add an agent (address)">
            {(c) => <input {...c} className="om-input" value={agent} onChange={(e) => setAgent(e.target.value)} placeholder="0x…" spellCheck={false} data-testid="agent-add-agent" />}
          </Field>
          <Field label="Works for (days)">
            {(c) => <input {...c} className="om-input" inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value)} />}
          </Field>
        </div>
        {err ? <Note k="Check this" tone="warn">{err}</Note> : null}
        <div>
          <Button type="submit" variant="ink" disabled={disabled} data-testid="agent-add-agent-submit">
            Add agent
          </Button>
        </div>
      </form>
    </div>
  );
}

function RecipientsPanel({ s, owner, disabled, onSend }: { s: AgentWalletView; owner: Address; disabled: boolean; onSend: (a: AgentOwnerAction) => void }) {
  const [addr, setAddr] = useState('');
  const [err, setErr] = useState<string | null>(null);
  return (
    <div className="w-stack">
      <p className="w-fresh">The agent can pay or bridge only to these addresses. Swaps always pay back into the wallet.</p>
      {s.recipients.length ? (
        <ul className="ag-list" data-testid="agent-recipients-list">
          {s.recipients.map((r) => (
            <li key={r} data-recipient={r.toLowerCase()}>
              <AddressView address={r} />
              <span className="w-fresh">{same(r, owner) ? 'you' : ''}</span>
              <Button variant="outline" size="sm" disabled={disabled} onClick={() => onSend({ kind: 'setRecipient', recipient: r, allowed: false })} data-testid="agent-recipient-remove">
                Remove
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="w-fresh">No recipients: the agent can only swap inside the wallet.</p>
      )}
      <form className="w-stack" onSubmit={(e) => {
        e.preventDefault();
        try {
          const r = parseAgentAddress(addr, 'Recipient');
          setErr(null);
          onSend({ kind: 'setRecipient', recipient: r, allowed: true });
        } catch (x) {
          setErr((x as Error).message);
        }
      }}>
        <Field label="Add a recipient" error={err ?? undefined}>
          {(c) => <input {...c} className="om-input" value={addr} onChange={(e) => setAddr(e.target.value)} placeholder="0x…" spellCheck={false} data-testid="agent-recipient-add" />}
        </Field>
        <div>
          <Button type="submit" variant="ink" disabled={disabled} data-testid="agent-recipient-add-submit">
            Add recipient
          </Button>
        </div>
      </form>
    </div>
  );
}

function CopyBlock({ text, label, testId }: { text: string; label: string; testId: string }) {
  const { toast } = useFeedback();
  return (
    <div className="ag-code">
      <pre data-testid={testId}>{text}</pre>
      <Button variant="outline" size="sm" onClick={() => void navigator.clipboard?.writeText(text).then(() => toast({ title: 'Copied', body: label }), () => undefined)}>
        Copy
      </Button>
    </div>
  );
}

function McpSnippet({ chainId, wallet, version }: { chainId: number; wallet: string; version: 1 | 2 }): ReactNode {
  const { config, instruction } = mcpSnippet(chainId, wallet, version);
  return (
    <div className="w-stack" data-testid="agent-mcp">
      <p className="w-fresh">
        On the agent’s machine, add the Omega MCP server to your agent’s MCP settings. Replace the passphrase: it locks the agent’s key on that machine.
      </p>
      <CopyBlock text={config} label="MCP settings copied." testId="agent-mcp-config" />
      <p className="w-fresh">Then tell your agent:</p>
      <CopyBlock text={instruction} label="Instructions copied." testId="agent-mcp-instruction" />
      <p className="w-fresh">
        Full guide: <ExtLink href={AGENT_DOCS_URL}>Agent wallets for developers</ExtLink>.
      </p>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ v2: requests above the limits
function Proposals({ chainId, s, mine, disabled, approveHeld = false, onSend }: { chainId: number; s: AgentWalletView; mine: boolean; disabled: boolean; approveHeld?: boolean; onSend: (a: AgentOwnerAction) => void }) {
  const created = knownAgentWalletBlock(useStore(knownAgentWalletsStore), chainId, s.wallet);
  const txs = requestTxsOf(useStore(agentWalletHintsStore), chainId, s.wallet);
  const [lookup, setLookup] = useState('');
  const [lookupErr, setLookupErr] = useState<string | null>(null);
  const q = useQuery(`agents:proposals:${chainId}:${s.wallet.toLowerCase()}:${s.policyNonce}:${(s.proposalCount ?? 0n).toString()}:${txs.join(',')}`, async () => {
    const rc = readClient(chainId);
    return { data: await pendingAgentProposals(rc.client, chainId, s.wallet, s.proposalCount, created, txs, agentIndex), source: rc.provider };
  }, { refetchMs: 30_000, maxAgeMs: 10_000, timeoutMs: 60_000 });
  const list: AgentProposal[] = q.data?.proposals ?? [];
  const partial = q.data && !q.data.complete;
  const addTx = () => {
    setLookupErr(null);
    try {
      rememberRequestTx(chainId, s.wallet, lookup.trim());
      setLookup('');
    } catch (e) {
      setLookupErr((e as Error).message);
    }
  };
  const lookupForm = (
    <form className="w-row" onSubmit={(e) => (e.preventDefault(), addTx())} data-testid="agent-proposal-lookup">
      <Field label="Request transaction (the agent gets it from omega_agent_propose)">
        {(c) => <input {...c} className="om-input" value={lookup} onChange={(e) => setLookup(e.target.value)} spellCheck={false} placeholder="0x…" data-testid="agent-proposal-tx" />}
      </Field>
      <Button type="submit" variant="outline" size="sm" data-testid="agent-proposal-tx-add">
        Look up
      </Button>
      {lookupErr ? <Note k="Check this" tone="warn">{lookupErr}</Note> : null}
    </form>
  );
  return (
    <div className="w-stack" data-testid="agent-proposals" data-count={list.length} data-state={q.status} data-complete={q.data ? String(q.data.complete) : undefined}>
      <p className="om-micro">Requests from the agent</p>
      {partial ? (
        <Note k="Partial list" testId="agent-proposals-partial">
          {netName(chainId)} did not answer the search for requests ({q.data!.searchError}), so only requests whose transaction this browser knows are listed. Ask the agent for the request’s transaction and look it up below.
        </Note>
      ) : null}
      {q.error && !q.data ? (
        <Note k="Could not search" tone="warn">{netName(chainId)} did not answer the search for requests: {q.error}</Note>
      ) : !q.data ? (
        <p className="w-fresh" role="status">Looking for requests…</p>
      ) : list.length === 0 ? (
        <p className="w-fresh">{partial ? 'No open request among the known ones.' : 'No open request. When the agent needs more than its limits allow, its request shows up here.'}</p>
      ) : (
        <ul className="ag-list">
          {list.map((p) => {
            const out = [...agentExpectedOutflow(s, p.calls)].map(([a, v]) => {
              const x = assetOf(s, a);
              return `${formatUnits(v, x.decimals)} ${x.symbol}`;
            });
            const words = p.calls.map((c) => describeAgentCall(chainId, c, s.assets));
            return (
              <li key={p.hash} data-testid="agent-proposal" data-hash={p.hash} className="w-stack">
                <span>
                  <b>Request #{p.id.toString()}</b> from <AddressView address={p.agent} /> · open until {new Date(Number(p.expiresAt) * 1000).toLocaleString()}
                </span>
                <ol className="ag-how">
                  {words.map((w, k) => (
                    <li key={k}>{w}</li>
                  ))}
                </ol>
                <span className="w-fresh">{out.length ? `Leaves the wallet: ${out.join(', ')}. ` : ''}Approving runs exactly these calls once, without the limits; every other rule of the wallet still applies.</span>
                {mine ? (
                  <span className="w-row">
                    <Button variant="ink" size="sm" disabled={disabled || approveHeld} onClick={() => onSend({ kind: 'approveProposal', hash: p.hash, calls: p.calls, summary: words.join('; then ').slice(0, 200) })} data-testid="agent-proposal-approve">
                      Approve
                    </Button>
                    <Button variant="outline" size="sm" disabled={disabled} onClick={() => onSend({ kind: 'rejectProposal', hash: p.hash })} data-testid="agent-proposal-reject">
                      Reject
                    </Button>
                  </span>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {partial || (q.error && !q.data) ? lookupForm : null}
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ v2: privacy notes
function NotesPanel({ chainId, s, disabled, onSend }: { chainId: number; s: AgentWalletView; disabled: boolean; onSend: (a: AgentOwnerAction) => void }) {
  const vault = useStore(noteVaultStore);
  const pools = agentNotePools(chainId, s);
  const [pool, setPool] = useState(pools[0]?.pool ?? '');
  const [count, setCount] = useState('2');
  const [manual, setManual] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState<number | null>(null);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  // Notes taken back from this page: once the wallet no longer has them (and the pool never took them), they leave the notes file.
  const [takenBack, setTakenBack] = useState<ReadonlySet<string>>(new Set());
  const [cleaned, setCleaned] = useState<number | null>(null);
  useEffect(() => {
    if (vault.status === 'loading') void loadNoteVault().catch(() => undefined);
  }, [vault.status]);
  const contents = vault.status === 'unlocked' ? vault.contents : null;
  const notesKey = contents ? contents.notes.filter((n) => n.chainId === chainId && n.origin.kind === 'deposit').map((n) => `${n.precommitment}:${n.status}`).join(',') : '';
  const views = useQuery(contents ? `agents:notes:${chainId}:${s.wallet.toLowerCase()}:${s.policyNonce}:${notesKey}` : null, async () => {
    const rc = readClient(chainId);
    return { data: await agentNoteViews(rc.client, chainId, s.wallet, contents!), source: rc.provider };
  }, { refetchMs: 30_000, maxAgeMs: 10_000, timeoutMs: 30_000 });
  const list: AgentNoteView[] = views.data ?? [];
  useEffect(() => {
    // Read on chain after the take-back confirmed (the policy nonce moved): unused and no longer registered means the
    // agent can never deposit with them, so their secrets are not needed any more.
    const drop = new Set(list.filter((v) => takenBack.has(v.note.precommitment) && droppableAgentNote(v, Date.now(), takenBack)).map((v) => v.note.precommitment));
    if (!drop.size) return;
    void updateNotes((c) => withoutAgentNotes(c, drop)).then(() => {
      setCleaned(drop.size);
      setTakenBack((t) => new Set([...t].filter((x) => !drop.has(x))));
    });
  }, [list, takenBack]);
  const make = async () => {
    setErr(null);
    setSaved(null);
    const p = pools.find((x) => same(x.pool, pool));
    if (!p) return setErr('Pick a pool.');
    setBusy(true);
    try {
      const { notes, precommitments } = makeAgentNotes(chainId, p, Number(count), Date.now(), s.wallet);
      // The secrets are saved in your encrypted notes file BEFORE anything is registered on chain.
      await updateNotes((c) => withAgentNotes(c, notes));
      setSaved(notes.length);
      onSend({ kind: 'setNotes', notes: precommitments, allowed: true });
    } catch (e) {
      setErr((e as Error).message.split('\n')[0] ?? 'Could not make the notes.');
    } finally {
      setBusy(false);
    }
  };
  const takeBack = () => {
    const pcs = list.filter((v) => v.state === 'waiting' && picked.has(v.note.precommitment)).map((v) => v.note.precommitment);
    if (!pcs.length) return setErr('Pick the waiting notes to take back.');
    setErr(null);
    setTakenBack((t) => new Set([...t, ...pcs]));
    setPicked(new Set());
    onSend({ kind: 'setNotes', notes: pcs.map((x) => BigInt(x)), allowed: false });
  };
  const dropUnregistered = async () => {
    const drop = new Set(list.filter((v) => droppableAgentNote(v)).map((v) => v.note.precommitment));
    if (!drop.size) return;
    await updateNotes((c) => withoutAgentNotes(c, drop));
    setCleaned(drop.size);
  };
  const fromText = (allowed: boolean) => {
    setErr(null);
    try {
      const notes = manual.split(/[\s,]+/).filter(Boolean).map((t) => {
        if (!/^(0x[0-9a-fA-F]{1,64}|\d{1,78})$/.test(t)) throw new AgentWalletError(`"${t.slice(0, 40)}" is not a number (decimal or 0x hex).`);
        return BigInt(t);
      });
      if (!notes.length) throw new AgentWalletError('Paste at least one precommitment.');
      onSend({ kind: 'setNotes', notes, allowed });
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  const STATE_TEXT: Record<AgentNoteView['state'], string> = {
    waiting: 'Waiting for the agent',
    used: 'Used by the agent: on the Privacy page, “Check for money sent to me” adds the deposit to your notes',
    landed: 'Used by the agent: in your private notes',
    unregistered: 'Not registered (never sent, or taken back)',
  };
  const poolName = (a: string) => pools.find((p) => same(p.pool, a))?.asset.symbol ?? `${a.slice(0, 6)}…`;
  const droppable = list.filter((v) => droppableAgentNote(v)).length;
  const notesList = contents ? (
    <div className="w-stack" data-testid="agent-notes-list" data-count={list.length} data-state={views.status}>
      <p className="om-micro">Notes you made for this agent</p>
      {views.error && !views.data ? (
        <Note k="Could not read" tone="warn">{views.error}</Note>
      ) : !views.data ? (
        <p className="w-fresh" role="status">Reading the notes on {netName(chainId)}…</p>
      ) : !list.length ? (
        <p className="w-fresh">None yet.</p>
      ) : (
        <ul className="ag-list">
          {list.map((v) => (
            <li key={v.note.id} className="w-row" data-testid="agent-note" data-state={v.state} data-precommitment={v.note.precommitment}>
              {v.state === 'waiting' ? (
                <input type="checkbox" aria-label="Take back this note" checked={picked.has(v.note.precommitment)} onChange={(e) => setPicked((p) => (e.target.checked ? new Set([...p, v.note.precommitment]) : new Set([...p].filter((x) => x !== v.note.precommitment))))} data-testid="agent-note-pick" />
              ) : null}
              <span>
                {poolName(v.note.pool)} pool · {STATE_TEXT[v.state]} · made {new Date(v.note.createdAt).toLocaleDateString()} · <span className="om-data">{v.note.precommitment.slice(0, 10)}…</span>
              </span>
            </li>
          ))}
        </ul>
      )}
      <div className="w-row">
        {list.some((v) => v.state === 'waiting') ? (
          <Button variant="outline" size="sm" disabled={disabled || !picked.size} onClick={takeBack} data-testid="agent-notes-takeback">
            Take back selected
          </Button>
        ) : null}
        {droppable ? (
          <Button variant="quiet" size="sm" onClick={() => void dropUnregistered()} data-testid="agent-notes-drop">
            Remove {droppable} unregistered note{droppable === 1 ? '' : 's'} from my notes
          </Button>
        ) : null}
      </div>
      {cleaned !== null ? <p className="w-fresh" role="status" data-testid="agent-notes-cleaned">{cleaned} unused note{cleaned === 1 ? '' : 's'} removed from your private notes: the agent can no longer use {cleaned === 1 ? 'it' : 'them'}.</p> : null}
    </div>
  ) : null;
  return (
    <div className="w-stack" data-testid="agent-notes">
      <p className="w-fresh">The agent can put money into an Omega privacy pool only with a one-time note you register here. The note’s secret stays with you, so only you can withdraw it, privately, from the Privacy page. Deposits count against the limits like any spend.</p>
      {!pools.length ? (
        <p className="w-fresh">No Omega privacy pool this wallet may use on {netName(chainId)}.</p>
      ) : vault.status === 'unlocked' ? (
        <form className="w-stack" onSubmit={(e) => (e.preventDefault(), void make())}>
          <div className="w-seg" role="group" aria-label="Privacy pool">
            {pools.map((p) => (
              <button key={p.pool} type="button" aria-pressed={same(pool, p.pool)} onClick={() => setPool(p.pool)} data-pool={p.key}>
                {p.asset.symbol} pool
              </button>
            ))}
          </div>
          <Field label="How many notes (one per deposit)">
            {(c) => <input {...c} className="om-input" inputMode="numeric" value={count} onChange={(e) => setCount(e.target.value)} data-testid="agent-notes-count" />}
          </Field>
          <div>
            <Button type="submit" variant="ink" busy={busy} disabled={disabled} data-testid="agent-notes-make">
              Make notes and register them
            </Button>
          </div>
          {saved !== null ? <p className="w-fresh" role="status" data-testid="agent-notes-saved">{saved} note{saved === 1 ? '' : 's'} saved in your private notes on this device. Back them up from the Privacy page.</p> : null}
        </form>
      ) : (
        <Note k="Your private notes are locked" testId="agent-notes-locked">
          {vault.status === 'none' ? 'You have no private notes file on this device yet.' : 'Unlock your private notes'} on the <a href="/privacy">Privacy page</a>, then come back: the notes for the agent are made and kept there, on this device.
        </Note>
      )}
      {notesList}
      <form className="w-stack" onSubmit={(e) => (e.preventDefault(), fromText(true))}>
        <Field label="Or register precommitments you made elsewhere" hint="One per line, decimal or 0x hex. Only use precommitments whose secrets you hold.">
          {(c) => <textarea {...c} className="om-input" rows={2} value={manual} onChange={(e) => setManual(e.target.value)} spellCheck={false} data-testid="agent-notes-manual" />}
        </Field>
        <div className="w-row">
          <Button type="submit" variant="outline" disabled={disabled} data-testid="agent-notes-register">
            Register
          </Button>
          <Button variant="quiet" disabled={disabled} onClick={() => fromText(false)} data-testid="agent-notes-unregister">
            Take back unused
          </Button>
        </div>
      </form>
      {err ? <Note k="Check this" tone="warn">{err}</Note> : null}
    </div>
  );
}
