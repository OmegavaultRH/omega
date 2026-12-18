import { StrictMode, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import '../src/fonts/fonts.css';
import '../src/styles/omega.css';
import './gallery.css';
import {
  Address,
  AmountInput,
  AssetPicker,
  AVAILABILITY_LABELS,
  Availability,
  BalanceRows,
  BarChart,
  Button,
  color,
  CommandPalette,
  contrastPairs,
  contrastRatio,
  CORE_STATES,
  Dialog,
  EmptyState,
  ErrorState,
  FeedbackProvider,
  FindingNote,
  Hex,
  Lattice,
  MissionList,
  MotionProvider,
  OmegaCore,
  OmegaMark,
  PrimaryAction,
  ProofTape,
  QR,
  QuickStrip,
  Receipt,
  Row,
  RuledList,
  Sheet,
  Skeleton,
  Sparkline,
  Stamp,
  STAMP_KINDS,
  Tabs,
  Toggle,
  ToastStack,
  TxReview,
  typeRole,
  useMotionSettings,
  Wordmark,
  type CoreState,
  type ThemeName,
  type TxReviewProps,
} from '../src/index.ts';
import { ADDR, ADDR_BAD, ASSETS, coreFor, e18, ETH, FIXED_NOW } from './data.ts';

const params = new URLSearchParams(location.search);
const ONLY = params.get('only');
const THEME = params.get('theme') as ThemeName | null;
const noop = () => {};

function Pair({ children, cols = 2 }: { children: (theme: ThemeName) => ReactNode; cols?: 1 | 2 }) {
  const themes: ThemeName[] = THEME ? [THEME] : ['paper', 'graphite'];
  return (
    <div className={cols === 1 || THEME ? 'g-pair g-pair--one' : 'g-pair'}>
      {themes.map((t) => (
        <div key={t} data-theme={t} className="om-surface g-side">
          <p className="g-theme om-micro">{t === 'paper' ? 'Paper' : 'Graphite'}</p>
          {children(t)}
        </div>
      ))}
    </div>
  );
}

function Section({ id, title, note, children }: { id: string; title: string; note?: string; children: ReactNode }) {
  if (ONLY && ONLY !== id) return null;
  return (
    <section className="g-section" id={id} aria-labelledby={`${id}-h`}>
      <header className="g-section__h">
        <h2 className="om-title" id={`${id}-h`}>
          {title}
        </h2>
        {note ? <p className="g-note">{note}</p> : null}
      </header>
      {children}
    </section>
  );
}

function Spec({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="g-spec">
      <p className="om-micro g-spec__l">{label}</p>
      {children}
    </div>
  );
}

/* ------------------------------------------------------------ sections */

function Tokens() {
  return (
    <Section id="tokens" title="Tokens" note="Colour semantics per theme with measured contrast; type roles; the grammar of marks.">
      <Pair>
        {(t) => (
          <div className="g-stack">
            <div className="g-swatches">
              {(Object.keys(color[t]) as (keyof (typeof color)['paper'])[]).map((k) => (
                <div key={k} className="g-swatch">
                  <span className={`g-chip g-chip--${k}`} />
                  <span className="om-micro">{k}</span>
                  <span className="om-data g-hex">{color[t][k]}</span>
                </div>
              ))}
            </div>
            <RuledList dense aria-label="Contrast pairs">
              {contrastPairs
                .filter((p) => p.kind !== 'ui')
                .map((p) => (
                  <Row key={`${p.fg}-${p.bg}`} label={`${p.fg} / ${p.bg}`} value={`${contrastRatio(color[t][p.fg], color[t][p.bg]).toFixed(2)} : 1 · ${p.kind}`} />
                ))}
            </RuledList>
            <div className="g-grammar">
              {[
                ['ink', 'Final, on chain'],
                ['hatch', 'In transit, not final'],
                ['dotted', 'Unknown / stale'],
                ['outline', 'Ordinary wallet'],
                ['walls', 'Vault (walled)'],
                ['signal', 'Finding (with number)'],
              ].map(([k, l]) => (
                <div key={k} className="g-gram">
                  <span className={k === 'walls' ? 'g-gram__cell om-glyph--walls' : `g-gram__cell om-cell--${k}`} />
                  <span className="om-micro">{k}</span>
                  <span className="g-gram__l">{l}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </Pair>
      <Pair cols={1}>
        {() => (
          <div className="g-type">
            {Object.entries(typeRole).map(([k, r]) => (
              <div key={k} className="g-type__row">
                <span className="om-micro g-type__k">
                  {k} · {r.size}/{r.lineHeight} · {r.family === 'mono' ? 'Plex Mono' : `Archivo ${'width' in r ? r.width : 100}%`} · {r.weight}
                </span>
                <span className={`g-type__s g-type--${k}`}>{r.family === 'mono' ? '2.9000 ETH · 0x5aAe…eAed · 14:02 · #1,284,331' : k === 'hero' || k === 'display' ? 'Your rules.' : k === 'figure' ? '2.9000' : 'Protected balance and ordinary wallet, printed separately.'}</span>
              </div>
            ))}
          </div>
        )}
      </Pair>
    </Section>
  );
}

function Brand() {
  return (
    <Section id="brand" title="Symbol" note="7×7 lattice omega; the two feet are the only inked cells. 5×5 at ≤16 px.">
      <Pair>
        {() => (
          <div className="g-stack">
            <div className="g-row g-row--end">
              {[16, 24, 32, 48, 96, 128].map((s) => (
                <figure key={s} className="g-markfig">
                  <OmegaMark size={s} title={`Omega mark ${s}px`} />
                  <figcaption className="om-micro">
                    {s}px · {s <= 16 ? '5×5' : '7×7'}
                  </figcaption>
                </figure>
              ))}
            </div>
            <div className="g-row">
              <Wordmark size={28} />
              <Wordmark size={40} />
              <Wordmark size={22} byline={false} />
            </div>
          </div>
        )}
      </Pair>
    </Section>
  );
}

function CoreFrame({ state, compact = true }: { state: CoreState; compact?: boolean }) {
  return (
    <figure className="g-frame380">
      <figcaption className="om-micro g-frame__cap">{state}</figcaption>
      <OmegaCore {...coreFor(state)} compact={compact} hideTextToggle />
    </figure>
  );
}

function CoreStates() {
  return (
    <Section id="core-states" title="Core · all states at 380 px" note="Pending is hatched and never inked; unknown is dotted and printed 'Unknown'; risk adds a numbered amber marker linked to Security.">
      <Pair>
        {() => (
          <div className="g-grid380">
            {CORE_STATES.map((s) => (
              <CoreFrame key={s} state={s} />
            ))}
          </div>
        )}
      </Pair>
    </Section>
  );
}

function CoreInteractive() {
  const [proof, setProof] = useState(true);
  const [pulse, setPulse] = useState(0);
  const [opened, setOpened] = useState('—');
  return (
    <Section id="core" title="Core · interactive" note="Tab into the orbit, arrows move, Enter opens, Esc returns. Press the lens to unfold the proof. Text view swaps the disc for the same facts as a list.">
      <Pair>
        {() => (
          <div className="g-core-wide">
            <OmegaCore
              {...coreFor('pending')}
              proofOpen={proof}
              onProofOpenChange={setProof}
              pulseKey={pulse}
              pulseMessage="Deposit final at block 1,284,331."
              onOpen={setOpened}
              proof={
                <Receipt title="Proof · deposit" stamp={<Stamp kind="pending" size="sm" />} pending>
                  <RuledList dense>
                    <Row label="Stage" value="Submitted · waiting for L2 inclusion" />
                    <Row label="Transaction" value="0x5c1e…a74b" />
                    <Row label="Block" value="Not yet included" unknown />
                    <Row label="Finality source" value="Robinhood Chain L2 → L1 batch" />
                    <Row label="Freshness" value="Read 4 s ago" />
                  </RuledList>
                </Receipt>
              }
            />
            <div className="g-row">
              <Button size="sm" onClick={() => setPulse((p) => p + 1)}>
                Simulate finality pulse
              </Button>
              <span className="om-micro">Opened: {opened}</span>
            </div>
          </div>
        )}
      </Pair>
    </Section>
  );
}

function Popup({ state }: { state: CoreState }) {
  const risk = state === 'risk';
  const pending = state === 'pending';
  const status: Record<string, string> = {
    risk: 'Unlimited USDC approval to an unverified spender.',
    pending: 'Deposit 0.5000 ETH submitted. Not final.',
    final: '0.5000 ETH settled into the vault at block 1,284,331.',
    demo: 'Demo vault. Synthetic data, no wallet connected.',
  };
  return (
    <div className="g-popup">
      <header className="g-popup__h">
        <OmegaMark size={22} />
        <span className="g-popup__acct">
          <b>Vault Ω-01</b>
          <span className="om-micro">{state === 'risk' ? 'Risk detected' : state === 'pending' ? 'Deposit pending' : state === 'final' ? 'Deposit final' : 'Demo'}</span>
        </span>
        <span className="g-chain om-micro">Robinhood Chain · 4663</span>
      </header>
      <p className="g-popup__status">
        <span className={risk ? 'g-now is-risk' : pending ? 'g-now is-pending' : 'g-now'}>Now</span>
        {status[state]}
      </p>
      <OmegaCore {...coreFor(state)} compact hideTextToggle />
      <div className="g-popup__body">
        <BalanceRows
          vault={{ balance: state === 'pending' ? ETH(24n * e18 / 10n) : ETH(29n * e18 / 10n), secondary: ['1,200.00 USDC'], ageSeconds: 4 }}
          wallet={state === 'demo' ? { balance: undefined, disconnected: true } : { balance: ETH(75n * e18 / 100n), secondary: ['310.00 USDC'], ageSeconds: 4 }}
          demo
        />
        {risk ? (
          <PrimaryAction kind="review-approval" finding={1} onClick={noop} />
        ) : pending ? (
          <PrimaryAction kind="protect" pending title="Deposit in transit" detail="Submitted · waiting for L2 inclusion" onClick={noop} />
        ) : state === 'demo' ? (
          <PrimaryAction kind="create-vault" onClick={noop} />
        ) : (
          <PrimaryAction kind="manage-vault" detail="Recovery: 2 of 3 guardians set" onClick={noop} />
        )}
      </div>
      <QuickStrip onAction={noop} globalShortcuts={false} {...(risk ? { riskId: 'security', riskNumber: 1 } : {})} />
    </div>
  );
}

function Extension() {
  return (
    <Section id="extension" title="Extension home · 380 × 600" note="Header, Core, two printed balance rows, one adaptive primary action, perforated quick strip. No card grid.">
      <Pair>
        {() => (
          <div className="g-row g-row--top">
            {(['risk', 'pending', 'final', 'demo'] as CoreState[]).map((s) => (
              <Popup key={s} state={s} />
            ))}
          </div>
        )}
      </Pair>
    </Section>
  );
}

const reviewBase: Omit<TxReviewProps, 'onReject' | 'onAuthorize'> = {
  action: 'Protect 0.5000 ETH',
  origin: 'Omega extension (this device)',
  account: '0x7a3f…91c2 · ordinary wallet',
  chain: 'Robinhood Chain · 4663',
  recipient: 'Vault Ω-01 · 0x0000…de30 (demo address)',
  amount: '0.5000 ETH',
  balanceChange: [
    { label: 'Wallet', value: '−0.5000 ETH' },
    { label: 'Vault', value: '+0.5000 ETH (after finality)' },
  ],
  permissions: [],
  feeProvider: 'None',
  feeNetwork: '≈ 0.000021 ETH (max 0.000030)',
  feeOmega: '0.0000 ETH',
  slippage: 'Not applicable',
  minReceived: 'Not applicable',
  expiresAt: FIXED_NOW + 42_000,
  signingMethod: 'Wallet signature · EIP-1193',
  now: () => FIXED_NOW,
  demo: true,
};

function Review() {
  return (
    <Section id="review" title="Transaction review" note="Stable layout, no motion. Authorize stays disabled until every field is present, the quote is live and any material change was reviewed.">
      <Pair>
        {() => (
          <div className="g-grid2">
            <Spec label="Ready">
              <TxReview {...reviewBase} onReject={noop} onAuthorize={noop} />
            </Spec>
            <Spec label="Missing field → blocked">
              <TxReview {...reviewBase} feeNetwork={undefined} onReject={noop} onAuthorize={noop} />
            </Spec>
            <Spec label="Material change → review again">
              <TxReview {...reviewBase} action="Swap 310 USDC → ETH" materialChanges={[{ field: 'Min. received', from: '0.1012 ETH', to: '0.0987 ETH' }, { field: 'Route', from: 'Private', to: 'Public' }]} onReviewed={noop} onReject={noop} onAuthorize={noop} />
            </Spec>
            <Spec label="Quote expired">
              <TxReview {...reviewBase} expiresAt={FIXED_NOW - 1000} onRequote={noop} onReject={noop} onAuthorize={noop} />
            </Spec>
          </div>
        )}
      </Pair>
    </Section>
  );
}

function Proof() {
  return (
    <Section id="proof" title="Findings, proof tape, receipts">
      <Pair>
        {() => (
          <div className="g-stack">
            <FindingNote
              n={1}
              severity="high"
              title="Unlimited USDC approval to an unverified spender"
              evidence={[
                { kind: 'confirmed', text: 'Allowance for 0x9f2c…e01b is 2²⁵⁶−1 USDC (read at block 1,284,402).' },
                { kind: 'heuristic', text: 'Spender has no verified source and was deployed 3 days ago.' },
                { kind: 'unknown', text: 'Whether the spender is upgradeable could not be determined.' },
              ]}
              source="Allowance scan · connected wallet · 14:05 · DEMO"
              actions={[
                { label: 'Review approval', onClick: noop, kind: 'primary' },
                { label: 'Inspect details', onClick: noop },
              ]}
              note="Revoking needs a wallet signature. Vault assets are separate and not affected."
            />
            <FindingNote n={2} severity="info" title="Recovery is set up on 2 of 3 guardians" evidence={[{ kind: 'confirmed', text: 'Guardian 3 has not confirmed enrolment.' }]} onDismiss={noop} />
            <ProofTape
              meta="Newest last · demo times"
              printNewest
              events={[
                { id: '1', time: '14:00', label: 'Deposit signed · 0.5000 ETH', stage: 'info' },
                { id: '2', time: '14:00', label: 'Submitted 0x5c1e…a74b', stage: 'pending' },
                { id: '3', time: '14:02', label: 'Final', stage: 'final', block: '1,284,331', href: '#', linkLabel: 'Explorer' },
                { id: '4', time: '14:05', label: 'Allowance scan · connected wallet', stage: 'info' },
                { id: '5', time: '14:05', label: 'Unlimited USDC approval', stage: 'finding', finding: 1 },
                { id: '6', time: '—', label: 'Price source unreachable', stage: 'unknown' },
                { id: '7', time: '14:07', label: 'Rejected: nullifier hash already on the spent list (no number: outline mark, no amber, no leading dot)', stage: 'finding' },
              ]}
            />
            <ProofTape events={[]} meta="Live" />
            <div className="g-grid2">
              <Receipt title="Receipt · deposit" stamp={<Stamp kind="final" size="sm" detail="#1,284,331" />}>
                <RuledList dense>
                  <Row label="Protected" value="2.9000 ETH" />
                  <Row label="Ordinary" value="0.7500 ETH" />
                  <Row label="Finality" value="L1 batch posted" />
                </RuledList>
              </Receipt>
              <Receipt title="Receipt · deposit" stamp={<Stamp kind="pending" size="sm" />} pending>
                <RuledList dense>
                  <Row label="Amount" value="0.5000 ETH" />
                  <Row label="Stage" value="Submitted · not final" />
                  <Row label="Block" value="Unknown" unknown />
                </RuledList>
              </Receipt>
              <Receipt title="Receipt · risk" stamp={<Stamp kind="demo" size="sm" />} risk>
                <RuledList dense>
                  <Row label="Status" value="1 finding" />
                  <Row label="Spender" value="0x9f2c…e01b" />
                </RuledList>
              </Receipt>
            </div>
          </div>
        )}
      </Pair>
    </Section>
  );
}

function LatticeSection() {
  return (
    <Section id="lattice" title="Lattice, missions" note="Adaptive labelled unit (×10 steps). Pending cells stay hatched until finality.">
      <Pair>
        {() => (
          <div className="g-grid2">
            <Lattice
              title="Vault · ETH"
              decimals={18}
              symbol="ETH"
              segments={[
                { id: 'f', amountRaw: 24n * e18 / 10n, style: 'ink', label: 'Final' },
                { id: 'p', amountRaw: 5n * e18 / 10n, style: 'hatch', label: 'In transit' },
              ]}
              demo
            />
            <Lattice title="Wallet · USDC" decimals={6} symbol="USDC" segments={[{ id: 'w', amountRaw: 1_310n * 10n ** 6n + 450_000n, style: 'outline', label: 'Ordinary' }]} />
            <Lattice title="Large vault · ETH" decimals={18} symbol="ETH" segments={[{ id: 'f', amountRaw: 4_120n * e18, style: 'ink', label: 'Final' }, { id: 'u', amountRaw: 300n * e18, style: 'dotted', label: 'Unknown (stale read)' }]} />
            <MissionList
              title="Set up your vault"
              items={[
                { id: 'a', label: 'Inspect the demo vault', done: true, verification: 'local' },
                { id: 'b', label: 'Understand vault authorization', done: true, verification: 'local' },
                { id: 'c', label: 'Configure recovery', done: true, verification: 'on-chain' },
                { id: 'd', label: 'Review device access', done: false, onOpen: noop },
                { id: 'e', label: 'Check connected-site permissions', done: false, onOpen: noop },
              ]}
            />
          </div>
        )}
      </Pair>
    </Section>
  );
}

function Forms() {
  const [a1, setA1] = useState('0.25');
  const [a2, setA2] = useState('1e18');
  const [a3, setA3] = useState('0.1234567');
  const [a4, setA4] = useState('0.7499');
  const [tab, setTab] = useState('security');
  const [on, setOn] = useState(true);
  const [asset, setAsset] = useState<string | undefined>('4663:native');
  return (
    <Section id="forms" title="Inputs" note="Strict amount parsing from @omega/domain; Max keeps a gas reserve and says so; errors are printed words.">
      <Pair>
        {() => (
          <div className="g-grid2">
            <div className="g-stack">
              <AmountInput value={a1} onChange={(t) => setA1(t)} decimals={18} symbol="ETH" balance={75n * e18 / 100n} gasReserve={3n * 10n ** 14n} isNativeGasAsset fiat="≈ $1,520.00 · price 2 min old · DEMO" />
              <AmountInput label="Amount · exponent" value={a2} onChange={(t) => setA2(t)} decimals={18} symbol="ETH" balance={75n * e18 / 100n} />
              <AmountInput label="Amount · too precise" value={a3} onChange={(t) => setA3(t)} decimals={6} symbol="USDC" balance={310n * 10n ** 6n} />
              <AmountInput label="Amount · gas reserve" value={a4} onChange={(t) => setA4(t)} decimals={18} symbol="ETH" balance={75n * e18 / 100n} gasReserve={3n * 10n ** 14n} isNativeGasAsset />
              <AmountInput label="Amount · balance unknown" value="" onChange={noop} decimals={18} symbol="ETH" />
            </div>
            <div className="g-stack">
              <AssetPicker options={ASSETS} value={asset} onSelect={(x) => setAsset(`${x.chainId}:${x.address}`)} explorerBase="https://robinhoodchain.blockscout.com" />
              <Tabs
                label="Vault sections"
                value={tab}
                onChange={setTab}
                items={[
                  { id: 'protect', label: 'Protect' },
                  { id: 'privacy', label: 'Privacy' },
                  { id: 'activity', label: 'Activity' },
                  { id: 'security', label: 'Security', finding: 1 },
                  { id: 'proof', label: 'Proof' },
                ]}
              >
                <p>Panel for {tab}. Arrow keys move between tabs.</p>
              </Tabs>
              <Toggle label="Motion" description="Decorative motion. Reduced motion from the system always wins." checked={on} onChange={setOn} />
              <Toggle label="Sound" description="One printer tick on finality only. Off by default." checked={false} onChange={noop} />
            </div>
          </div>
        )}
      </Pair>
    </Section>
  );
}

function Feedback() {
  const [cmdOpen, setCmdOpen] = useState(false);
  const [dlg, setDlg] = useState(false);
  const [sheet, setSheet] = useState(false);
  const cmds = [
    { id: 'send', label: 'Send', group: 'Actions', shortcut: 'S', hint: 'Opens the send form. Nothing is signed.', run: noop },
    { id: 'receive', label: 'Receive', group: 'Actions', shortcut: 'R', run: noop },
    { id: 'swap', label: 'Swap', group: 'Actions', shortcut: 'W', run: noop },
    { id: 'security', label: 'Security center', group: 'Go to', shortcut: 'X', run: noop },
    { id: 'lock', label: 'Lock this device', group: 'Go to', hint: 'Keys stay on the device, locked.', run: noop },
    { id: 'bridge', label: 'Bridge', group: 'Go to', hint: 'Not available on this network.', disabled: true, run: noop },
  ];
  return (
    <Section id="feedback" title="Buttons, stamps, states, overlays">
      <Pair>
        {() => (
          <div className="g-stack">
            <div className="g-row">
              <Button variant="ink" arrow>
                Authorize
              </Button>
              <Button variant="outline">Reject</Button>
              <Button variant="quiet">Inspect details</Button>
              <Button variant="signal" finding={1} arrow>
                Review approval
              </Button>
              <Button variant="ink" disabled>
                Authorize
              </Button>
              <Button variant="outline" busy>
                Waiting for wallet…
              </Button>
              <Button variant="outline" size="sm" kbd="S">
                Send
              </Button>
            </div>
            <div className="g-row">
              {STAMP_KINDS.map((k) => (
                <Stamp key={k} kind={k} {...(k === 'stale' ? { detail: '4 min' } : k === 'final' ? { detail: '#1,284,331' } : {})} />
              ))}
            </div>
            <div className="g-row" aria-label="Availability stamps">
              {AVAILABILITY_LABELS.map((a) => (
                <Availability key={a} label={a} />
              ))}
            </div>
            <div className="g-grid2">
              <EmptyState body="The Proof Machine prints real settlement data from the indexer. Nothing has settled yet." action={<Button size="sm">Open explorer</Button>} />
              <Skeleton label="vault balance" rows={3} />
              <ErrorState code="slow_rpc" params={{ lastUpdated: '14:01 (1 min ago)' }} onAction={noop} />
              <ErrorState code="insufficient_gas" params={{ required: '0.00003 ETH', available: '0.00001 ETH' }} onAction={noop} detail="eth_estimateGas → 21000 · maxFeePerGas 0.02 gwei" />
              <ErrorState code="unsupported_network" params={{ chainId: '1', expected: 'Robinhood Chain (4663)' }} onAction={noop} />
              <ErrorState code="user_rejected" onAction={noop} />
            </div>
            <ToastStack
              inline
              onDismiss={noop}
              toasts={[
                { id: 1, title: 'Deposit final', body: 'Block 1,284,331 · 0.5000 ETH is in the vault.', stamp: 'final', timeout: 0 },
                { id: 2, title: 'Address copied', body: 'Compare the first and last four after pasting.', timeout: 0 },
              ]}
            />
            <div className="g-grid2">
              <Dialog inline open onClose={noop} kicker="Security" title="Revoke approval" footer={<><Button variant="outline">Cancel</Button><Button variant="ink" arrow>Continue to review</Button></>}>
                <p>Revoking sets the USDC allowance for 0x9f2c…e01b to 0. It is a wallet transaction with a network fee.</p>
              </Dialog>
              <CommandPalette inline commands={cmds} open onOpenChange={noop} hotkey={false} />
            </div>
            <div className="g-row">
              <Button size="sm" onClick={() => setDlg(true)}>
                Open dialog
              </Button>
              <Button size="sm" onClick={() => setSheet(true)}>
                Open sheet
              </Button>
              <Button size="sm" onClick={() => setCmdOpen(true)} kbd="⌘K">
                Command palette
              </Button>
            </div>
            <Dialog open={dlg} onClose={() => setDlg(false)} title="Lock this device" kicker="Settings" footer={<><Button variant="outline" onClick={() => setDlg(false)}>Cancel</Button><Button variant="ink" onClick={() => setDlg(false)}>Lock</Button></>}>
              <p>Keys stay on this device, encrypted. You will need to unlock before authorizing.</p>
            </Dialog>
            <Sheet open={sheet} onClose={() => setSheet(false)} title="Receive" kicker="Robinhood Chain · 4663">
              <QR value={ADDR} caption={`${ADDR} · Robinhood Chain 4663`} />
            </Sheet>
            <CommandPalette commands={cmds} open={cmdOpen} onOpenChange={setCmdOpen} />
          </div>
        )}
      </Pair>
    </Section>
  );
}

function DataSection() {
  return (
    <Section id="data" title="Address, QR, charts" note="First and last four characters boxed against address poisoning. Charts carry source + freshness.">
      <Pair>
        {() => (
          <div className="g-grid2">
            <div className="g-stack">
              <Spec label="Short (focus or hover for full)">
                <Address address={ADDR} label="Recipient" explorerHref="#" />
              </Spec>
              <Spec label="Full (review screens)">
                <Address address={ADDR} full />
              </Spec>
              <Spec label="Checksum mismatch">
                <Address address={ADDR_BAD} />
              </Spec>
              <QR value={ADDR} caption={`${ADDR.slice(0, 10)}…${ADDR.slice(-6)} · Robinhood Chain 4663`} />
            </div>
            <div className="g-stack">
              <Sparkline label="Vault balance · 30 d" unit="ETH" values={[1.2, 1.2, 1.5, 1.5, 1.9, 2.1, 2.1, 2.4, 2.4, 2.9]} pendingTail={1} source="Omega indexer · Robinhood Chain 4663" freshness="Updated 2 min ago · block 1,284,402" demo />
              <BarChart
                title="Weekly allocation"
                unit="$OMEGA (not issued)"
                yLabel="units"
                bars={[
                  { label: 'W48', value: 1200, style: 'ink' },
                  { label: 'W49', value: 1850, style: 'ink' },
                  { label: 'W50', value: 1640, style: 'ink' },
                  { label: 'W51', value: 2010, style: 'hatch' },
                  { label: 'W52', value: 1900, style: 'outline' },
                ]}
                source="Design sample"
                freshness="Static demo values"
                demo
              />
            </div>
          </div>
        )}
      </Pair>
    </Section>
  );
}

const TX_HASH = '0x5c1e9a0f3b27d84c6e11a9b0f2d35e7c48a96b1d0e2f73c5a8b94d6e01f2a74b';
const CALLDATA = '0x095ea7b30000000000000000000000009f2c4b7a1e3d5f60718293a4b5c6d7e8f901e01bffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff';

function NarrowBody() {
  return (
    <div className="g-stack">
      <div className="g-row">
        {AVAILABILITY_LABELS.map((a) => (
          <Availability key={a} label={a} size="sm" />
        ))}
      </div>
      <Availability label="Launching soon" prefix="Vaults" title="Built and tested. Launches when the vault contracts are deployed." />
      <Spec label="Hex · short (title + copy)">
        <Hex value={TX_HASH} label="Transaction hash" href="#" />
      </Spec>
      <Spec label="Hex · full (wraps, never overflows)">
        <Hex value={CALLDATA} label="Calldata" full />
      </Spec>
      <Spec label="Address · full">
        <Address address={ADDR} full />
      </Spec>
      <Receipt title="Receipt · approval" stamp={<Stamp kind="pending" size="sm" />} pending>
        <RuledList dense>
          <Row label="Tx" value={<Hex value={TX_HASH} label="Transaction hash" />} />
          <Row label="Calldata" value={CALLDATA} />
        </RuledList>
      </Receipt>
      <FindingNote
        n={1}
        severity="high"
        title="Unlimited approval to 0x9f2c4b7a1e3d5f60718293a4b5c6d7e8f901e01b"
        evidence={[{ kind: 'confirmed', text: `Calldata ${CALLDATA}` }]}
        source={`Tx ${TX_HASH} · DEMO`}
      />
      <ProofTape
        events={[
          { id: 'a', time: '14:05', label: 'Unlimited USDC approval', stage: 'finding', finding: 1 },
          { id: 'b', time: '14:07', label: `Rejected: nullifier ${TX_HASH} is already spent`, stage: 'finding' },
        ]}
      />
    </div>
  );
}

function Narrow() {
  return (
    <Section id="narrow" title="Narrow widths · 320 and 390 px" note="Brief lens on the 138 px popup disc, every state: one word + one unit line ≥ 11 px; DEMO / STALE / UNSUPPORTED stamps print under the disc. Availability stamps from the registry. Hashes and calldata never overflow: Hex (middle ellipsis, copy, full value in title) or the om-break utility.">
      <Pair>
        {() => (
          <div className="g-row g-row--top">
            <figure className="g-frame262" data-shot="lens-full-no-vault">
              <figcaption className="om-micro g-frame__cap">no-vault · full · 138 px disc</figcaption>
              <OmegaCore {...coreFor('no-vault')} compact hideTextToggle />
            </figure>
            {CORE_STATES.map((st) => (
              <figure key={st} className="g-frame262 is-brief" data-shot={`lens-brief-${st}`}>
                <figcaption className="om-micro g-frame__cap">{st} · brief · 138 px disc</figcaption>
                <OmegaCore {...coreFor(st)} compact lensForm="brief" hideTextToggle />
              </figure>
            ))}
            <figure className="g-frame320" data-shot="frame-320">
              <figcaption className="om-micro g-frame__cap">320 px</figcaption>
              <NarrowBody />
            </figure>
            <figure className="g-frame390" data-shot="frame-390">
              <figcaption className="om-micro g-frame__cap">390 px</figcaption>
              <NarrowBody />
            </figure>
          </div>
        )}
      </Pair>
    </Section>
  );
}

function Toolbar() {
  const m = useMotionSettings();
  return (
    <div className="g-toolbar">
      <Wordmark size={26} />
      <span className="g-title om-micro">Design system · gallery · all figures DEMO</span>
      <nav className="g-nav" aria-label="Sections">
        {['tokens', 'brand', 'core-states', 'core', 'extension', 'review', 'proof', 'lattice', 'forms', 'feedback', 'data', 'narrow'].map((s) => (
          <a key={s} href={`#${s}`} className="om-link om-micro">
            {s}
          </a>
        ))}
      </nav>
      <Toggle label="Motion" checked={m.appMotion} onChange={m.setAppMotion} />
    </div>
  );
}

function App() {
  return (
    <MotionProvider defaultMotion={params.get('motion') !== 'off'}>
      <FeedbackProvider>
        <main className="g-main">
          {!ONLY ? <Toolbar /> : null}
          <Tokens />
          <Brand />
          <CoreStates />
          <CoreInteractive />
          <Extension />
          <Review />
          <Proof />
          <LatticeSection />
          <Forms />
          <Feedback />
          <DataSection />
          <Narrow />
        </main>
      </FeedbackProvider>
    </MotionProvider>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
