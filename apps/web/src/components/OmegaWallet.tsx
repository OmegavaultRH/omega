/**
 * Built-in Omega Wallet screens (Omega Glass): first-run entry (create / import / connect another wallet), setup with
 * the recovery phrase and a backup check, unlock, the approval sheet every signature goes through, and the wallet
 * settings (accounts, reveal phrase, lock, auto-lock time, password, remove).
 *
 * Secrets in this file: the phrase is held in component state only while it is shown or checked, and the inputs are
 * cleared when a dialog closes. Nothing here writes to storage or logs; the keystore does all crypto.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Address, Button, Dialog, Field, Sheet, useFeedback } from '@omega/design';
import { getReadableChain, txErrorText } from '@omega/chain';
import { passphraseProblem, ROLE_DEVICE } from '@omega/crypto';
import { formatEther } from 'viem';
import { useStore, createStore } from '../lib/store.ts';
import { walletController } from '../state/app.ts';
import { ENV_INFO, settingsStore } from '../state/settings.ts';
import { useView, useWallet } from '../app/hooks.ts';
import { setupWordsVault, markWordsChecked, resealWalletVaultKeys } from '../vault/wordsVault.ts';
import { patchVault, vaultFactoryFor, type VaultRecord } from '../flows/vault.ts';
import { hdAddress } from '@omega/crypto/hdwallet';
import { builtinKeystore, builtinWallet } from '../wallet/builtin/index.ts';
import { IDLE_CHOICES_MIN, WALLET_REMOVE_TEXT, WalletError } from '../wallet/builtin/keystore.ts';
import { BUILTIN_WALLET_UUID, tokenAmountText, type FeeQuote, type SignRequest, type TokenMeta, type TxSummary } from '../wallet/builtin/provider.ts';
import { cx, ErrorDetail } from '../app/ui.tsx';
import './omegaWallet.css';

import { openConnectWallet, openWalletPanel, walletPanel } from '../state/walletPanel.ts';
export { openConnectWallet, openWalletPanel, walletPanel };
/** Bumped to open the list of other (browser / WalletConnect) wallets in the wallet card. */
export const otherWallets = createStore(0);

export const STORED_HERE = 'Your wallet is stored encrypted in this browser, locked with your password. Omega never sees your password, recovery phrase or keys.';
export const ONLY_BACKUP = 'Your recovery phrase is the only backup. If you lose it and this browser’s data is cleared, nobody can restore the wallet, including Omega.';

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
/** An error as one short sentence, plus the raw part (decoded revert, selector) for a details line. */
const errOf = (e: unknown): { message: string; detail?: string } => {
  if (e instanceof WalletError) return e.detail ? { message: e.message, detail: e.detail } : { message: e.message };
  const t = txErrorText(e, 'Something went wrong.');
  return t.detail ? { message: t.message, detail: t.detail } : { message: t.message };
};
const errText = (e: unknown) => errOf(e).message;
/** Let React paint a busy state before the password hashing (Argon2id) blocks the page for a moment. */
const nextPaint = () => new Promise((r) => setTimeout(r, 30));

function useKeystore() {
  return useStore(builtinKeystore().store);
}

async function connectBuiltin() {
  await walletController().connect(BUILTIN_WALLET_UUID);
}

function PasswordInput({ label, value, onChange, hint, autoComplete = 'current-password', testId, error }: { label: string; value: string; onChange: (v: string) => void; hint?: ReactNode; autoComplete?: string; testId?: string; error?: string | null }) {
  return (
    <Field label={label} hint={hint} error={error ?? undefined}>
      {(c) => <input {...c} className="om-input" type="password" autoComplete={autoComplete} spellCheck={false} value={value} onChange={(e) => onChange(e.target.value)} data-testid={testId} />}
    </Field>
  );
}

/* ------------------------------------------------------------------------------------------------ entry */

/** In the wallet card when nothing is connected: the built-in wallet first, other wallets second. */
export function OmegaWalletEntry() {
  const v = useKeystore();
  if (!v.loaded) return null;
  if (v.exists) {
    return (
      <div className="ow-entry">
        <button type="button" className="om-btn om-btn--ink om-btn--sm ow-entry__main" onClick={() => (v.locked ? openWalletPanel('unlock') : void connectBuiltin())} data-testid="ow-open">
          {v.locked ? 'Unlock Omega Wallet' : 'Use Omega Wallet'}
        </button>
      </div>
    );
  }
  return (
    <div className="ow-entry">
      <button type="button" className="om-btn om-btn--ink om-btn--sm ow-entry__main" onClick={() => openWalletPanel('create')} data-testid="ow-create">
        Create wallet
      </button>
      <button type="button" className="om-btn om-btn--outline om-btn--sm" onClick={() => openWalletPanel('import')} data-testid="ow-import">
        Import wallet
      </button>
    </div>
  );
}

