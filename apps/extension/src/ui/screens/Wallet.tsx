/**
 * Built-in wallet screens: create (24 words + backup check), import (words or private key), manage accounts,
 * unlock, connected websites, and the approval window for website requests.
 *
 * Secrets never live here longer than a screen needs them: the background worker generates, encrypts and keeps the
 * keys; this page only shows the words when you ask (password again), and forgets them when you leave or the window
 * loses focus. The password is kept in component state only between "create" and "show words", then cleared.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { OmegaMark } from '@omega/design/glass';
import { useFeeCap } from '../lib/fee.ts';
import { useArmed } from '../lib/armed.ts';
import { Unreadable, snapUnreadable } from './Unreadable.tsx';
import { Address, Button, Field, Receipt, Row, RuledList, Stamp } from '@omega/design';
import { getChain } from '@omega/chain';
import { validateMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english';
import { useApp, useLive } from '../lib/state.tsx';
import { ClientError, send } from '../lib/client.ts';
import type { WalletAccount } from '../lib/types.ts';
import { Note, ScreenHeader, Section, fmt, useNav } from '../parts.tsx';
import { Avatar, Cell, Done, Empty, Group, Icon, Segmented, short } from '../kit.tsx';
import { WcOrigin } from './WalletConnect.tsx';
import { TokenCallRows } from '../tokens.tsx';

const WORDS = new Set(wordlist);
const MIN_PASS = 10;
const s_ = (type: string, payload: Record<string, unknown> = {}) => send(type as never, payload as never);
const msg = (e: unknown) => (e instanceof ClientError ? (e.code === 'bad_passphrase' ? 'Wrong password.' : e.code === 'rate_limited' ? 'Too many tries. Wait a minute and try again.' : e.message) : (e as Error).message);

// ---------------------------------------------------------------------------------------------------- shared bits
function strength(p: string): number {
  let n = 0;
  if (p.length >= MIN_PASS) n++;
  if (p.length >= 14) n++;
  if (/[a-z]/.test(p) && /[A-Z]/.test(p)) n++;
  if (/\d/.test(p) || /[^A-Za-z0-9]/.test(p)) n++;
  if (p.length >= 20) n++;
  return Math.min(4, n);
}

function PasswordPair({ value, onChange, repeat, onRepeat }: { value: string; onChange: (v: string) => void; repeat: string; onRepeat: (v: string) => void }) {
  const st = strength(value);
  return (
    <>
      <Field label="Password" hint={`At least ${MIN_PASS} characters. It unlocks Omega on this computer only.`} error={value && value.length < MIN_PASS ? `Use at least ${MIN_PASS} characters` : undefined}>
        {(p) => <input {...p} type="password" className="om-input" value={value} onChange={(e) => onChange(e.target.value)} autoComplete="new-password" data-testid="w-pass" />}
      </Field>
      <div className="g-strength" aria-hidden="true"><i style={{ width: `${(st / 4) * 100}%` }} /></div>
      <Field label="Repeat password" error={repeat && repeat !== value ? "The two passwords don't match" : undefined}>
        {(p) => <input {...p} type="password" className="om-input" value={repeat} onChange={(e) => onRepeat(e.target.value)} autoComplete="new-password" data-testid="w-pass2" />}
      </Field>
    </>
  );
}

function Steps({ n, of }: { n: number; of: number }) {
  return (
    <div className="g-steps" aria-label={`Step ${n} of ${of}`}>
      {Array.from({ length: of }, (_, i) => <i key={i} className={i < n ? 'is-on' : ''} />)}
    </div>
  );
}

/** Password prompt for a locked wallet. */
export function UnlockWallet({ onUnlocked, compact }: { onUnlocked?: () => void; compact?: boolean }) {
  const [pw, setPw] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const go = async () => {
    setBusy(true);
    setErr(null);
    try {
      await s_('wallet.unlock', { password: pw });
      setPw('');
      onUnlocked?.();
    } catch (e) {
      setErr(msg(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (pw) void go();
      }}
      data-testid="w-unlock"
    >
      {!compact ? <p className="g-sub">Your wallet is locked. Type your password to unlock it on this computer.</p> : null}
      <Field label="Wallet password" error={err ?? undefined}>
        {(p) => <input {...p} type="password" className="om-input" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="current-password" autoFocus data-testid="w-unlock-pass" />}
      </Field>
      <div className="x-actions">
        <Button variant="ink" type="submit" busy={busy} disabled={!pw || busy}>
          Unlock
        </Button>
      </div>
    </form>
  );
}

/** Words behind a tap-to-reveal cover; hidden again when the window loses focus or is hidden. */
export function RevealWords({ words }: { words: string[] }) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const hide = () => setShown(false);
    window.addEventListener('blur', hide);
    document.addEventListener('visibilitychange', hide);
    return () => {
      window.removeEventListener('blur', hide);
      document.removeEventListener('visibilitychange', hide);
    };
  }, []);
  return (
    <div className="g-reveal" onCopy={(e) => e.preventDefault()} style={{ userSelect: shown ? 'none' : 'none' }}>
      <ol className={`g-words ${shown ? '' : 'is-hidden'}`} aria-hidden={!shown} data-testid="w-words">
        {words.map((w, i) => (
          <li key={i}>{shown ? w : '•••••'}</li>
        ))}
      </ol>
      {!shown ? (
        <div className="g-reveal__cover">
          <Icon name="eye" size={26} />
          <b>Make sure nobody can see your screen</b>
          <Button variant="ink" size="sm" onClick={() => setShown(true)} data-testid="w-reveal">
            Show my words
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function pick3(n: number): number[] {
  const out = new Set<number>();
  const r = crypto.getRandomValues(new Uint32Array(12));
  for (const x of r) {
    out.add(x % n);
    if (out.size === 3) break;
  }
  return [...out].sort((a, b) => a - b);
}

/**
 * Ask for 3 random words; the background compares them with the stored phrase (this page never does). `type` picks the
 * worker message: the wallet's phrase (default) or new vault backup words (vault.words.check).
 */
export function Quiz({ count, onDone, onSkip, type = 'wallet.backupVerify' }: { count: number; onDone: () => void; onSkip?: () => void; type?: 'wallet.backupVerify' | 'vault.words.check' }) {
  const idx = useMemo(() => pick3(count), [count]);
  const [vals, setVals] = useState<string[]>(['', '', '']);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const check = async () => {
    setBusy(true);
    setErr(null);
    try {
      const r = await s_(type, { answers: idx.map((index, i) => ({ index, word: vals[i]!.trim().toLowerCase() })) });
      if ((r as { ok?: boolean })?.ok) onDone();
      else setErr("Some words don't match. Look at your written copy and try again.");
    } catch (e) {
      setErr(msg(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div data-testid="w-quiz">
      <p className="g-sub">To be sure your copy is right, type these words from it.</p>
      <div className="g-group" style={{ padding: '4px 14px' }}>
        {idx.map((n, i) => (
          <Field key={n} label={`Word #${n + 1}`}>
            {(p) => <input {...p} className="om-input" value={vals[i]} onChange={(e) => setVals((v) => v.map((x, j) => (j === i ? e.target.value : x)))} autoComplete="off" spellCheck={false} autoCapitalize="none" data-testid={`w-quiz-${i}`} />}
          </Field>
        ))}
        <div style={{ height: 12 }} />
      </div>
      {err ? <Note tone="signal">{err}</Note> : null}
      <div className="x-actions">
        <Button variant="ink" busy={busy} disabled={busy || vals.some((v) => !v.trim())} onClick={() => void check()} data-testid="w-quiz-check">
          Check
        </Button>
        {onSkip ? (
          <Button variant="quiet" onClick={onSkip}>
            I'll do it later
          </Button>
        ) : null}
      </div>
    </div>
  );
}

const PHRASE_WARNING = 'Anyone with these words can take everything. Omega will never ask for them.';

// ---------------------------------------------------------------------------------------------------- create
export function WalletNew({ onDone, embedded }: { onDone?: () => void; embedded?: boolean }) {
  const nav = useNav();
  const [step, setStep] = useState<'intro' | 'password' | 'words' | 'quiz' | 'done'>('intro');
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [words, setWords] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [skipped, setSkipped] = useState(false);
  // Forget the words when this screen goes away.
  useEffect(() => () => setWords(null), []);
  const create = async () => {
    setBusy(true);
    setErr(null);
    try {
      await s_('wallet.create', { password: pw });
      const r = (await s_('wallet.revealPhrase', { password: pw })) as { words: string[] };
      setWords(r.words);
      setPw('');
      setPw2('');
      setStep('words');
    } catch (e) {
      setErr(msg(e));
    } finally {
      setBusy(false);
    }
  };
  const finish = () => {
    setWords(null);
    if (onDone) onDone();
    else nav.go('home');
  };
  const n = step === 'intro' ? 1 : step === 'password' ? 2 : step === 'words' ? 3 : 4;
  const body = (
    <>
      {step !== 'done' ? <Steps n={n} of={4} /> : null}
      {step === 'intro' ? (
        <section data-testid="w-new-intro">
          <h1 className="x-display">A new wallet</h1>
          <p className="g-sub">Omega makes 24 secret words. They <b>are</b> your wallet: with them you can get your money back on any device.</p>
          <div className="g-card" style={{ display: 'grid', gap: 10 }}>
            <ul className="x-ticks">
              <li>Your words are made and locked on this computer, with your password.</li>
              <li>They are never sent anywhere. Not to Omega, not to anyone.</li>
              <li>You write them on paper. That paper is your backup.</li>
            </ul>
          </div>
          <Note tone="signal">{PHRASE_WARNING}</Note>
          <div className="x-actions">
            <Button variant="ink" onClick={() => setStep('password')} data-testid="w-new-start">
              Continue
            </Button>
          </div>
        </section>
      ) : null}
      {step === 'password' ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (pw.length >= MIN_PASS && pw === pw2) void create();
          }}
          data-testid="w-new-password"
        >
          <h1 className="x-display">Choose a password</h1>
          <p className="g-sub">You'll type it to unlock Omega. It can't be reset: if you forget it, you need your 24 words.</p>
          <PasswordPair value={pw} onChange={setPw} repeat={pw2} onRepeat={setPw2} />
          {err ? <Note tone="signal">{err}</Note> : null}
          <div className="x-actions">
            <Button variant="ink" type="submit" busy={busy} disabled={busy || pw.length < MIN_PASS || pw !== pw2} data-testid="w-new-create">
              Create wallet
            </Button>
          </div>
          {busy ? (
            <div className="g-working" role="status">
              <OmegaMark size={44} breathe />
              <p className="x-fine">Locking your keys with your password. This takes a second on purpose: it makes guessing very slow.</p>
            </div>
          ) : null}
        </form>
      ) : null}
      {step === 'words' && words ? (
        <section data-testid="w-new-words">
          <h1 className="x-display">Write these down</h1>
          <p className="g-sub">On paper, in this order. Keep it somewhere safe. Don't take a photo or a screenshot.</p>
          <RevealWords words={words} />
          <Note tone="signal">{PHRASE_WARNING}</Note>
          <div className="x-actions">
            <Button variant="ink" onClick={() => setStep('quiz')} data-testid="w-new-written">
              I wrote them down
            </Button>
          </div>
        </section>
      ) : null}
      {step === 'quiz' ? (
        <section>
          <h1 className="x-display">Check your copy</h1>
          <Quiz count={words?.length ?? 24} onDone={() => { setWords(null); setStep('done'); }} onSkip={() => { setWords(null); setSkipped(true); setStep('done'); }} />
        </section>
      ) : null}
      {step === 'done' ? (
        <section data-testid="w-new-done">
          <Done title="Your wallet is ready">
            <p className="g-sub" style={{ margin: 0 }}>{skipped ? 'Not backed up yet. Omega will remind you until you check your words.' : 'Backed up and checked.'}</p>
          </Done>
          {skipped ? <Note tone="signal">Until you check your backup, keep only small amounts here.</Note> : null}
          <div className="x-actions">
            <Button variant="ink" onClick={finish} data-testid="w-new-finish">
              Start using Omega
            </Button>
          </div>
        </section>
      ) : null}
    </>
  );
  if (embedded) return <div className="x-onb__sec">{body}</div>;
  return (
    <div className="x-screen">
      <ScreenHeader title="New wallet" />
      {body}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------- import
export function WalletImport({ onDone, embedded }: { onDone?: () => void; embedded?: boolean }) {
  const nav = useNav();
  const { snap } = useApp();
  const [kind, setKind] = useState<'mnemonic' | 'privateKey'>('mnemonic');
  const [count, setCount] = useState<12 | 24>(24);
  const [words, setWords] = useState<string[]>(Array(24).fill(''));
  const [key, setKey] = useState('');
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const exists = !!snap?.wallet;
  useEffect(() => () => { setWords(Array(24).fill('')); setKey(''); }, []);
  const list = words.slice(0, count).map((w) => w.trim().toLowerCase());
  const bad = list.map((w) => !!w && !WORDS.has(w));
  const filled = list.every((w) => !!w);
  const phraseOk = filled && !bad.some(Boolean) && validateMnemonic(list.join(' '), wordlist);
  const keyOk = /^(0x)?[0-9a-fA-F]{64}$/.test(key.trim());
  const pwOk = exists ? pw.length > 0 : pw.length >= MIN_PASS && pw === pw2;
  const onWord = (i: number, v: string) => {
    const parts = v.trim().split(/\s+/);
    if (parts.length > 1) {
      // Pasted a whole phrase: spread it over the boxes.
      const n = parts.length >= 24 ? 24 : 12;
      setCount(n as 12 | 24);
      setWords(Array.from({ length: 24 }, (_, j) => parts[j] ?? ''));
      return;
    }
    setWords((w) => w.map((x, j) => (j === i ? v : x)));
  };
  const submit = async () => {
    setBusy(true);
    setErr(null);
    try {
      if (exists) await s_('wallet.importKey', { password: pw, privateKey: key.trim().startsWith('0x') ? key.trim() : `0x${key.trim()}` });
      else await s_('wallet.import', { password: pw, kind, secret: kind === 'mnemonic' ? list.join(' ') : key.trim().startsWith('0x') ? key.trim() : `0x${key.trim()}` });
      setWords(Array(24).fill(''));
      setKey('');
      setPw('');
      setPw2('');
      if (onDone) onDone();
      else nav.go('home');
    } catch (e) {
      setErr(msg(e));
    } finally {
      setBusy(false);
    }
  };
  const body = (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if ((kind === 'mnemonic' ? phraseOk : keyOk) && pwOk) void submit();
      }}
      data-testid="w-import"
    >
      {embedded ? <h1 className="x-display">Bring your wallet</h1> : null}
      <p className="g-sub">Type your recovery words, or paste a private key. They're locked with your password and stay on this computer.</p>
      {exists ? null : <Segmented label="What do you have?" value={kind} onChange={setKind} options={[['mnemonic', 'Recovery words'], ['privateKey', 'Private key']]} testId="w-import-kind" />}
      {exists && kind === 'mnemonic' ? <Note>You already have a wallet here. You can add an extra account from a private key.</Note> : null}
      {kind === 'mnemonic' && !exists ? (
        <>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', margin: '14px 4px 8px' }}>
            <span className="g-label">Your words, in order</span>
            <span className="x-segs" role="radiogroup" aria-label="Number of words">
              {([12, 24] as const).map((n) => (
                <button key={n} type="button" role="radio" aria-checked={count === n} className="x-seg" onClick={() => setCount(n)}>
                  {n} words
                </button>
              ))}
            </span>
          </div>
          <div className="g-wordin" onCopy={(e) => e.preventDefault()}>
            {Array.from({ length: count }, (_, i) => (
              <label key={i}>
                <span>{i + 1}</span>
                <input value={words[i]} onChange={(e) => onWord(i, e.target.value)} className={bad[i] ? 'is-bad' : ''} autoComplete="off" spellCheck={false} autoCapitalize="none" aria-label={`Word ${i + 1}`} data-testid={`w-word-${i}`} />
              </label>
            ))}
          </div>
          <p className="x-fine" role="status">
            {bad.some(Boolean) ? `Word ${bad.findIndex(Boolean) + 1} isn't a recovery word. Check the spelling.` : filled && !phraseOk ? "These words don't fit together (the last word is a check). Check the order and spelling." : phraseOk ? 'These words are valid.' : 'Tip: paste the whole phrase into the first box.'}
          </p>
        </>
      ) : null}
      {kind === 'privateKey' || exists ? (
        <Field label="Private key" hint="64 letters and numbers, maybe starting with 0x." error={key && !keyOk ? "That doesn't look like a private key" : undefined}>
          {(p) => <input {...p} type="password" className="om-input om-data" value={key} onChange={(e) => setKey(e.target.value)} autoComplete="off" spellCheck={false} data-testid="w-key" />}
        </Field>
      ) : null}
      {!exists ? (
        <PasswordPair value={pw} onChange={setPw} repeat={pw2} onRepeat={setPw2} />
      ) : (
        <Field label="Wallet password" hint="Your key is added to the wallet locked with this password.">
          {(p) => <input {...p} type="password" className="om-input" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="current-password" data-testid="w-pass" />}
        </Field>
      )}
      <Note tone="signal">{PHRASE_WARNING}</Note>
      {err ? <Note tone="signal">{err}</Note> : null}
      <div className="x-actions">
        <Button variant="ink" type="submit" busy={busy} disabled={busy || !pwOk || !(kind === 'mnemonic' && !exists ? phraseOk : keyOk)} data-testid="w-import-go">
          {exists ? 'Add account' : 'Import wallet'}
        </Button>
      </div>
    </form>
  );
  if (embedded) return <div className="x-onb__sec">{body}</div>;
  return (
    <div className="x-screen">
      <ScreenHeader title={exists ? 'Import a key' : 'Import wallet'} />
      {body}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------- backup (later)
export function WalletBackup() {
  const nav = useNav();
  const { snap } = useApp();
  const w = snap?.wallet;
  const [pw, setPw] = useState('');
  const [words, setWords] = useState<string[] | null>(null);
  const [quiz, setQuiz] = useState(false);
  const [done, setDone] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => () => setWords(null), []);
  const reveal = async () => {
    setBusy(true);
    setErr(null);
    try {
      const r = (await s_('wallet.revealPhrase', { password: pw })) as { words: string[] };
      setWords(r.words);
      setPw('');
    } catch (e) {
      setErr(msg(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="x-screen" data-testid="w-backup">
      <ScreenHeader title="Back up your wallet" />
      {!w ? (
        <Note>No wallet on this computer.</Note>
      ) : !w.hasMnemonic ? (
        <Note>This wallet was imported from a private key. Your backup is that key, kept wherever you had it.</Note>
      ) : done ? (
        <>
          <Done title="Backup checked" />
          <div className="x-actions"><Button variant="ink" onClick={() => nav.go('home')}>Done</Button></div>
        </>
      ) : quiz ? (
        <Quiz count={words?.length ?? 24} onDone={() => { setWords(null); setDone(true); }} />
      ) : words ? (
        <>
          <p className="g-sub">On paper, in this order. Keep it somewhere safe. Don't take a photo or a screenshot.</p>
          <RevealWords words={words} />
          <Note tone="signal">{PHRASE_WARNING}</Note>
          <div className="x-actions">
            <Button variant="ink" onClick={() => setQuiz(true)}>I wrote them down</Button>
          </div>
        </>
      ) : (
        <form onSubmit={(e) => { e.preventDefault(); if (pw) void reveal(); }}>
          <p className="g-sub">{w.backedUp ? 'Your backup was checked. You can look at your words again any time.' : 'Write down your 24 words. Without them, a lost or broken computer means lost money.'}</p>
          <Note tone="signal">{PHRASE_WARNING}</Note>
          <Field label="Wallet password" error={err ?? undefined}>
            {(p) => <input {...p} type="password" className="om-input" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="current-password" data-testid="w-backup-pass" />}
          </Field>
          <div className="x-actions">
            <Button variant="ink" type="submit" busy={busy} disabled={!pw || busy}>Show my words</Button>
          </div>
        </form>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------- manage
export function WalletHome() {
  const { snap } = useApp();
  const nav = useNav();
  const s = snap!;
  const w = s.wallet;
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [rename, setRename] = useState<WalletAccount | null>(null);
  const [label, setLabel] = useState('');
  const [confirm, setConfirm] = useState('');
  const [ack, setAck] = useState(false);
  const watch = s.profile.watch?.address?.toLowerCase();
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setErr(null);
    try {
      await fn();
    } catch (e) {
      setErr(msg(e));
    } finally {
      setBusy(false);
    }
  };
  const unreadable = snapUnreadable(useApp().snap, 'wallet');
  if (!w && unreadable) {
    return (
      <div className="x-screen" data-testid="w-home">
        <ScreenHeader title="Wallet" />
        <Unreadable what="wallet" />
      </div>
    );
  }
  if (!w) {
    return (
      <div className="x-screen" data-testid="w-home">
        <ScreenHeader title="Wallet" kicker="Keys on this computer, locked with your password" />
        <p className="g-sub">Make a wallet right here, or bring the one you have. You can then send, swap, bridge and sign with websites without another wallet app.</p>
        <div className="x-choices">
          <button type="button" className="x-choice x-choice--ink" onClick={() => nav.go('walletNew')} data-testid="w-home-new">
            <span className="x-choice__n"><Icon name="plus" /></span>
            <span className="x-choice__t"><b>Create a new wallet</b><small>24 secret words, made on this computer.</small></span>
            <Icon name="chevron" size={14} />
          </button>
          <button type="button" className="x-choice" onClick={() => nav.go('walletImport')} data-testid="w-home-import">
            <span className="x-choice__n"><Icon name="key" /></span>
            <span className="x-choice__t"><b>Import a wallet</b><small>Recovery words or a private key.</small></span>
            <Icon name="chevron" size={14} />
          </button>
        </div>
        <Note>Prefer another wallet app? Every action can also be signed on the Omega website with the wallet you already use.</Note>
      </div>
    );
  }
  return (
    <div className="x-screen" data-testid="w-home">
      <ScreenHeader title="Wallet" kicker={w.locked ? 'Locked' : 'Unlocked'} end={!w.locked ? <button type="button" className="g-iconbtn" aria-label="Lock wallet" onClick={() => void s_('wallet.lock')}><Icon name="lock" /></button> : undefined} />
      {w.locked ? <div className="g-card"><UnlockWallet /></div> : null}
      {!w.backedUp ? (
        <button type="button" className="g-card g-card--warn g-alert" onClick={() => nav.go('walletBackup')} data-testid="w-backup-warn">
          <span className="g-alert__ic">!</span>
          <span><b>Not backed up yet</b><small>Write down your words and check them. Until then, keep only small amounts here.</small></span>
          <Icon name="chevron" size={14} className="g-chev" />
        </button>
      ) : null}
      <Group title="Accounts" testId="w-accounts">
        {w.accounts.map((a) => (
          <Cell
            key={a.address}
            iconNode={<span className="g-acct__av"><Avatar address={a.address} /></span>}
            title={a.label}
            sub={<><span className="g-data">{short(a.address, 4)}</span> · {a.kind === 'hd' ? `account ${(a.index ?? 0) + 1} from your words` : 'imported key'}</>}
            end={a.address.toLowerCase() === watch ? <span className="g-status g-status--live">In use</span> : null}
            onClick={() => {
              setRename(a);
              setLabel(a.label);
            }}
          />
        ))}
      </Group>
      {rename ? (
        <div className="g-card" style={{ marginTop: 12 }}>
          <Address address={rename.address} label={rename.label} full copy />
          <Field label="Name">
            {(p) => <input {...p} className="om-input" value={label} maxLength={32} onChange={(e) => setLabel(e.target.value)} />}
          </Field>
          <div className="x-actions x-actions--row">
            <Button variant="ink" size="sm" disabled={busy} onClick={() => void act(async () => { await s_('wallet.selectAccount', { address: rename.address }); setRename(null); })}>Use this account</Button>
            <Button variant="outline" size="sm" disabled={busy || !label.trim()} onClick={() => void act(async () => { await s_('wallet.renameAccount', { address: rename.address, label: label.trim() }); setRename(null); })}>Save name</Button>
            <Button variant="quiet" size="sm" onClick={() => setRename(null)}>Close</Button>
          </div>
        </div>
      ) : null}
      <div className="x-actions x-actions--row">
        <Button variant="outline" size="sm" disabled={busy || w.locked || !w.hasMnemonic} onClick={() => void act(() => s_('wallet.addAccount', {}))} data-testid="w-add-account">
          Add account
        </Button>
        <Button variant="outline" size="sm" disabled={w.locked} onClick={() => nav.go('walletImport')}>
          Import a key
        </Button>
      </div>
      {err ? <Note tone="signal">{err}</Note> : null}
      <Group title="Safety">
        <Cell icon="backup" title="Recovery words" sub={w.hasMnemonic ? (w.backedUp ? 'Checked' : 'Not checked yet') : 'Imported from a private key'} onClick={() => nav.go('walletBackup')} />
        <Cell icon="globe" title="Connected websites" sub={`${s.connections?.length ?? 0} can see an address`} onClick={() => nav.go('sites')} />
        <Cell icon="lock" title="Auto-lock" sub={`After ${s.settings.idleLockMinutes} min away`} onClick={() => nav.go('settings')} />
      </Group>
      <ConnectionsList />
      <Section title="Remove from this computer">
        <p className="g-sub">This erases the wallet from this browser. Your money stays on the network; you can get it back only with your words or keys.</p>
        <label className="x-check">
          <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
          <span>I have my recovery words or keys written down.</span>
        </label>
        <Field label='Type "REMOVE WALLET" to confirm'>
          {(p) => <input {...p} className="om-input" value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="off" />}
        </Field>
        <div className="x-actions">
          <Button variant="outline" disabled={!ack || confirm !== 'REMOVE WALLET' || busy} onClick={() => void act(async () => { await s_('wallet.remove', { confirmText: confirm, backupAcknowledged: true }); nav.go('home'); })}>
            Remove wallet
          </Button>
        </div>
      </Section>
      <p className="x-fine" style={{ textAlign: 'center' }}>Locked with {w.kdf} · created {new Date(w.createdAt).toLocaleDateString()}</p>
    </div>
  );
}

export function ConnectionsList() {
  const { snap } = useApp();
  const conns = snap?.connections ?? [];
  if (!snap?.wallet) return null;
  return (
    <Section title="Websites connected to your wallet">
      {conns.length === 0 ? (
        <Empty icon="globe">No website can see your accounts.</Empty>
      ) : (
        <div className="g-group" data-testid="w-connections">
          {conns.map((c) => (
            <div key={c.origin} className="g-cell" style={{ cursor: 'default' }}>
              <span className="g-cell__ic"><Icon name="globe" /></span>
              <span className="g-cell__t"><b>{hostOf(c.origin)}</b><small>Sees {c.accounts.map((a) => short(a)).join(', ')}</small></span>
              <span className="g-cell__end">
                <Button variant="quiet" size="sm" onClick={() => void s_('wallet.connections.revoke', { origin: c.origin })}>Disconnect</Button>
              </span>
            </div>
          ))}
        </div>
      )}
    </Section>
  );
}

function hostOf(o: string) {
  try {
    return new URL(o).host;
  } catch {
    return o;
  }
}

// ---------------------------------------------------------------------------------------------------- approve (website request)
type Finding = { code: string; severity: string; message: string };
type RequestView = {
  id: string;
  origin: string;
  method: string;
  receivedAt: number;
  expiresAt: number;
  chainId?: number;
  account?: string;
  tx?: { to?: string; data?: string; value?: string; from?: string; chainId?: number; gas?: string };
  /** `utf8`: the message as text when it is valid UTF-8 without control characters, else null (show hex). */
  message?: { utf8?: string | null; hex?: string };
  typedData?: unknown;
  screening?: { verdict: 'ok' | 'caution' | 'high'; findings: Finding[]; decoded?: unknown };
  originFindings?: Finding[];
  via?: { kind: 'walletconnect'; peer: { name: string; url: string; description: string }; verify: 'valid' | 'invalid' | 'unknown' | 'scam' };
  proposal?: { chains: number[]; requiredChains: number[]; methods: string[] };
};

const METHOD_WORD: Record<string, string> = {
  eth_requestAccounts: 'wants to connect',
  eth_sendTransaction: 'wants you to send a transaction',
  personal_sign: 'wants you to sign a message',
  eth_signTypedData_v4: 'wants you to sign data',
  wallet_switchEthereumChain: 'wants to switch network',
};

export function Approve({ requestId }: { requestId: string }) {
  const { snap } = useApp();
  const w = snap?.wallet;
  const [r, reload] = useLive<RequestView>(`wreq:${requestId}`, () => s_('walletRequest.get', { id: requestId }) as Promise<RequestView>);
  const [account, setAccount] = useState<string>('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [result, setResult] = useState<'approved' | 'rejected' | null>(null);
  const [needUnlock, setNeedUnlock] = useState(false);
  const [ack, setAck] = useState(false);
  const closeSoon = useRef<number>(0);
  const isTx = r.status === 'ok' && r.data.method === 'eth_sendTransaction';
  const fee = useFeeCap(isTx && !w?.locked ? { requestId } : null);
  // RT3-EXT-03: the approve button arms only after the request has been on screen, focused, for a moment.
  const armed = useArmed(requestId, r.status === 'ok');
  useEffect(() => {
    if (!account && w) setAccount(w.selected ?? w.accounts[0]?.address ?? '');
  }, [w, account]);
  useEffect(() => () => window.clearTimeout(closeSoon.current), []);
  const decide = async (approve: boolean) => {
    setBusy(true);
    setErr(null);
    try {
      if (approve && isTx && fee.capWei === undefined) throw new Error('Network fee not known yet. Try again.');
      await s_('walletRequest.decide', { id: requestId, approve, ...(approve && account ? { account } : {}), ...(approve && isTx ? { maxFeeWei: fee.capWei!.toString() } : {}) });
      setResult(approve ? 'approved' : 'rejected');
      closeSoon.current = window.setTimeout(() => window.close(), 1400);
    } catch (e) {
      if (e instanceof ClientError && e.code === 'locked') setNeedUnlock(true);
      else {
        setErr(msg(e));
        if (e instanceof ClientError && /network fees rose/.test(e.message)) fee.reload();
      }
    } finally {
      setBusy(false);
    }
  };
  if (r.status === 'error') {
    return (
      <div className="x-screen">
        <ScreenHeader title="Request" />
        <Note tone="signal">This request is no longer waiting. It may have expired or been answered already. Nothing was signed.</Note>
        <div className="x-actions"><Button variant="outline" onClick={() => window.close()}>Close</Button></div>
      </div>
    );
  }
  if (r.status !== 'ok') return <ApproveSkeleton />;
  const q = r.data;
  const host = q.via ? q.via.peer.name : hostOf(q.origin);
  const findings = [...(q.originFindings ?? []), ...(q.screening?.findings ?? [])];
  const high = q.screening?.verdict === 'high' || findings.some((f) => f.severity === 'high' || f.severity === 'critical');
  const connect = q.method === 'eth_requestAccounts';
  const chain = q.chainId ? getChain(q.chainId) : undefined;
  if (result) {
    return (
      <div className="x-screen" data-testid="w-approve-done">
        <ScreenHeader title={host} />
        <Done title={result === 'approved' ? (connect ? 'Connected' : q.method === 'eth_sendTransaction' ? 'Sent' : 'Signed') : 'Rejected. Nothing was signed.'} />
        <div className="x-actions"><Button variant="outline" onClick={() => window.close()}>Close</Button></div>
      </div>
    );
  }
  return (
    <div className="x-screen" data-testid="w-approve">
      <ScreenHeader title={host} kicker={METHOD_WORD[q.method] ?? q.method} />
      {q.via ? (
        <WcOrigin via={q.via} origin={q.origin} />
      ) : (
        <div className={`g-card ${high ? 'g-card--warn' : ''}`}>
          <p className="x-origin">{q.origin}</p>
          <p className="x-fine" style={{ marginTop: 0 }}>This is the website that asked, as reported by the browser. Make sure it's the site you meant to use.</p>
        </div>
      )}
      {findings.length ? (
        <Section title={high ? 'Be careful' : 'Our check'}>
          <div className="g-group" style={{ padding: '4px 14px' }} data-testid="w-findings">
            {findings.map((f, i) => (
              <p key={i} className={f.severity === 'high' || f.severity === 'critical' ? 'x-warnline' : 'x-fine'} style={{ margin: '10px 0' }}>
                {f.severity === 'high' || f.severity === 'critical' ? '⚠ ' : ''}{f.message}
              </p>
            ))}
          </div>
        </Section>
      ) : (
        <Section title="Our check"><p className="x-empty">Nothing unusual found.</p></Section>
      )}
      {connect && q.proposal ? (
        <Section title="Networks">
          <div className="x-chips" data-testid="wc-networks">
            {q.proposal.chains.map((c) => (
              <span key={c} className="x-chip">{getChain(c)?.name ?? `Chain ${c}`}{q.proposal!.requiredChains.includes(c) ? <small> · needed</small> : null}</span>
            ))}
          </div>
          <p className="x-fine">The app can ask you to sign on these networks. Networks Omega doesn't support were left out.</p>
        </Section>
      ) : null}
      {connect ? (
        <Section title="Which account can it see?">
          <div className="g-group">
            {w?.accounts.map((a) => (
              <button key={a.address} type="button" className="g-cell" onClick={() => setAccount(a.address)} aria-pressed={account === a.address}>
                <span className="g-acct__av"><Avatar address={a.address} /></span>
                <span className="g-cell__t"><b>{a.label}</b><small className="om-data">{short(a.address, 6)}</small></span>
                <span className="g-cell__end">{account === a.address ? <Icon name="check" size={18} /> : null}</span>
              </button>
            ))}
          </div>
          <p className="x-fine">The {q.via ? 'app' : 'website'} will see this address and its balance. It can ask you to sign, but can never sign without you.</p>
        </Section>
      ) : null}
      {q.tx ? (
        <Section title="Transaction">
          <Receipt title={`On ${chain?.name ?? `chain ${q.tx.chainId ?? q.chainId}`}`}>
            <RuledList dense>
              {q.account ? <Row label="From" value={<Address address={q.account} copy={false} />} /> : null}
              {q.tx.to ? <Row label="To (contract or person)" value={<Address address={q.tx.to} full copy={false} />} /> : <Row label="To" value="New contract (deploy)" data={false} />}
              <Row label="Sends" value={`${q.tx.value ? (Number(BigInt(q.tx.value)) / 1e18).toLocaleString('en-US', { maximumFractionDigits: 8 }) : '0'} ETH`} />
              <TokenCallRows chainId={q.tx.chainId ?? q.chainId} tx={q.tx} />
              <Row label="Data" value={q.tx.data && q.tx.data !== '0x' ? `${(q.tx.data.length - 2) / 2} bytes · ${q.tx.data.slice(0, 10)}` : 'None'} />
              <Row
                label="Network fee"
                value={w?.locked ? 'Shown after you unlock' : fee.status === 'ok' ? <b data-testid="w-fee">At most {fmt(fee.capWei!, 18, 8)} {chain?.nativeCurrency.symbol ?? 'ETH'}</b> : fee.status === 'error' ? <span>Couldn't get the fee: {fee.error} <button type="button" className="om-linkbtn" onClick={fee.reload}>Try again</button></span> : 'Checking the network…'}
                hint="Usually much less. Omega won't sign if fees rise above this."
                data={false}
              />
            </RuledList>
          </Receipt>
          {q.screening?.decoded ? <pre className="x-pre" aria-label="Decoded call">{JSON.stringify(q.screening.decoded, null, 2)}</pre> : null}
        </Section>
      ) : null}
      {q.message ? (
        <Section title="Message">
          <pre className="x-pre" data-testid="w-message">{q.message.utf8 ?? q.message.hex}</pre>
          {q.message.utf8 == null ? <p className="x-fine">Shown as hex: this message is not readable text.</p> : null}
          <p className="x-fine">Signing a message proves you own this account. It doesn't move money by itself, but only sign messages you understand.</p>
        </Section>
      ) : null}
      {q.typedData ? (
        <Section title="Data to sign">
          <pre className="x-pre">{JSON.stringify(q.typedData, null, 2)}</pre>
          <p className="x-fine">Some signed data can give permission to spend your tokens (for example a "permit"). Read it before you approve.</p>
        </Section>
      ) : null}
      {needUnlock || w?.locked ? (
        <div className="g-card" style={{ marginTop: 16 }}>
          <UnlockWallet compact onUnlocked={() => { setNeedUnlock(false); reload(); }} />
        </div>
      ) : null}
      {high ? (
        <label className="x-check">
          <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} data-testid="w-approve-ack" />
          <span>I read the warnings and still want to continue.</span>
        </label>
      ) : null}
      {err ? <Note tone="signal">{err}</Note> : null}
      <div className="x-actions x-actions--row" style={{ display: 'grid', gridTemplateColumns: '1fr 1.4fr' }}>
        <Button variant="outline" disabled={busy} onClick={() => void decide(false)} data-testid="w-reject">
          Reject
        </Button>
        <Button variant="ink" busy={busy} disabled={busy || !armed || !!w?.locked || (high && !ack) || (connect && !account) || (isTx && fee.status !== 'ok')} onClick={() => void decide(true)} data-testid="w-approve-go">
          {connect ? 'Connect' : q.method === 'eth_sendTransaction' ? 'Approve and send' : 'Sign'}
        </Button>
      </div>
      <p className="x-fine" style={{ textAlign: 'center' }}>Expires {new Date(q.expiresAt).toLocaleTimeString()}. If you close this window, nothing is signed.</p>
    </div>
  );
}


/** Loading state of the approval window: the shape of the request, not a spinner on an empty page. */
function ApproveSkeleton() {
  return (
    <div className="x-screen" aria-busy="true" data-testid="w-approve-loading">
      <ScreenHeader title="Request" kicker="Loading the request…" />
      <div className="g-card x-skel-card">
        <span className="x-skel" style={{ width: '70%' }} />
        <span className="x-skel" style={{ width: '92%', height: 10 }} />
        <span className="x-skel" style={{ width: '60%', height: 10 }} />
      </div>
      <div className="x-skel-group">
        {[0, 1, 2].map((i) => (
          <span key={i} className="x-skel-row"><span className="x-skel x-skel--dot" /><span className="x-skel" style={{ width: `${62 - i * 12}%` }} /></span>
        ))}
      </div>
      <p className="om-sr-only" role="status">Loading the request</p>
    </div>
  );
}