/** Lock state + quick actions while the built-in wallet is the connected one. */
export function OmegaWalletStatus() {
  const v = useKeystore();
  const w = useWallet();
  if (w.selected !== BUILTIN_WALLET_UUID || !v.exists) return null;
  return (
    <div className="ow-status">
      <span className={cx('ow-dot', v.locked ? 'is-locked' : 'is-open')} aria-hidden="true" />
      <span className="ow-status__t">{v.locked ? 'Locked' : 'Unlocked'}</span>
      {v.locked ? (
        <button type="button" className="om-btn om-btn--quiet om-btn--sm" onClick={() => openWalletPanel('unlock')}>
          Unlock
        </button>
      ) : (
        <button type="button" className="om-btn om-btn--quiet om-btn--sm" onClick={() => void builtinKeystore().lock()} data-testid="ow-lock">
          Lock
        </button>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------ host */

/** Mounted once in the shell: setup, unlock and approval dialogs. */
export function OmegaWalletHost() {
  const panel = useStore(walletPanel);
  const ap = useStore(builtinWallet().approvals);
  const [seenSetup, setSeenSetup] = useState(ap.needsSetup);
  useEffect(() => {
    if (ap.needsSetup !== seenSetup) {
      setSeenSetup(ap.needsSetup);
      openWalletPanel('choose');
    }
  }, [ap.needsSetup, seenSetup]);
  const req = ap.requests[0];
  const close = () => openWalletPanel(null);
  return (
    <>
      {panel === 'choose' ? <ChooseDialog onClose={close} /> : null}
      {panel === 'create' ? <CreateDialog onClose={close} /> : null}
      {panel === 'import' ? <ImportDialog onClose={close} /> : null}
      {panel === 'unlock' ? <UnlockDialog onClose={close} /> : null}
      {panel === 'other' ? <ConnectWalletDialog onClose={close} /> : null}
      {req ? <ApprovalSheet key={req.id} req={req} waiting={ap.requests.length} /> : null}
    </>
  );
}

/** Pick which wallet to connect: Omega Wallet first (when it exists in this browser), then the browser wallets. */
/**
 * After a wallet connects, move it to the network this page uses (Robinhood Chain mainnet by default). If the wallet
 * does not know the chain yet, offer to add it (adding also switches). A refusal is fine: the wallet card then shows
 * "Switch to …".
 */
export async function ensureWalletNetwork(): Promise<void> {
  const ctl = walletController();
  const want = ENV_INFO[settingsStore.get().environment].chainId;
  const st = ctl.store.get();
  if (st.status !== 'connected' || st.chainId === want || st.selected === BUILTIN_WALLET_UUID) return;
  try {
    await ctl.switchNetwork(want);
  } catch (e) {
    if ((e as { code?: string })?.code !== 'chain_not_added') return;
    try {
      await ctl.addNetwork(want);
      if (ctl.store.get().chainId !== want) await ctl.switchNetwork(want);
    } catch {
      /* declined in the wallet */
    }
  }
}

const isMobile = () => typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);

/** Wallet apps that can open this page in their own browser (their wallet is built in there). */
const MOBILE_APPS: { id: string; name: string; color: string; href: (url: string) => string }[] = [
  { id: 'metamask', name: 'MetaMask', color: '#f6851b', href: (u) => `https://metamask.app.link/dapp/${u.replace(/^https?:\/\//, '')}` },
  { id: 'trust', name: 'Trust Wallet', color: '#0500ff', href: (u) => `https://link.trustwallet.com/open_url?coin_id=60&url=${encodeURIComponent(u)}` },
  { id: 'coinbase', name: 'Coinbase Wallet', color: '#0052ff', href: (u) => `https://go.cb-w.com/dapp?cb_url=${encodeURIComponent(u)}` },
  { id: 'okx', name: 'OKX Wallet', color: '#111111', href: (u) => `https://www.okx.com/download?deeplink=${encodeURIComponent(`okx://wallet/dapp/url?dappUrl=${encodeURIComponent(u)}`)}` },
];

/** Pick which wallet to connect: Omega Wallet first (when it exists in this browser), then the browser wallets. */
function ConnectWalletDialog({ onClose }: { onClose: () => void }) {
  const w = useWallet();
  const ks = useKeystore();
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const others = w.wallets.filter((x) => x.uuid !== BUILTIN_WALLET_UUID);
  const injected = others.filter((x) => x.uuid !== 'walletconnect-reown');
  const mobile = isMobile();
  const here = typeof location !== 'undefined' ? location.href : '';
  const connect = async (uuid: string) => {
    // WalletConnect opens its own QR / wallet-app window; this dialog sits in the top layer and would cover it, so it
    // closes first. A failure then shows under the wallet button in the sidebar / sheet (walletController error).
    const wc = uuid === 'walletconnect-reown';
    if (wc) onClose();
    setBusy(uuid);
    setErr(null);
    try {
      await walletController().connect(uuid);
      const st = walletController().store.get();
      if (st.status === 'connected') {
        if (!wc) onClose();
        await ensureWalletNetwork();
      } else if (st.error) setErr(st.error.message);
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <Dialog open onClose={onClose} title="Connect a wallet" kicker="Wallet" className="ow-dialog">
      <div className="w-stack">
        <div className="ow-choices">
          {ks.loaded && ks.exists ? (
            <button type="button" className="ow-choice ow-choice--wallet" onClick={() => (ks.locked ? openWalletPanel('unlock') : void connect(BUILTIN_WALLET_UUID))} disabled={!!busy}>
              <span className="ow-choice__logo ow-choice__logo--omega" aria-hidden="true">Ω</span>
              <span className="ow-choice__t">
                <b>Omega Wallet</b>
                <span>{ks.locked ? 'Unlock with your password' : 'Stored in this browser'}</span>
              </span>
            </button>
          ) : null}
          {others.map((x) => {
            const wc = x.uuid === 'walletconnect-reown';
            const sub = busy === x.uuid ? 'Open your wallet and approve…' : wc ? (mobile ? 'Connect a wallet app on this phone' : 'Scan with your phone') : null;
            return (
              <button key={x.uuid} type="button" className="ow-choice ow-choice--wallet" onClick={() => void connect(x.uuid)} disabled={!!busy} data-testid="connect-wallet-option">
                <img className="ow-choice__logo" src={x.icon} alt="" width={32} height={32} />
                <span className="ow-choice__t">
                  <b>{x.name}</b>
                  {sub ? <span>{sub}</span> : null}
                </span>
              </button>
            );
          })}
        </div>
        {mobile && injected.length === 0 ? (
          <>
            <p className="ow-sub">Open Omega in your wallet app</p>
            <div className="ow-choices">
              {MOBILE_APPS.map((a) => (
                <a key={a.id} className="ow-choice ow-choice--wallet" href={a.href(here)} rel="noopener noreferrer nofollow" data-testid="open-in-wallet-app">
                  <span className="ow-choice__logo ow-choice__logo--app" style={{ background: a.color }} aria-hidden="true">
                    {a.name[0]}
                  </span>
                  <span className="ow-choice__t">
                    <b>{a.name}</b>
                  </span>
                </a>
              ))}
            </div>
          </>
        ) : null}
        {!mobile && others.length === 0 ? (
          <p className="ow-lede">
            No wallet extension found in this browser. Install one and reload the page, or{' '}
            <button type="button" className="om-link" onClick={() => openWalletPanel('create')}>
              create an Omega Wallet
            </button>
            .
          </p>
        ) : null}
        {err ? (
          <p className="ow-err" role="alert">
            {err}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}

function ChooseDialog({ onClose }: { onClose: () => void }) {
  return (
    <Dialog open onClose={onClose} title="Set up a wallet" kicker="Omega Wallet" className="ow-dialog">
      <div className="w-stack">
        <p className="ow-lede">Use Omega right here in your browser. Nothing to install.</p>
        <div className="ow-choices">
          <button type="button" className="ow-choice" onClick={() => openWalletPanel('create')}>
            <b>Create a new wallet</b>
            <span>Get a new recovery phrase and your first account.</span>
          </button>
          <button type="button" className="ow-choice" onClick={() => openWalletPanel('import')}>
            <b>Import a wallet</b>
            <span>Use a recovery phrase or a private key you already have.</span>
          </button>
          <button type="button" className="ow-choice" onClick={() => openWalletPanel('other')}>
            <b>Connect another wallet</b>
            <span>A browser wallet you already use, or WalletConnect.</span>
          </button>
        </div>
        <p className="ow-fine">{STORED_HERE}</p>
      </div>
    </Dialog>
  );
}

/** Why a new password is refused (short), or null. Empty input shows nothing. */
const pwProblem = (pw: string) => (pw ? passphraseProblem(ROLE_DEVICE, pw) : 'empty');

function NewPassword({ pw, setPw, pw2, setPw2 }: { pw: string; setPw: (v: string) => void; pw2: string; setPw2: (v: string) => void }) {
  // Too short says so right away; other problems (a common password) once it is long enough to judge.
  const problem = !pw ? null : pw.length < 10 ? 'Must be at least 10 characters' : pwProblem(pw);
  return (
    <>
      <PasswordInput label="Password" value={pw} onChange={setPw} autoComplete="new-password" testId="ow-password" error={problem} />
      <PasswordInput label="Password again" value={pw2} onChange={setPw2} autoComplete="new-password" testId="ow-password2" error={pw2 && pw !== pw2 ? 'The passwords are not the same.' : null} />
    </>
  );
}

function CreateDialog({ onClose }: { onClose: () => void }) {
  const [step, setStep] = useState<'password' | 'phrase' | 'check' | 'done'>('password');
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  // Always 24 words: the same words also back up the quantum-safe vault, and 12 words are too few for that.
  const size = 24 as const;
  const v = useView();
  const [vault, setVault] = useState<VaultRecord | null>(null);
  const [vaultNote, setVaultNote] = useState<string | null>(null);
  const [busyText, setBusyText] = useState<string | null>(null);
  const [words, setWords] = useState<string[]>([]);
  const [wrote, setWrote] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [answers, setAnswers] = useState<Record<number, string>>({});
  const positions = useMemo(() => {
    if (!words.length) return [];
    const out = new Set<number>();
    const r = crypto.getRandomValues(new Uint32Array(16));
    for (const x of r) if (out.size < 3) out.add(x % words.length);
    return [...out].sort((a, b) => a - b);
  }, [words]);
  // A closed dialog keeps no copy of the phrase or the password.
  useEffect(() => () => (setWords([]), setPw(''), setPw2('')), []);
  const close = () => {
    setWords([]);
    onClose();
  };
  const create = async () => {
    setErr(null);
    if (pw !== pw2) return setErr('The passwords are not the same.');
    setBusy(true);
    await nextPaint();
    try {
      const w = await builtinKeystore().create(pw, size);
      // One phrase for wallet and vault: set the vault up now, while the password is at hand (nothing on chain yet).
      if (vaultFactoryFor(v.chainId, null)) {
        try {
          setVault(await setupWordsVault({ mnemonic: w.join(' '), password: pw, chainId: v.chainId, label: 'My vault', days: 7, backup: 'wallet', owner: hdAddress(w.join(' '), 0), onStep: setBusyText }));
        } catch (e) {
          setVaultNote(`Your wallet is ready, but the vault could not be set up just now (${errText(e)}). You can set it up later on the Vaults page.`);
        }
      }
      setBusyText(null);
      setWords(w);
      setPw('');
      setPw2('');
      setStep('phrase');
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };
  const check = async () => {
    setErr(null);
    try {
      const ok = await builtinKeystore().backupVerify(positions.map((i) => ({ index: i, word: answers[i] ?? '' })));
      if (!ok) return setErr('At least one word does not match. Check your paper copy and try again.');
      if (vault) markWordsChecked(vault, patchVault);
      setWords([]);
      setStep('done');
      await connectBuiltin();
    } catch (e) {
      setErr(errText(e));
    }
  };
  const later = async () => {
    setWords([]);
    await connectBuiltin();
    close();
  };
  return (
    <Dialog open onClose={close} dismissOnBackdrop={false} title={step === 'password' ? 'Create a wallet' : step === 'phrase' ? 'Write down your recovery phrase' : step === 'check' ? 'Check your copy' : 'Your wallet is ready'} kicker="Omega Wallet" className="ow-dialog" lazy>
      {step === 'password' ? (
        <form className="w-stack" onSubmit={(e) => (e.preventDefault(), void create())}>
          <NewPassword pw={pw} setPw={setPw} pw2={pw2} setPw2={setPw2} />
          <p className="ow-fine">You get 24 words. They back up your wallet and your quantum-safe vault.</p>
          {err ? <p className="ow-err" role="alert">{err}</p> : null}
          <Button variant="ink" type="submit" busy={busy} disabled={busy || !!pwProblem(pw) || pw !== pw2} data-testid="ow-create-submit">
            {busy ? 'Creating…' : 'Create wallet'}
          </Button>
          {busyText ? <p className="ow-fine" role="status">{busyText}</p> : null}
        </form>
      ) : step === 'phrase' ? (
        <div className="w-stack notranslate" translate="no">
          <p className="ow-warn">{ONLY_BACKUP} Write the words on paper, in order. Do not take a screenshot or paste them anywhere.{vault ? ' They also restore your vault.' : ''}</p>
          <ol className="ow-words notranslate" translate="no" data-testid="ow-words">
            {words.map((w, i) => (
              <li key={i}>
                <span className="ow-words__n">{i + 1}</span>
                <span className="ow-words__w">{w}</span>
              </li>
            ))}
          </ol>
          <label className="w-check">
            <input type="checkbox" checked={wrote} onChange={(e) => setWrote(e.target.checked)} data-testid="ow-wrote" />
            <span>I wrote down all {words.length} words in order.</span>
          </label>
          <div className="w-row">
            <Button variant="ink" disabled={!wrote} onClick={() => setStep('check')} data-testid="ow-to-check" arrow>
              Next
            </Button>
          </div>
        </div>
      ) : step === 'check' ? (
        <form className="w-stack notranslate" translate="no" onSubmit={(e) => (e.preventDefault(), void check())}>
          <p className="ow-lede">Type these words from your paper copy.</p>
          {positions.map((i) => (
            <Field key={i} label={`Word ${i + 1}`}>
              {(c) => <input {...c} className="om-input" autoComplete="off" autoCapitalize="none" spellCheck={false} value={answers[i] ?? ''} onChange={(e) => setAnswers((a) => ({ ...a, [i]: e.target.value }))} data-testid={`ow-check-${i}`} />}
            </Field>
          ))}
          {err ? <p className="ow-err" role="alert">{err}</p> : null}
          <div className="w-row">
            <Button variant="ink" type="submit" data-testid="ow-check-submit">
              Check
            </Button>
            <Button variant="quiet" onClick={() => setStep('phrase')}>
              Show the words again
            </Button>
            <Button variant="quiet" onClick={() => void later()}>
              Check later
            </Button>
          </div>
        </form>
      ) : (
        <div className="w-stack">
          <p className="ow-lede">Backup checked. Your wallet is connected to Omega and ready to use.</p>
          {vault ? (
            <p className="ow-fine" data-testid="ow-vault-ready">
              Your quantum-safe vault is ready too: <span className="om-data">{vault.predicted?.slice(0, 6)}…{vault.predicted?.slice(-4)}</span>. Add a little ETH to your wallet, then press Activate vault on the Vaults page. This vault only shows in this browser. To use it on another device, press Import vault there and type your 24 words.
            </p>
          ) : vaultNote ? (
            <p className="ow-fine">{vaultNote}</p>
          ) : null}
          <p className="ow-fine">To receive funds, open Receive. The wallet locks itself after 15 minutes without use, when you close or reload this tab, and when you lock it.</p>
          <Button variant="ink" onClick={close} data-testid="ow-done">
            Done
          </Button>
        </div>
      )}
    </Dialog>
  );
}

function ImportDialog({ onClose }: { onClose: () => void }) {
  const [kind, setKind] = useState<'mnemonic' | 'privateKey'>('mnemonic');
  const [secret, setSecret] = useState('');
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => () => (setSecret(''), setPw(''), setPw2('')), []);
  const submit = async () => {
    setErr(null);
    if (pw !== pw2) return setErr('The passwords are not the same.');
    setBusy(true);
    await nextPaint();
    try {
      await builtinKeystore().importSecret(pw, kind, secret);
      setSecret('');
      setPw('');
      setPw2('');
      await connectBuiltin();
      onClose();
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open onClose={onClose} dismissOnBackdrop={false} title="Import a wallet" kicker="Omega Wallet" className="ow-dialog" lazy>
      <form className="w-stack" onSubmit={(e) => (e.preventDefault(), void submit())}>
        <div className="g-seg" role="group" aria-label="What to import">
          <button type="button" aria-pressed={kind === 'mnemonic'} onClick={() => (setKind('mnemonic'), setSecret(''))}>
            Recovery phrase
          </button>
          <button type="button" aria-pressed={kind === 'privateKey'} onClick={() => (setKind('privateKey'), setSecret(''))}>
            Private key
          </button>
        </div>
        <Field label={kind === 'mnemonic' ? 'Recovery phrase (12 or 24 words)' : 'Private key (64 hex characters)'} hint="Only type this on a device you trust. It stays in this browser, encrypted with your password.">
          {(c) =>
            kind === 'mnemonic' ? (
              <textarea {...c} className="om-input ow-secret notranslate" translate="no" rows={3} autoComplete="off" autoCapitalize="none" spellCheck={false} value={secret} onChange={(e) => setSecret(e.target.value)} data-testid="ow-secret" />
            ) : (
              // Same height as the phrase box, so the dialog does not resize when switching tabs.
              <div className="ow-secret-stack">
                <textarea className="om-input ow-secret" rows={3} aria-hidden="true" tabIndex={-1} readOnly value="" />
                <input {...c} className="om-input" type="password" autoComplete="off" spellCheck={false} value={secret} onChange={(e) => setSecret(e.target.value)} data-testid="ow-secret" />
              </div>
            )
          }
        </Field>
        <NewPassword pw={pw} setPw={setPw} pw2={pw2} setPw2={setPw2} />
        {err ? <p className="ow-err" role="alert">{err}</p> : null}
        <Button variant="ink" type="submit" busy={busy} disabled={busy || !secret.trim() || !!pwProblem(pw) || pw !== pw2} data-testid="ow-import-submit">
          {busy ? 'Importing…' : 'Import wallet'}
        </Button>
      </form>
    </Dialog>
  );
}

function UnlockForm({ onDone, submitLabel = 'Unlock', testId = 'ow-unlock-submit' }: { onDone: () => void | Promise<void>; submitLabel?: string; testId?: string }) {
  const [pw, setPw] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const submit = async () => {
    setErr(null);
    setBusy(true);
    await nextPaint();
    try {
      await builtinKeystore().unlock(pw);
      setPw('');
      await onDone();
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="w-stack" onSubmit={(e) => (e.preventDefault(), void submit())}>
      <PasswordInput label="Password" value={pw} onChange={setPw} testId="ow-unlock-password" error={err} />
      <Button variant="ink" type="submit" busy={busy} disabled={busy || !pw} data-testid={testId}>
        {busy ? 'Unlocking…' : submitLabel}
      </Button>
    </form>
  );
}

function UnlockDialog({ onClose }: { onClose: () => void }) {
  return (
    <Dialog open onClose={onClose} title="Unlock Omega Wallet" kicker="Omega Wallet" className="ow-dialog" lazy>
      <div className="w-stack">
        <UnlockForm
          onDone={async () => {
            if (walletController().store.get().selected !== BUILTIN_WALLET_UUID || walletController().store.get().status !== 'connected') await connectBuiltin();
            onClose();
          }}
        />
        <p className="ow-fine">Forgot the password? It cannot be reset. Remove the wallet in Settings and import it again with your recovery phrase.</p>
      </div>
    </Dialog>
  );
}

/* ------------------------------------------------------------------------------------------------ approval */

const TITLE: Record<SignRequest['method'], string> = { eth_sendTransaction: 'Approve transaction', personal_sign: 'Sign message', eth_signTypedData_v4: 'Sign data' };
const VERDICT: Record<string, string> = { ok: 'No known risk found', caution: 'Check carefully', high: 'High risk' };
/** The Approve button stays off this long after the sheet opens, the page regains focus, or the fee arrives. */
export const APPROVE_ARM_MS = 600;

function TokenAmount({ s, meta, kind }: { s: TxSummary; meta: TokenMeta | null | undefined; kind: 'amount' | 'allowance' }) {
  if (kind === 'allowance' && s.unlimited) return <b data-testid="ow-allowance">Unlimited{meta?.symbol ? ` ${meta.symbol}` : ''}</b>;
  if (meta === undefined) return <span className="ow-fine">Reading…</span>;
  return <span className="om-data ow-wrap" data-testid={kind === 'amount' ? 'ow-amount' : 'ow-allowance'}>{tokenAmountText(s.amount!, meta, s.token)}</span>;
}

function Row({ k, children }: { k: string; children: ReactNode }) {
  return (
    <div className="ow-row">
      <dt>{k}</dt>
      <dd>{children}</dd>
    </div>
  );
}

function ApprovalSheet({ req, waiting }: { req: SignRequest; waiting: number }) {
  const v = useKeystore();
  const w = builtinWallet();
  const { toast } = useFeedback();
  const [quote, setQuote] = useState<FeeQuote | null>(null);
  // `fails`: the fee check ran the transaction and it would revert (retrying the fee read will not help).
  const [quoteErr, setQuoteErr] = useState<{ message: string; detail?: string; fails?: boolean } | null>(null);
  const [ack, setAck] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<{ message: string; detail?: string } | null>(null);
  const isTx = req.method === 'eth_sendTransaction';
  const high = req.screening.verdict === 'high';
  const account = v.accounts.find((a) => a.address.toLowerCase() === req.account.toLowerCase());
  const chain = getReadableChain(req.chainId);
  const loadQuote = (fresh = false) => {
    setQuoteErr(null);
    setQuote(null);
    w.feeQuote(req.id, fresh).then(setQuote, (e) => setQuoteErr({ ...errOf(e), fails: e instanceof WalletError && e.code === 'conflict' }));
  };
  useEffect(() => {
    if (isTx) loadQuote();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [req.id]);
  const sum = req.summary;
  // Token symbol + decimals for the amount row (undefined while reading, null when it cannot be read).
  const [meta, setMeta] = useState<TokenMeta | null | undefined>(undefined);
  useEffect(() => {
    if (!sum?.token || sum.amount === undefined) return;
    let live = true;
    w.tokenMeta(req.chainId, sum.token).then((m) => live && setMeta(m), () => live && setMeta(null));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [req.id]);
  // A click aimed at something else must not land on Approve: it arms only after a short pause once the sheet opens,
  // the page gets focus back, or the fee (which can move the button) arrives.
  const [armed, setArmed] = useState(false);
  const [armKey, setArmKey] = useState(0);
  useEffect(() => {
    setArmed(false);
    const t = setTimeout(() => setArmed(true), APPROVE_ARM_MS);
    return () => clearTimeout(t);
  }, [armKey, quote]);
  useEffect(() => {
    const rearm = () => setArmKey((n) => n + 1);
    const vis = () => document.visibilityState === 'visible' && rearm();
    window.addEventListener('focus', rearm);
    document.addEventListener('visibilitychange', vis);
    return () => {
      window.removeEventListener('focus', rearm);
      document.removeEventListener('visibilitychange', vis);
    };
  }, []);
  const approve = async () => {
    setErr(null);
    setBusy(true);
    try {
      const out = await w.decide(req.id, { approve: true, ...(quote ? { maxFeeWei: quote.maxFeeWei } : {}) });
      // Transactions: the page that asked shows the status (one toast per transaction, "Sent" → "Confirmed").
      if (!isTx) toast({ title: 'Signed', body: 'Signed with your Omega Wallet.' });
      else if (out.status === 'approved' && out.landedLate) toast({ title: 'It went through', body: 'The network was slow to answer, but it has your transaction. Confirming now.' });
    } catch (e) {
      setErr(errOf(e));
      if (isTx) loadQuote(true);
    } finally {
      setBusy(false);
    }
  };
  const reject = () => void w.decide(req.id, { approve: false }).catch(() => undefined);
  const canApprove = armed && !v.locked && !busy && req.status === 'pending' && (!isTx || !!quote) && (!high || ack);
  // Say why the main button is off (never a silent grey button).
  const why = busy || req.status === 'signing' ? null : v.locked ? 'Unlock the wallet above to approve.' : isTx && quoteErr ? (quoteErr.fails ? 'Reject this, then start again in the app.' : 'The network fee could not be read. Try again.') : isTx && !quote ? 'Reading the network fee…' : high && !ack ? 'Tick the box above to approve a high-risk request.' : null;
  return (
    <Sheet open onClose={reject} dismissOnBackdrop={false} title={TITLE[req.method]} kicker={`Omega Wallet · Omega app${waiting > 1 ? ` · ${waiting} waiting` : ''}`} className="ow-dialog ow-approval">
      <div className="w-stack" data-testid="ow-approval">
        <dl className="ow-rows">
          <Row k="Account">
            {account?.label ?? 'Account'} <span className="om-data">{short(req.account)}</span>
          </Row>
          <Row k="Network">{chain?.name ?? `Chain ${req.chainId}`}</Row>
          {req.tx ? (
            <>
              <Row k="Action">
                <span data-testid="ow-action">{sum?.action ?? 'Contract call'}</span>
                {sum?.contract ? <span className="ow-fine"> · {sum.contract}</span> : !sum?.action && sum?.selector ? <span className="om-data ow-fine"> · {sum.selector}</span> : null}
              </Row>
              <Row k="To">
                <span className="om-data ow-wrap" title={req.tx.to} data-testid="ow-to">
                  {req.tx.to}
                </span>
              </Row>
              {sum?.recipient ? (
                <Row k="Recipient">
                  <span data-testid="ow-recipient">
                    <Address address={sum.recipient} full />
                  </span>
                </Row>
              ) : null}
              {sum?.spender ? (
                <Row k="Spender">
                  <span data-testid="ow-spender">
                    <Address address={sum.spender} full />
                  </span>
                </Row>
              ) : null}
              {sum?.amount !== undefined && sum.kind !== 'set_approval_for_all' ? (
                <Row k={sum.spender ? 'Allowance' : 'Amount'}>
                  <TokenAmount s={sum} meta={meta} kind={sum.spender ? 'allowance' : 'amount'} />
                </Row>
              ) : null}
              {sum?.kind === 'set_approval_for_all' ? <Row k="Allowance">{sum.approved === false ? 'None' : <b data-testid="ow-allowance">All tokens of this collection</b>}</Row> : null}
              {req.tx.value !== '0' ? <Row k="Sends">{formatEther(BigInt(req.tx.value))} ETH</Row> : null}
              <Row k="Network fee">
                {quote ? (
                  `at most ${Number(formatEther(BigInt(quote.maxFeeWei))).toPrecision(3)} ETH`
                ) : quoteErr ? (
                  <div data-testid="ow-quote-err">
                    <span className="ow-err">
                      {quoteErr.message}{' '}
                      {quoteErr.fails ? null : (
                        <button type="button" className="om-linkbtn" onClick={() => loadQuote(true)}>
                          Try again
                        </button>
                      )}
                    </span>
                    <ErrorDetail detail={quoteErr.detail} />
                  </div>
                ) : (
                  <span className="ow-fine" role="status">
                    Reading…
                  </span>
                )}
              </Row>
            </>
          ) : null}
          {req.message ? (
            <Row k="Message">
              <pre className="ow-msg notranslate" translate="no">{req.message.utf8 ?? req.message.hex}</pre>
            </Row>
          ) : null}
          {req.typedData ? (
            <Row k="Data">
              <span>
                {req.typedData.primaryType} for {String((req.typedData.domain as { name?: unknown }).name ?? 'a contract')}
              </span>
              <details className="ow-details">
                <summary>Show all fields</summary>
                <pre className="ow-msg notranslate" translate="no">{JSON.stringify(req.typedData.message, null, 2)}</pre>
              </details>
            </Row>
          ) : null}
        </dl>
        <section className={cx('ow-check', `is-${req.screening.verdict}`)} aria-label="Safety check" data-testid="ow-verdict" data-verdict={req.screening.verdict}>
          {/* One line; the findings open on demand (always open unless nothing was found). */}
          <details open={req.screening.verdict !== 'ok'}>
            <summary className="ow-check__h">
              <b>{VERDICT[req.screening.verdict]}</b>
              <span className="ow-fine"> · checked on this device{req.screening.findings.length ? ` · ${req.screening.findings.length} note${req.screening.findings.length > 1 ? 's' : ''}` : ''}</span>
            </summary>
            {req.screening.findings.length ? (
              <ul className="ow-findings">
                {req.screening.findings.map((f, i) => (
                  <li key={i} className={`is-${f.severity}`}>
                    <span className="ow-sev">{f.severity}</span> {f.message}
                  </li>
                ))}
              </ul>
            ) : null}
          </details>
        </section>
        {high ? (
          <label className="w-check">
            <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} data-testid="ow-risk-ack" />
            <span>I understand the risk and still want to sign.</span>
          </label>
        ) : null}
        {v.locked ? (
          <div className="ow-locked">
            <p className="ow-fine">The wallet is locked. Unlock it to approve.</p>
            <UnlockForm onDone={() => undefined} submitLabel="Unlock" testId="ow-approval-unlock" />
          </div>
        ) : null}
        {err ? (
          <div role="alert" data-testid="ow-send-err">
            <p className="ow-err">{err.message}</p>
            <ErrorDetail detail={err.detail} />
          </div>
        ) : null}
        <div className="w-row ow-actions">
          <Button variant="outline" onClick={reject} disabled={busy || req.status !== 'pending'} data-testid="ow-reject">
            Reject
          </Button>
          <Button variant="ink" onClick={() => void approve()} disabled={!canApprove} busy={busy || req.status === 'signing'} data-testid="ow-approve">
            {busy ? (isTx ? 'Sending…' : 'Signing…') : isTx ? 'Approve and send' : 'Sign'}
          </Button>
        </div>
        <p className="ow-fine" data-testid="ow-approve-why" aria-live="polite">
          {why ?? `Nothing is signed until you press ${isTx ? 'Approve and send' : 'Sign'}.`}
        </p>
      </div>
    </Sheet>
  );
}

/* ------------------------------------------------------------------------------------------------ settings */

export function OmegaWalletSettings() {
  const v = useKeystore();
  const w = useWallet();
  const ks = builtinKeystore();
  const { toast } = useFeedback();
  const [dialog, setDialog] = useState<null | 'reveal' | 'password' | 'remove' | 'importKey'>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [label, setLabel] = useState('');
  const run = (f: () => Promise<unknown>, ok?: string) => void f().then(() => ok && toast({ title: ok }), (e) => toast({ title: 'Omega Wallet', body: errText(e), timeout: 0 }));
  if (!v.loaded) return null;
  if (!v.exists) {
    return (
      <div className="w-stack" data-testid="ow-settings">
        <p className="ow-lede">Create a wallet here, or import one. Nothing to install.</p>
        <div className="w-row">
          <Button variant="ink" size="sm" onClick={() => openWalletPanel('create')}>
            Create wallet
          </Button>
          <Button variant="outline" size="sm" onClick={() => openWalletPanel('import')}>
            Import wallet
          </Button>
        </div>
      </div>
    );
  }
  const usingBuiltin = w.selected === BUILTIN_WALLET_UUID && w.status === 'connected';
  return (
    <div className="w-stack" data-testid="ow-settings">
      <p className="ow-fine">{STORED_HERE} {ONLY_BACKUP}</p>
      {!v.backedUp && v.hasMnemonic ? <p className="ow-warn">Your recovery phrase has not been checked yet. Show it below and keep a paper copy.</p> : null}
      <div className="w-row">
        <span className={cx('ow-dot', v.locked ? 'is-locked' : 'is-open')} aria-hidden="true" />
        <b>{v.locked ? 'Locked' : 'Unlocked'}</b>
        {v.locked ? (
          <Button variant="outline" size="sm" onClick={() => openWalletPanel('unlock')}>
            Unlock
          </Button>
        ) : (
          <Button variant="outline" size="sm" onClick={() => run(() => ks.lock(), 'Wallet locked')} data-testid="ow-lock-now">
            Lock now
          </Button>
        )}
        {!usingBuiltin && !v.locked ? (
          <Button variant="quiet" size="sm" onClick={() => run(connectBuiltin)}>
            Use it in Omega
          </Button>
        ) : null}
      </div>
      <ul className="ow-accounts" aria-label="Accounts">
        {v.accounts.map((a) => {
          const sel = v.selected?.toLowerCase() === a.address.toLowerCase();
          return (
            <li key={a.address} className={cx(sel && 'is-selected')}>
              {renaming === a.address ? (
                <form className="w-row" onSubmit={(e) => (e.preventDefault(), run(() => ks.rename(a.address, label)), setRenaming(null))}>
                  <input className="om-input ow-rename" aria-label="Account name" value={label} maxLength={40} onChange={(e) => setLabel(e.target.value)} />
                  <Button variant="outline" size="sm" type="submit">
                    Save
                  </Button>
                </form>
              ) : (
                <span className="ow-acct">
                  <b>{a.label}</b> <span className="om-data">{a.address}</span> {a.kind === 'imported' ? <span className="ow-tag">imported key</span> : null}
                </span>
              )}
              <span className="w-row">
                {sel ? <span className="ow-tag">in use</span> : (
                  <Button variant="quiet" size="sm" onClick={() => run(() => ks.select(a.address))}>
                    Use
                  </Button>
                )}
                <Button variant="quiet" size="sm" onClick={() => (setRenaming(a.address), setLabel(a.label))}>
                  Rename
                </Button>
              </span>
            </li>
          );
        })}
      </ul>
      <div className="w-row">
        {v.hasMnemonic ? (
          <Button variant="outline" size="sm" disabled={v.locked} onClick={() => run(() => ks.addAccount(), 'Account added')} data-testid="ow-add-account">
            Add account
          </Button>
        ) : null}
        <Button variant="outline" size="sm" disabled={v.locked} onClick={() => setDialog('importKey')}>
          Import a private key
        </Button>
        {v.locked ? <span className="ow-fine">Unlock to add accounts.</span> : null}
      </div>
      <Field label="Lock automatically after" hint="The wallet also locks when you close or reload this tab.">
        {(c) => (
          <select {...c} className="om-input ow-select" value={v.idleMinutes} onChange={(e) => run(() => ks.setIdleMinutes(Number(e.target.value)), 'Auto-lock time saved')}>
            {IDLE_CHOICES_MIN.map((m) => (
              <option key={m} value={m}>
                {m === 60 ? '1 hour' : `${m} minute${m === 1 ? '' : 's'}`} without use
              </option>
            ))}
          </select>
        )}
      </Field>
      <div className="w-row">
        {v.hasMnemonic ? (
          <Button variant="outline" size="sm" onClick={() => setDialog('reveal')} data-testid="ow-reveal">
            Show recovery phrase
          </Button>
        ) : null}
        <Button variant="outline" size="sm" onClick={() => setDialog('password')}>
          Change password
        </Button>
        <Button variant="quiet" size="sm" onClick={() => setDialog('remove')} data-testid="ow-remove">
          Remove wallet from this browser
        </Button>
      </div>
      {dialog === 'reveal' ? <RevealDialog onClose={() => setDialog(null)} /> : null}
      {dialog === 'password' ? <PasswordDialog onClose={() => setDialog(null)} /> : null}
      {dialog === 'remove' ? <RemoveDialog onClose={() => setDialog(null)} /> : null}
      {dialog === 'importKey' ? <ImportKeyDialog onClose={() => setDialog(null)} /> : null}
    </div>
  );
}

function RevealDialog({ onClose }: { onClose: () => void }) {
  const [pw, setPw] = useState('');
  const [words, setWords] = useState<string[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => () => (setWords(null), setPw('')), []);
  const reveal = async () => {
    setErr(null);
    setBusy(true);
    await nextPaint();
    try {
      setWords(await builtinKeystore().revealPhrase(pw));
      setPw('');
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open onClose={() => (setWords(null), onClose())} title="Your recovery phrase" kicker="Omega Wallet" className="ow-dialog" lazy>
      {words ? (
        <div className="w-stack notranslate" translate="no">
          <p className="ow-warn">Anyone who sees these words can take everything in this wallet. Make sure nobody is watching your screen.</p>
          <ol className="ow-words notranslate" translate="no" data-testid="ow-reveal-words">
            {words.map((w, i) => (
              <li key={i}>
                <span className="ow-words__n">{i + 1}</span>
                <span className="ow-words__w">{w}</span>
              </li>
            ))}
          </ol>
          <Button variant="ink" onClick={() => (setWords(null), onClose())}>
            Hide
          </Button>
        </div>
      ) : (
        <form className="w-stack" onSubmit={(e) => (e.preventDefault(), void reveal())}>
          <p className="ow-fine">Type your password to show the phrase.</p>
          <PasswordInput label="Password" value={pw} onChange={setPw} error={err} testId="ow-reveal-password" />
          <Button variant="ink" type="submit" busy={busy} disabled={busy || !pw} data-testid="ow-reveal-submit">
            Show phrase
          </Button>
        </form>
      )}
    </Dialog>
  );
}

function PasswordDialog({ onClose }: { onClose: () => void }) {
  const [old, setOld] = useState('');
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { toast } = useFeedback();
  const submit = async () => {
    setErr(null);
    if (pw !== pw2) return setErr('The new passwords are not the same.');
    setBusy(true);
    await nextPaint();
    try {
      await builtinKeystore().changePassword(old, pw);
      await resealWalletVaultKeys(old, pw).catch(() => undefined);
      toast({ title: 'Password changed' });
      onClose();
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open onClose={onClose} title="Change password" kicker="Omega Wallet" className="ow-dialog" lazy>
      <form className="w-stack" onSubmit={(e) => (e.preventDefault(), void submit())}>
        <PasswordInput label="Current password" value={old} onChange={setOld} />
        <NewPassword pw={pw} setPw={setPw} pw2={pw2} setPw2={setPw2} />
        {err ? <p className="ow-err" role="alert">{err}</p> : null}
        <Button variant="ink" type="submit" busy={busy} disabled={busy || !old || !!pwProblem(pw) || pw !== pw2}>
          Change password
        </Button>
      </form>
    </Dialog>
  );
}

function ImportKeyDialog({ onClose }: { onClose: () => void }) {
  const [key, setKey] = useState('');
  const [pw, setPw] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { toast } = useFeedback();
  useEffect(() => () => (setKey(''), setPw('')), []);
  const submit = async () => {
    setErr(null);
    setBusy(true);
    await nextPaint();
    try {
      await builtinKeystore().importKey(pw, key);
      toast({ title: 'Account imported' });
      onClose();
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open onClose={onClose} title="Import a private key" kicker="Omega Wallet" className="ow-dialog" lazy>
      <form className="w-stack" onSubmit={(e) => (e.preventDefault(), void submit())}>
        <Field label="Private key (64 hex characters)" hint="Your recovery phrase does not cover imported keys. Keep a separate copy of this key.">
          {(c) => <input {...c} className="om-input" type="password" autoComplete="off" spellCheck={false} value={key} onChange={(e) => setKey(e.target.value)} />}
        </Field>
        <PasswordInput label="Wallet password" value={pw} onChange={setPw} />
        {err ? <p className="ow-err" role="alert">{err}</p> : null}
        <Button variant="ink" type="submit" busy={busy} disabled={busy || !key || !pw}>
          Import
        </Button>
      </form>
    </Dialog>
  );
}

function RemoveDialog({ onClose }: { onClose: () => void }) {
  const [typed, setTyped] = useState('');
  const [ack, setAck] = useState(false);
  const [pw, setPw] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const { toast } = useFeedback();
  useEffect(() => () => setPw(''), []);
  const submit = async () => {
    setErr(null);
    setBusy(true);
    await nextPaint();
    try {
      await builtinKeystore().remove(typed, ack, pw);
      setPw('');
      if (walletController().store.get().selected === BUILTIN_WALLET_UUID) walletController().disconnect();
      toast({ title: 'Wallet removed from this browser' });
      onClose();
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open onClose={onClose} dismissOnBackdrop={false} title="Remove wallet from this browser" kicker="Omega Wallet" className="ow-dialog" lazy>
      <form className="w-stack" onSubmit={(e) => (e.preventDefault(), void submit())}>
        <p className="ow-warn">This deletes the encrypted wallet from this browser. Your funds stay on the blockchain, but you can only reach them again with your recovery phrase (or your private keys). Without them they are lost for good.</p>
        <label className="w-check">
          <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} data-testid="ow-remove-ack" />
          <span>I have my recovery phrase and any imported private keys written down.</span>
        </label>
        <Field label={`Type ${WALLET_REMOVE_TEXT} to confirm`}>
          {(c) => <input {...c} className="om-input" autoComplete="off" value={typed} onChange={(e) => setTyped(e.target.value)} data-testid="ow-remove-text" />}
        </Field>
        <PasswordInput label="Password" value={pw} onChange={setPw} testId="ow-remove-password" />
        {err ? <p className="ow-err" role="alert">{err}</p> : null}
        <div className="w-row">
          <Button variant="outline" onClick={onClose}>
            Keep wallet
          </Button>
          <Button variant="ink" type="submit" busy={busy} disabled={busy || !ack || !pw || typed.trim() !== WALLET_REMOVE_TEXT} data-testid="ow-remove-submit">
            Remove wallet
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

/**
 * The one button a page shows instead of its action while no wallet is connected: unlock the Omega Wallet, use it, or
 * create / connect one. Never a dead grey button.
 */
export function WalletCta({ action = 'continue' }: { action?: string }) {
  void action; // kept for callers; every page now says the same thing
  return (
    <Button variant="ink" arrow data-testid="wallet-cta" onClick={openConnectWallet}>
      Connect wallet
    </Button>
  );
}
