import { useEffect, useMemo, useState } from 'react';
import { BASE } from '@omega/domain';
import { VIEW_NETWORK, isRemoteView, type NetworkView, type RemoteView } from '../flows/multichain.ts';
import { NetworkSwitch, NotOnNetwork, multichainOffered, useNetworkView } from '../components/Networks.tsx';
import { baseVaultsOpen, nextNetwork, remoteVaultsOpen } from '../flows/writeGate.ts';
import { StagedCreate } from '../components/StagedCreate.tsx';
import { newMnemonic } from '@omega/crypto/hdwallet';
import { setupWordsVault, markWordsChecked, fromHex, importWordsVault } from '../vault/wordsVault.ts';
import { openConnectWallet } from '../state/walletPanel.ts';
import { AutoSend, SENT_STATES } from '../components/AutoSend.tsx';
import { BalanceRows, Button, Dialog, EmptyState, ErrorState, Field, QR, Receipt, Row, RuledList, Stamp, useFeedback, AmountInput, type AmountParse } from '@omega/design';
import { PageHeader, Section, FeatureStatus, Note, fmtDate, useRecovery, HelpTip } from '../app/ui.tsx';
import { useView, useNow, useJobs } from '../app/hooks.ts';
import { useStore } from '../lib/store.ts';
import { keyClient } from '../vault/keyClient.ts';
import { containerBytes, publicKeyBytes, deleteDeviceKey, deviceKeysStore, saveDeviceKey, setKeyVault, type DeviceKeyRecord } from '../vault/keyStore.ts';
import { feeProduct } from '@omega/chain';
import { allowsNoDelay, delayText, vaultFactoriesFor, vaultVisibleTo, removeVaultOwner, addVaultOwner, buildCreateVaultTx, buildNativeDepositTx, resolveVaultCreation, buildVaultTransferTx, checkVaultTransferTx, fingerprint, loadDevnetManifest, planVaultWithdraw, readVault, vaultStepsGate, vaultFactoryFor, vaultWithdrawFee, patchVault, predictVault, randomHex32, recoveryDelaySeconds, RECOVERY_DELAY_PRESETS_DAYS, saltedDigest, txMaterial, upsertVault, vaultCreateFeeText, vaultCreationMode, vaultNetworkName, vaultPhase, vaultsStore, type DevnetManifest, type VaultRecord } from '../flows/vault.ts';
import { useVaultState } from '../data/hooks.ts';
import { readClient } from '../data/clients.ts';
import { openReview } from '../flows/execute.ts';
import { jobs } from '../jobs/jobStore.ts';
import { TxFlow } from '../components/TxFlow.tsx';
import { markStep } from '../state/missions.ts';
import { ENV_INFO } from '../state/settings.ts';
import { formatUnits } from '@omega/domain';
import { describeVaultAction, type VaultAction } from '@omega/crypto';
import type { BuiltTx } from '../flows/swap.ts';
import { useQuery } from '../data/queryCache.ts';
import { readVaultHoldings, type VaultHolding } from '../flows/vaultHoldings.ts';
import { AssetIcon } from '../components/TokenPicture.tsx';
import { getAddress, parseAbi } from 'viem';

const ERC20_BALANCE = parseAbi(['function balanceOf(address) view returns (uint256)']);
import type { Material } from '@omega/domain';
import { JoinVault, LinkDevice, RecoverVault, RecoveryPanel, useRecoveryState } from '../components/VaultLifecycle.tsx';
import { DevicesPanel, ReplaceKit } from '../components/VaultDevices.tsx';
import { Tabs } from '@omega/design';

const PHASE_WORD: Record<ReturnType<typeof vaultPhase>, string> = {
  needs_kit: 'Recovery kit not saved',
  needs_verification: 'Recovery kit not verified',
  ready_to_build: 'Ready to build',
  built: 'Create transaction reviewed',
  deployed: 'Deployed',
};

function download(bytes: Uint8Array, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/octet-stream' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

async function readFile(f: File): Promise<Uint8Array> {
  return new Uint8Array(await f.arrayBuffer());
}

/**
 * Vaults on Robinhood Chain, or on Base where this build offers them (the Base vault cells are usable and the staged
 * vault factory is deployed). Otherwise the Base view says where vaults are, never falling back to something else.
 */
export default function Vaults() {
  const view = useNetworkView();
  const v = useView();
  // The next networks (Arbitrum One, OP Mainnet, Ethereum) whose vaults are open in this build (vault factory in the
  // deployments file, cells usable) join the switch; the others say where vaults are.
  const open = (Object.keys(VIEW_NETWORK) as RemoteView[]).filter((x) => x !== 'base' && remoteVaultsOpen(VIEW_NETWORK[x].chainId));
  if (isRemoteView(view) && view !== 'base' && !open.includes(view)) {
    const n = VIEW_NETWORK[view];
    return (
      <div className="w-page">
        <PageHeader kicker={`Protect · ${n.short}`} title="Vaults" />
        <NotOnNetwork network={n} op="vault_deposit" testId={`vaults-not-on-${view}`} />
      </div>
    );
  }
  const views: NetworkView[] = ['robinhood', 'base', ...open];
  const pick = multichainOffered() ? (
    <div className="w-page" data-testid="vaults-network">
      <NetworkSwitch views={views} value={views.includes(view) ? view : 'robinhood'} label="Network for vaults" />
    </div>
  ) : null;
  if (isRemoteView(view) && view !== 'base') return <>{pick}<VaultsHome chainId={VIEW_NETWORK[view].chainId} key={view} /></>;
  if (view !== 'base') return <>{pick}<VaultsHome chainId={v.chainId} /></>;
  if (baseVaultsOpen()) return <>{pick}<VaultsHome chainId={BASE.chainId} key="base" /></>;
  return (
    <>
      {pick}
      <div className="w-page">
        <PageHeader kicker="Protect · Base" title="Vaults" />
        <NotOnNetwork network={BASE} op="vault_deposit" testId="vaults-not-on-base" />
      </div>
    </>
  );
}

function VaultsHome({ chainId }: { chainId: number }) {
  const v = useView();
  const keys = useStore(deviceKeysStore);
  // A vault shows only for the wallet that made or imported it (owner 2026-12-17).
  const vaults = useStore(vaultsStore).filter((x) => x.chainId === chainId && vaultVisibleTo(x, v.account));
  const [creating, setCreating] = useState(false);
  const [importing, setImporting] = useState(false);
  const signedIn = !!v.account && v.accountSource === 'wallet';
  // Vaults this browser holds a key for, made or imported with another wallet (e.g. the Omega Wallet after MetaMask):
  // one click shows them for this wallet too, no words needed (owner 2026-12-18).
  const keyHashes = new Set(keys.keys.map((k) => k.keyHash.toLowerCase()));
  const elsewhere = useStore(vaultsStore).filter((x) => signedIn && x.chainId === chainId && !vaultVisibleTo(x, v.account) && !!x.owners?.length && keyHashes.has(x.deviceKeyHash.toLowerCase()));
  const myKeyHashes = new Set(vaults.map((x) => x.deviceKeyHash));
  const myKeys = keys.keys.filter((k) => myKeyHashes.has(k.keyHash));
  const startCreate = () => (signedIn ? (setImporting(false), setCreating(true)) : openConnectWallet());
  const startImport = () => (signedIn ? (setCreating(false), setImporting(true)) : openConnectWallet());
  const vaultButtons = (
    <span className="w-row w-vault-actions">
      <Button variant="ink" arrow onClick={startCreate} disabled={creating} data-testid="vault-create-open">
        Create vault
      </Button>
      <button type="button" className="w-textlink" onClick={startImport} disabled={importing} data-testid="vault-import-open">
        Import vault
      </button>
    </span>
  );
  const [manifest, setManifest] = useState<DevnetManifest | null | undefined>(undefined);
  useEffect(() => {
    if (chainId === 31337) void loadDevnetManifest().then(setManifest);
  }, [chainId]);
  const liveFactory = chainId === 31337 ? undefined : vaultFactoryFor(chainId, null);
  const onBase = chainId === BASE.chainId;
  const remote = onBase ? BASE : nextNetwork(chainId);
  const staged = !!remote && vaultCreationMode(chainId) === 'staged';

  return (
    <div className="w-page" {...(liveFactory ? { 'data-vault-factory': liveFactory } : {})}>
      <PageHeader
        kicker={remote ? `Protect · 02 · ${remote.short}` : `Protect · 02 · ${ENV_INFO[v.env].short}`}
        title="Quantum Vaults"
        stamps={
          <>
            <FeatureStatus ids={['pq-vault', 'local-key-storage', 'device-authorization', 'vault-recovery']} />
          </>
        }
        lede="A safe for your money. Only your own device keys can open it."
        actions={vaultButtons}
      />
      {v.env === 'local' ? (
        manifest === null ? (
          <Note k="Local devnet" tone="warn">The test network has no vault contracts yet (/devnet.json missing). Start anvil and run <code>node apps/web/e2e/devnet.mjs</code> to set them up. Keys and the recovery kit still work offline.</Note>
        ) : manifest ? (
          <Note k="Local devnet">
            Factory {manifest.factory} with verifier <b>{manifest.verifierKind}</b>
            {manifest.verifierKind === 'MockVerifier_TESTONLY' ? ', a TEST-ONLY verifier that does not check ML-DSA signatures. Local devnet only.' : ' (local devnet only).'} Deployed {manifest.deployedAt}.
          </Note>
        ) : null
      ) : liveFactory ? null : (
        <Note k="Launching soon">Vaults are not live on {remote ? remote.name : ENV_INFO[v.env].label} yet. You can already make your device key and 24 words here; they stay encrypted in this browser. Creating the vault itself opens when the vault contracts are deployed on Robinhood Chain.</Note>
      )}
      {onBase && liveFactory ? (
        <Note k="Vaults on Base">The same quantum-resistant vault as on Robinhood Chain, on Base. Activating it takes two steps from your wallet (Base limits how much one transaction can do): first your device key, then your 24-word backup key, which also creates the vault.</Note>
      ) : remote && liveFactory ? (
        <Note k={`Vaults on ${remote.name}`}>
          {staged
            ? `The same quantum-resistant vault as on Robinhood Chain, on ${remote.name}. Activating it takes two steps from your wallet (${remote.name} limits how much one transaction can do): first your device key, then your 24-word backup key, which also creates the vault.`
            : `The same quantum-resistant vault as on Robinhood Chain, on ${remote.name}. Activating it is one transaction from your wallet.`}
        </Note>
      ) : null}
      {creating && signedIn ? <CreateVault chainId={chainId} manifest={manifest ?? null} onDone={() => setCreating(false)} /> : null}
      {importing && signedIn ? <ImportVault chainId={chainId} keys={keys.keys} factory={((chainId === 31337 ? manifest?.factory : liveFactory) ?? null) as `0x${string}` | null} onDone={() => setImporting(false)} /> : null}
      <Section n="01" title="Your vaults on this network">
        {!signedIn ? (
          <EmptyState title="Connect your wallet" body="Your vaults show for the wallet that made them. Connect it, or import a vault with its 24 words." action={<Button variant="ink" arrow onClick={openConnectWallet}>Connect wallet</Button>} />
        ) : elsewhere.length && !vaults.length ? (
          <div className="w-stack" data-testid="vault-elsewhere">
            {elsewhere.map((x) => {
              const w = x.owners?.[0];
              return (
                <div key={x.id} className="w-vault__add">
                  <span>
                    <b>{x.label}</b> is in this browser{w ? ` under wallet ${w.slice(0, 6)}…${w.slice(-4)}` : ''}.
                  </span>
                  <Button variant="ink" onClick={() => addVaultOwner(x.id, v.account!)} data-testid="vault-elsewhere-use">
                    Open with this wallet
                  </Button>
                </div>
              );
            })}
          </div>
        ) : vaults.length === 0 ? (
          <EmptyState title="No vault yet" body="Create one, or import a vault you made with its 24 words." />
        ) : (
          vaults.map((x) => <VaultView key={x.id} rec={x} keys={keys.keys} manifest={manifest ?? null} />)
        )}
      </Section>
      {/* Only the keys of this wallet's vaults, and nothing while signed out (owner 2026-12-18). */}
      {signedIn && (myKeys.length || keys.error) ? (
        <Section n="02" title="Keys saved in this browser" aside={
            <span className="om-micro w-delay__k">
              Encrypted on this device
              <HelpTip label="this">Your keys stay locked. Each time you sign, you type your passphrase; the key is unlocked just for that moment and then wiped from memory.</HelpTip>
            </span>
          }>
          <DeviceKeys keys={myKeys} loaded={keys.loaded} error={keys.error} />
        </Section>
      ) : null}
      {/* Owner 2026-12-18: no "Already have a vault?" fold (Import vault does it; a linking code is an option there) and no
          Protected liquidity fold on this page (components/ProtectedLiquidity.tsx is kept for a later home). */}
    </div>
  );
}

function DeviceKeys({ keys, loaded, error }: { keys: DeviceKeyRecord[]; loaded: boolean; error: string | null }) {
  const recovery = useRecovery();
  const [unlockFor, setUnlockFor] = useState<DeviceKeyRecord | null>(null);
  const [pass, setPass] = useState('');
  const [result, setResult] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [del, setDel] = useState<DeviceKeyRecord | null>(null);
  if (error) return <ErrorState code="unknown" onAction={recovery} detail={error} />;
  if (!loaded) return <p className="w-fresh">Loading your keys…</p>;
  if (!keys.length) return <p className="w-fresh">No keys saved in this browser yet.</p>;
  return (
    <>
      <table className="w-table">
        <thead>
          <tr>
            <th>Label</th>
            <th>Fingerprint</th>
            <th>Chain</th>
            <th>Created</th>
            <th>Vault</th>
            <th>State</th>
            <th>
              <span className="om-sr-only">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {keys.map((k) => (
            <tr key={k.keyHash}>
              <td>{k.label}</td>
              <td className="data">{fingerprint(k.keyHash)}</td>
              <td className="data">{k.chainId}</td>
              <td className="data">{fmtDate(k.createdAt)}</td>
              <td className="data">{k.vault ? `${k.vault.slice(0, 8)}…` : 'n/a'}</td>
              <td>
                <Stamp kind="unknown" size="sm" detail="locked" />
              </td>
              <td>
                <div className="w-row">
                  <Button variant="quiet" size="sm" onClick={() => (setUnlockFor(k), setPass(''), setResult(null))}>
                    Test passphrase
                  </Button>
                  <Button variant="quiet" size="sm" onClick={() => setDel(k)}>
                    Delete
                  </Button>
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <Dialog open={!!unlockFor} onClose={() => setUnlockFor(null)} title="Test passphrase" kicker={unlockFor ? fingerprint(unlockFor.keyHash) : ''}>
        <form
          className="w-stack"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            const pw = pass;
            setPass(''); // handed to the worker; not kept in React state
            const r = await keyClient.checkUnlock(containerBytes(unlockFor!), pw).catch(() => ({ ok: false as const }));
            setBusy(false);
            setResult(r.ok ? 'Passphrase opens this key. It was locked again immediately.' : 'Wrong passphrase or damaged container. The key stays locked.');
          }}
        >
          <Field label="Device passphrase">{(c) => <input {...c} type="password" className="om-input" value={pass} onChange={(e) => setPass(e.target.value)} autoComplete="current-password" />}</Field>
          <div>
            <Button type="submit" variant="ink" busy={busy}>
              Check
            </Button>
          </div>
          {result ? <p role="status">{result}</p> : null}
        </form>
      </Dialog>
      <Dialog
        open={!!del}
        onClose={() => setDel(null)}
        dismissOnBackdrop={false}
        title="Delete this device key?"
        footer={
          <div className="w-row">
            <Button variant="outline" onClick={() => setDel(null)}>
              Cancel
            </Button>
            <Button variant="ink" onClick={() => void deleteDeviceKey(del!.keyHash).then(() => setDel(null))}>
              Delete key
            </Button>
          </div>
        }
      >
        <p>The encrypted key is removed from this browser. If it controls a vault and you have no other device or verified recovery kit, you lose access. This cannot be undone.</p>
      </Dialog>
    </>
  );
}

/**
 * Steps: device key → (separate session) recovery kit download → verify kit → (local devnet) build create tx.
 * docs/key-lifecycle.md §8 asks for the recovery key to come from a separate session, ideally another device. Here
 * the two keys are made in two explicit steps: the device-key worker is terminated before the recovery session
 * starts in a new worker (vault/keyClient.ts). Passphrases are copied out of React state and cleared as soon as
 * they are handed to the worker.
 */
function CreateVault({ chainId, manifest, onDone }: { chainId: number; manifest: DevnetManifest | null; onDone: () => void }) {
  const v = useView();
  const { toast } = useFeedback();
  const [label, setLabel] = useState('Vault Ω-01');
  const [p1, setP1] = useState('');
  const [p2, setP2] = useState('');
  const [days, setDays] = useState<number>(7);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  // Owner 2026-12-17: no file to download. The backup is 24 words, written down and checked by typing 3 of them back.
  const [rec, setRec] = useState<VaultRecord | null>(null);
  const [words, setWords] = useState<string[]>([]);
  const [step, setStep] = useState<'form' | 'words' | 'check'>('form');
  const [wrote, setWrote] = useState(false);
  const [answers, setAnswers] = useState<Record<number, string>>({});
  const positions = useMemo(() => {
    if (!words.length) return [];
    const out = new Set<number>();
    for (const x of crypto.getRandomValues(new Uint32Array(16))) if (out.size < 3) out.add(x % words.length);
    return [...out].sort((a, b) => a - b);
  }, [words]);
  useEffect(() => () => setWords([]), []);

  // Shown in red under the field only after a try (owner 2026-12-17: no "at least 10 characters" hint up front).
  const [tried, setTried] = useState(false);
  const p1Err = tried && p1.length < 10 ? (p1.length === 0 ? 'Enter a password.' : 'Too short. Use at least 10 characters.') : undefined;
  const p2Err = tried && !p1Err && p1 !== p2 ? 'Doesn’t match the password above.' : undefined;

  const create = async () => {
    setErr(null);
    setTried(true);
    if (p1.length < 10 || p1 !== p2) return;
    if (!v.account) return setErr('Connect a wallet first.');
    if (!vaultFactoryFor(chainId, manifest)) return setErr('Vaults are not available on this network yet.');
    const pw = p1;
    try {
      const phrase = newMnemonic(24);
      const r = await setupWordsVault({ mnemonic: phrase, password: pw, chainId, label, days, backup: 'words', owner: v.account!, factory: vaultFactoryFor(chainId, manifest), onStep: setBusy });
      setP1('');
      setP2('');
      markStep('secure-device-key', 'create-key', 'local_state');
      setRec(r);
      setWords(phrase.split(' '));
      setStep('words');
      setBusy(null);
    } catch (e) {
      setBusy(null);
      setErr(/passphrase/i.test((e as Error).message) ? 'This password is too easy to guess. Pick another.' : (e as Error).message);
    }
  };

  const check = () => {
    setErr(null);
    if (!rec) return;
    const ok = positions.every((i) => (answers[i] ?? '').trim().toLowerCase() === words[i]);
    if (!ok) return setErr('At least one word does not match. Check your paper copy and try again.');
    markWordsChecked(rec, patchVault);
    markStep('secure-device-key', 'backup', 'local_state');
    setWords([]);
    toast({ title: 'Vault ready', body: 'Add a little ETH to your wallet, then press Activate vault.' });
    onDone();
  };

  const steps: [string, string][] = [
    ['Device key', 'Made here and locked with your passphrase. It stays in this browser.'],
    ['24 words', 'Your backup. Write them on paper. There is no file to download.'],
    ['Check the words', 'Type 3 of them back so we know your copy is right.'],
    vaultCreationMode(chainId) === 'staged'
      ? ['Activate vault', `Two steps from this wallet on ${vaultNetworkName(chainId)}: the device key, then the backup key, which creates the vault. A little ETH pays the network fee.`]
      : ['Activate vault', 'One click, the first time there is a little ETH in your wallet for the fee.'],
    ['Other devices', 'The vault only shows in this browser. On another device, press Import vault and type your 24 words.'],
  ];
  const current = step === 'form' ? 0 : step === 'words' ? 1 : 2;

  return (
    <Section n="00" title="Create vault">
      <div className="w-split">
        {step === 'form' ? (
          <form className="w-stack" aria-label="Create vault" onSubmit={(e) => (e.preventDefault(), void create())}>
            <Field label="Name">
              {/* Not a login field: keeps browser autofill and password managers (alias / email suggestions) away. */}
              {(c) => <input {...c} name="vault-name" className="om-input" value={label} maxLength={40} onChange={(e) => setLabel(e.target.value)} autoComplete="off" spellCheck={false} data-1p-ignore="" data-lpignore="true" data-bwignore="" data-protonpass-ignore="true" data-form-type="other" />}
            </Field>
            <Field label="Create password" error={p1Err}>
              {(c) => <input {...c} type="password" className="om-input" value={p1} onChange={(e) => setP1(e.target.value)} autoComplete="new-password" data-testid="device-pass" />}
            </Field>
            <Field label="Repeat password" error={p2Err}>{(c) => <input {...c} type="password" className="om-input" value={p2} onChange={(e) => setP2(e.target.value)} autoComplete="new-password" data-testid="device-pass2" />}</Field>
            <div className="w-delay">
              <p className="om-micro w-delay__k">
                Recovery delay
                <HelpTip label="recovery delay">If someone uses your 24 words, the vault waits this long first. You can cancel it from your device.</HelpTip>
              </p>
              <div className="w-seg" role="group" aria-label="Recovery delay">
                {RECOVERY_DELAY_PRESETS_DAYS.map((d) => {
                  const off = d === 0 && !allowsNoDelay(vaultFactoryFor(chainId, manifest));
                  return (
                    <button key={d} type="button" aria-pressed={days === d} onClick={() => setDays(d)} disabled={off} title={off ? 'Available after the vault contract update' : undefined} data-testid={`delay-${d}`}>
                      {d === 0 ? 'None' : `${d} days`}
                    </button>
                  );
                })}
              </div>
              {days === 0 ? <p className="w-delay__warn" role="note">No waiting time: anyone with your 24 words can take the vault at once, and you can’t stop it.</p> : null}
            </div>
            {err ? <Note k="Error" tone="warn">{err}</Note> : null}
            <div className="w-row">
              <Button type="submit" variant="ink" busy={!!busy} disabled={!!busy} data-testid="vault-create">
                {busy ? 'Working…' : 'Create vault'}
              </Button>
              <Button variant="quiet" onClick={onDone}>
                Cancel
              </Button>
            </div>
            {busy ? <p className="w-fresh" role="status">{busy}</p> : null}
          </form>
        ) : step === 'words' ? (
          <div className="w-stack notranslate" translate="no" data-testid="vault-words">
            <Note k="Write these down" tone="warn">These 24 words are the only backup of your vault. Write them on paper, in order. No screenshots, no copy and paste.</Note>
            <ol className="ow-words notranslate" translate="no">
              {words.map((w, i) => (
                <li key={i}>
                  <span className="ow-words__n">{i + 1}</span>
                  <span className="ow-words__w">{w}</span>
                </li>
              ))}
            </ol>
            <label className="w-check">
              <input type="checkbox" checked={wrote} onChange={(e) => setWrote(e.target.checked)} data-testid="vault-wrote" />
              <span>I wrote down all 24 words in order.</span>
            </label>
            <div className="w-row">
              <Button variant="ink" disabled={!wrote} onClick={() => setStep('check')} arrow data-testid="vault-to-check">
                Next
              </Button>
            </div>
          </div>
        ) : (
          <form className="w-stack notranslate" translate="no" onSubmit={(e) => (e.preventDefault(), check())}>
            <p className="om-micro">Type these words from your paper copy.</p>
            {positions.map((i) => (
              <Field key={i} label={`Word ${i + 1}`}>
                {(c) => <input {...c} className="om-input" autoComplete="off" autoCapitalize="none" spellCheck={false} value={answers[i] ?? ''} onChange={(e) => setAnswers((a) => ({ ...a, [i]: e.target.value }))} data-testid={`vault-check-${i}`} />}
              </Field>
            ))}
            {err ? <Note k="Error" tone="warn">{err}</Note> : null}
            <div className="w-row">
              <Button variant="ink" type="submit" data-testid="vault-check-submit">
                Check
              </Button>
              <Button variant="quiet" onClick={() => setStep('words')}>
                Show the words again
              </Button>
            </div>
          </form>
        )}
        <div className="w-stack">
          <ol className="w-steps">
            {steps.map(([t, d], i) => (
              <li key={t} className={`w-step ${i === current ? 'is-current' : i < current ? 'is-done' : 'is-todo'}`}>
                <span className="w-step__n">{i + 1}</span>
                <div>
                  <p className="w-step__t">{t}</p>
                  <p className="w-step__d">{d}</p>
                </div>
              </li>
            ))}
          </ol>
          <Note k="Omega can’t rescue you" tone="warn">
            If you lose both this browser and your 24 words, nobody, not even OMEGA, can get your vault back.
          </Note>
        </div>
      </div>
    </Section>
  );
}

/** An imported vault this browser has no key for: add this browser with the 24 words, or link it from another device. */
function AddThisBrowser({ rec, again }: { rec: VaultRecord; again?: boolean }) {
  const [open, setOpen] = useState(false);
  if (open) return <RecoverVault into={rec} onCancel={() => setOpen(false)} />;
  return (
    <div className="w-vault__add" data-testid="vault-add-browser">
      <div>
        <p className="w-vault__add-t">{again ? 'This browser’s key is not active on the vault yet' : 'This browser can’t move money from this vault yet'}</p>
        <p className="w-fresh">
          {again ? 'It becomes active when the recovery below is finished. If nothing is waiting, it was cancelled: start again with your 24 words.' : 'Add it with your 24 words.'}
          <HelpTip label="this">Your 24 words give this browser its own new key. With no waiting time it works right after you finish; with a waiting time, any device you still have can cancel it until then.</HelpTip>
        </p>
      </div>
      <Button variant={again ? 'outline' : 'ink'} arrow onClick={() => setOpen(true)} data-testid="vault-add-browser-start">
        {again ? 'Start again' : 'Add this browser'}
      </Button>
    </div>
  );
}

type VaultTab = 'deposit' | 'withdraw' | 'devices' | 'backup' | 'details';

/** Keys and what the network says, kept out of the way under Details. */
function VaultDetails({ rec, device, words, onchain }: { rec: VaultRecord; device: DeviceKeyRecord | undefined; words: boolean; onchain: ReturnType<typeof useVaultState>['data'] }) {
  return (
    <div className="w-stack">
      <RuledList dense>
        <Row label="Device key" value={fingerprint(rec.deviceKeyHash)} end={device ? <span className="om-micro">this browser</span> : <Stamp kind="unknown" size="sm" detail="not on this browser" />} />
        <Row label="Recovery key" value={fingerprint(rec.recoveryKeyHash)} />
        {onchain ? (
          <>
            <Row label="Recovery key on the network" value={fingerprint(onchain.recoveryKeyHash)} end={onchain.recoveryKeyHash === rec.recoveryKeyHash ? <Stamp kind="final" size="sm" detail={words ? 'matches backup' : 'matches kit'} /> : <Stamp kind="unknown" size="sm" detail="MISMATCH" />} />
            <Row label="Nonce" value={onchain.nonce.toString()} />
          </>
        ) : null}
      </RuledList>
      {words ? null : <VerifyKit rec={rec} />}
    </div>
  );
}

function VaultView({ rec, keys, manifest }: { rec: VaultRecord; keys: DeviceKeyRecord[]; manifest: DevnetManifest | null }) {
  const v = useView();
  const phase = vaultPhase(rec);
  const state = useVaultState(rec.address ? rec : rec.predicted ? { ...rec, address: rec.predicted } : undefined);
  const device = keys.find((k) => k.keyHash === rec.deviceKeyHash);
  const words = rec.backup === 'words' || rec.backup === 'wallet';
  const recovery = useRecovery(state.refetch);
  // The vault counts as created only when the factory says so and it holds these keys (RT3-L-06): a copied createVault
  // sent first makes the user's own transaction revert, yet creates exactly this vault.
  const createState = useJobs().find((j) => j.job.id === rec.createJobId)?.job.state;
  const [frontRun, setFrontRun] = useState(false);
  useEffect(() => {
    const factory = rec.factory ?? vaultFactoryFor(rec.chainId, manifest);
    if (rec.address || !rec.predicted || !factory || !(state.data || createState === 'failed')) return;
    let stop = false;
    void resolveVaultCreation(readClient(rec.chainId), { factory: factory as `0x${string}`, predicted: rec.predicted as `0x${string}`, deviceKeyHash: rec.deviceKeyHash as `0x${string}`, recoveryKeyHash: rec.recoveryKeyHash as `0x${string}`, createJobState: createState })
      .then((o) => {
        if (stop || o === 'not_created') return;
        if (o === 'created_by_someone_else') setFrontRun(true);
        patchVault(rec.id, { address: rec.predicted });
        void setKeyVault(rec.deviceKeyHash, rec.predicted as `0x${string}`);
      })
      .catch(() => undefined);
    return () => {
      stop = true;
    };
  }, [state.data, createState, rec.address, rec.predicted, rec.id, rec.deviceKeyHash, rec.recoveryKeyHash, rec.factory, rec.chainId, manifest]);
  const onchainDevice = state.data?.devices.find((d) => d.keyHash === rec.deviceKeyHash);
  // A recovery-kit replacement sent from this browser becomes the record's kit once the vault shows the new key.
  const onchainRecovery = state.data?.recoveryKeyHash;
  useEffect(() => {
    if (!rec.rotation || !onchainRecovery || onchainRecovery.toLowerCase() !== rec.rotation.recoveryKeyHash) return;
    patchVault(rec.id, { recoveryKeyHash: rec.rotation.recoveryKeyHash, recoveryDelay: rec.rotation.recoveryDelay, kit: { createdAt: rec.rotation.sentAt, downloaded: true, verifiedAt: rec.rotation.sentAt, verifiedAgainst: 'onchain' }, rotation: undefined });
  }, [onchainRecovery, rec.id, rec.rotation]);
  const deployed = phase === 'deployed';
  // This browser's own recovery is under way: the recovery panel shows the one next step, nothing else.
  const rs = useRecoveryState(rec.chainId, rec.address);
  const myRecoveryWaiting = !!rs.data && rs.data.pending.executeAfter !== 0n && rs.data.pending.newDeviceKeyHash.toLowerCase() === rec.deviceKeyHash.toLowerCase();
  const canSign = !!device && !!onchainDevice?.active;
  const [tab, setTab] = useState<VaultTab>('deposit');
  const tabs = [
    { id: 'deposit', label: 'Deposit' },
    ...(canSign ? [{ id: 'withdraw', label: 'Withdraw' }, { id: 'devices', label: 'Devices' }, { id: 'backup', label: 'Backup' }] : []),
    { id: 'details', label: 'Details' },
  ];
  return (
    <article className="w-vault" aria-label={rec.label} data-testid="vault-record">
      <header className="w-row" style={{ justifyContent: 'space-between' }}>
        <h3 className="om-title">{rec.label}</h3>
        <span className="w-row">
          <DisconnectVault rec={rec} />
          <Stamp kind={phase === 'deployed' ? 'final' : phase === 'built' || words ? 'pending' : 'unknown'} size="sm" detail={words && phase === 'ready_to_build' ? 'Not active yet' : PHASE_WORD[phase]} />
          {rec.chainId === 31337 ? <Stamp kind="launching-soon" size="sm" /> : null}
        </span>
      </header>
      {/* Problems first, full width: they need attention before anything else. */}
      {!rec.kit.verifiedAt && !words ? <ErrorState code="recovery_unavailable" onAction={() => (setTab('details'), setTimeout(() => document.getElementById(`verify-${rec.id}`)?.focus(), 0))} /> : null}
      {!device ? <AddThisBrowser rec={rec} /> : null}
      {onchainDevice && !onchainDevice.active ? (
        rec.origin === 'recovered' ? (
          myRecoveryWaiting ? null : <AddThisBrowser rec={rec} again />
        ) : (
          <ErrorState code="device_revoked" onAction={recovery} />
        )
      ) : null}
      {frontRun ? <Note k="Your vault exists">Your own create transaction failed because someone sent the same vault creation first. That created exactly your vault, with your keys: it is ready to use, and nothing else changed.</Note> : null}
      {/* Kept mounted while state refreshes, so an open two-step review is never lost mid-way. Shows only when a recovery is waiting. */}
      {deployed ? <RecoveryPanel rec={rec} device={device} deviceActive={!!onchainDevice?.active} onChange={state.refetch} /> : null}
      <div className="w-vault__body">
        <div className="w-vault__side">
          {rec.address || rec.predicted ? (
            <BalanceRows vault={state.data ? { balance: { raw: state.data.balance, decimals: 18, symbol: 'ETH' }, icon: <AssetIcon asset={{ chainId: rec.chainId, address: 'native', symbol: 'ETH' }} size={26} trusted /> } : rec.address ? { balance: { unknown: true, symbol: 'ETH' }, icon: <AssetIcon asset={{ chainId: rec.chainId, address: 'native', symbol: 'ETH' }} size={26} trusted /> } : { balance: undefined, none: true }} layout="stacked" />
          ) : null}
          <RuledList dense>
            <Row label="Address" value={rec.address ? `${getAddress(rec.address).slice(0, 8)}…${getAddress(rec.address).slice(-6)}` : (rec.predicted ? `${rec.predicted}${words ? ' (not active yet)' : ' (predicted)'}` : 'Not created')} unknown={!rec.address} />
            <Row label="Recovery delay" value={delayText(rec.recoveryDelay)} />
            {words ? (
              <Row label="Backup" value={rec.backup === 'wallet' ? 'Your wallet’s 24 words' : rec.kit.verifiedAt ? '24 words, checked' : '24 words'} />
            ) : (
              <Row label="Kit" value={rec.kit.verifiedAt ? `Verified ${fmtDate(rec.kit.verifiedAt)}` : rec.kit.downloaded ? 'Downloaded, not verified' : 'Not saved'} unknown={!rec.kit.verifiedAt} />
            )}
            {state.data ? <Row label="Active devices" value={String(state.data.activeDeviceCount)} /> : null}
          </RuledList>
        </div>
        <div className="w-vault__main">
          {!deployed ? (
            phase === 'ready_to_build' || phase === 'built' ? <BuildCreate rec={rec} manifest={manifest} device={device} onChange={state.refetch} /> : null
          ) : (
            <Tabs label="Vault actions" items={tabs} value={tab} onChange={(x) => setTab(x as VaultTab)} numbered={false} className="w-vault__tabs">
              {/* Every panel stays mounted (only hidden), so switching tabs never loses a half-done review. */}
              <div hidden={tab !== 'deposit'}>{state.data ? <Deposit rec={rec} /> : <p className="w-fresh">Reading the vault…</p>}</div>
              {canSign && device ? (
                <>
                  <div hidden={tab !== 'withdraw'}>
                    <Withdraw rec={rec} device={device} balance={state.data?.balance} onDone={state.refetch} />
                  </div>
                  <div hidden={tab !== 'devices'}>
                    <div className="w-stack">
                      <DevicesPanel rec={rec} device={device} keys={keys} onChange={state.refetch} />
                      <LinkDevice rec={rec} device={device} onDone={state.refetch} />
                    </div>
                  </div>
                  <div hidden={tab !== 'backup'}>
                    <ReplaceKit rec={rec} device={device} onChange={state.refetch} />
                  </div>
                </>
              ) : null}
              <div hidden={tab !== 'details'}>
                <VaultDetails rec={rec} device={device} words={words} onchain={state.data} />
              </div>
            </Tabs>
          )}
          {!deployed ? <VaultDetails rec={rec} device={device} words={words} onchain={state.data} /> : null}
        </div>
      </div>
    </article>
  );
}

function VerifyKit({ rec }: { rec: VaultRecord }) {
  const [file, setFile] = useState<File | null>(null);
  const [pass, setPass] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const { toast } = useFeedback();
  return (
    <form
      className="w-stack"
      aria-label="Verify recovery kit"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!file) return setMsg('Choose the .omgk file you downloaded.');
        setBusy(true);
        setMsg(null);
        const pw = pass;
        setPass(''); // handed to the worker; not kept in React state
        const bytes = await readFile(file);
        const r = await keyClient.verifyRecovery(bytes, pw, rec.recoveryKeyHash as `0x${string}`).catch((x: Error) => ({ ok: false as const, reason: x.message }));
        setBusy(false);
        if (r.ok) {
          patchVault(rec.id, { kit: { ...rec.kit, downloaded: true, verifiedAt: Date.now(), verifiedAgainst: rec.address ? 'onchain' : 'local_record' } });
          markStep('secure-device-key', 'verify-backup', 'local_state');
          toast({ title: 'Recovery kit verified', body: 'The file opens with its passphrase and matches this vault.' });
          setMsg('Verified: the kit opens and matches this vault’s recovery key.');
        } else {
          const reasons: Record<string, string> = { wrong_passphrase_or_corrupted: 'Wrong passphrase or damaged file.', different_key: 'This kit belongs to a different vault.', not_a_recovery_kit: 'This is a device key file, not a recovery kit.', malformed: 'Not an Omega key file.' };
          setMsg(reasons[(r as { reason?: string }).reason ?? ''] ?? 'Could not verify the kit.');
        }
      }}
    >
      <p className="om-micro">{rec.kit.verifiedAt ? 'Verify again' : 'Verify recovery kit'}</p>
      <input id={`verify-${rec.id}`} type="file" accept=".omgk,application/octet-stream" onChange={(e) => setFile(e.target.files?.[0] ?? null)} aria-label="Recovery kit file" data-testid="kit-file" />
      <Field label="Recovery passphrase">{(c) => <input {...c} type="password" className="om-input" value={pass} onChange={(e) => setPass(e.target.value)} autoComplete="off" data-testid="kit-pass" />}</Field>
      <div>
        <Button type="submit" variant="outline" busy={busy}>
          Verify kit
        </Button>
      </div>
      {msg ? <p role="status" data-testid="kit-result">{msg}</p> : null}
    </form>
  );
}

function BuildCreate({ rec, manifest, device, onChange }: { rec: VaultRecord; manifest: DevnetManifest | null; device: DeviceKeyRecord | undefined; onChange?: () => void }) {
  const v = useView();
  const recovery = useRecovery();
  const [devPass, setDevPass] = useState('');
  const [kitFile, setKitFile] = useState<File | null>(null);
  const [kitPass, setKitPass] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [built, setBuilt] = useState<{ jobId: string; tx: BuiltTx; material: Material } | null>(null);
  const activeState = useJobs().find((j) => j.job.id === built?.jobId)?.job.state;
  const factory = (rec.factory as `0x${string}` | null) ?? vaultFactoryFor(rec.chainId, manifest);
  // Base: two submitProof transactions through the staged factory (createVault needs more gas than Base allows).
  if (vaultCreationMode(rec.chainId) === 'staged') return <StagedCreate rec={rec} {...(onChange ? { onChange } : {})} />;
  if (!factory) {
    return <Note k="Create the vault">Launching soon. The vault itself can be created once the vault contracts are deployed on {vaultNetworkName(rec.chainId)}. Your keys and 24 words are saved and ready.</Note>;
  }
  const chainLabel = `${vaultNetworkName(rec.chainId)} ${rec.chainId}`;
  if (!v.account || v.accountSource !== 'wallet') return <ErrorState code="disconnected" onAction={recovery} detail={`Connect a wallet on ${chainLabel} to pay the small network fee. That wallet gets no control over the vault.`} />;
  const activate = async () => {
    setErr(null);
    try {
      const p = rec.proofs!;
      const tx = buildCreateVaultTx({
        factory,
        chainId: rec.chainId,
        device: { publicKey: fromHex(p.device.publicKey), signature: fromHex(p.device.signature) },
        recovery: { publicKey: fromHex(p.recovery.publicKey), signature: fromHex(p.recovery.signature) },
        challengeHash: rec.challengeHash as `0x${string}`,
        recoveryDelay: BigInt(rec.recoveryDelay),
        userSalt: rec.userSalt as `0x${string}`,
      });
      const material = txMaterial(v.account!, tx, { recipient: rec.predicted as `0x${string}` });
      const block = await readClient(rec.chainId).client.getBlockNumber();
      const job = openReview(jobs(), { kind: 'vault_action', material, meta: { title: `Activate ${rec.label}`, route: '/vaults', summary: `createVault → ${rec.predicted}`, environment: v.env }, simulatedAtBlock: block });
      patchVault(rec.id, { createJobId: job.job.id, factory });
      setBuilt({ jobId: job.job.id, tx, material });
    } catch (x) {
      setErr((x as Error).message);
    }
  };
  // Words vaults: no review screen, the wallet opens straight away (owner 2026-12-17: "just open the tx in wallet").
  if (built && rec.proofs) {
    const sent = !!activeState && SENT_STATES.has(activeState);
    return (
      <div className="w-stack" data-testid="vault-activating">
        <p className="w-fresh" role="status">{sent ? 'Activating your vault… it shows here once the network confirms.' : 'Confirm in your wallet…'}</p>
        {!sent ? (
          <AutoSend
            key={built.jobId}
            jobId={built.jobId}
            kind="vault_create"
            step={{ tx: built.tx, material: built.material, checks: [{ ok: built.tx.to.toLowerCase() === factory.toLowerCase() }] }}
            onStopped={(m) => {
              setBuilt(null);
              patchVault(rec.id, { createJobId: null });
              setErr(m);
            }}
          />
        ) : null}
      </div>
    );
  }
  if (built) {
    return (
      <TxFlow
        jobId={built.jobId}
        kind="vault_create"
        tx={built.tx}
        material={built.material}
        action={`Create ${rec.label}`}
        values={{
          origin: 'Omega web (this page)',
          account: v.account,
          chain: chainLabel,
          recipient: `OmegaVaultFactory ${factory}`,
          amount: '0 ETH',
          balanceChange: [{ label: 'Gas only', value: 'no assets move' }],
          permissions: [`Device key ${fingerprint(rec.deviceKeyHash)} controls the new vault`, Number(rec.recoveryDelay) === 0 ? `Recovery key ${fingerprint(rec.recoveryKeyHash)} at once (no waiting time)` : `Recovery key ${fingerprint(rec.recoveryKeyHash)} after ${delayText(rec.recoveryDelay)}`],
          feeProvider: 'Not applicable',
          feeNetwork: rec.chainId === 31337 ? 'Local devnet gas (no value)' : 'Network fee, set by your wallet',
          feeOmega: vaultCreateFeeText(rec.chainId, 0n, feeProduct('VAULT_CREATE').startingBps, rec.chainId !== 31337),
          slippage: 'Not applicable',
          minReceived: 'Not applicable',
          expiresAt: Date.now() + 10 * 60_000,
        }}
        onClose={() => setBuilt(null)}
      />
    );
  }
  if (rec.proofs && rec.predicted) {
    return (
      <div className="w-stack">
        <p className="om-micro">Activate the vault</p>
        <p className="w-step__d">Puts your vault on {rec.chainId === 31337 ? 'the test network' : vaultNetworkName(rec.chainId)}. You only pay the small network fee, once.</p>
        {err ? <Note k="Error" tone="warn">{err}</Note> : null}
        <div>
          <Button variant="ink" arrow onClick={() => void activate()} data-testid="vault-activate">
            Activate vault
          </Button>
        </div>
      </div>
    );
  }
  return (
    <form
      className="w-stack"
      aria-label="Create the vault"
      onSubmit={async (e) => {
        e.preventDefault();
        setErr(null);
        if (!device) return setErr('The device key is not in this browser.');
        if (!kitFile) return setErr('Choose the recovery kit file: the recovery key must prove possession too.');
        const dpw = devPass;
        const kpw = kitPass;
        setDevPass(''); // both handed to the worker below; not kept in React state
        setKitPass('');
        try {
          setBusy('Working out the vault address…');
          const rc = readClient(rec.chainId);
          const predicted = await predictVault(rc, factory, rec.deviceKeyHash as `0x${string}`, rec.recoveryKeyHash as `0x${string}`, BigInt(rec.recoveryDelay), rec.userSalt as `0x${string}`);
          setBusy('Proving you hold both keys (signed on this device)…');
          const domain = { chainId: rec.chainId, vault: predicted };
          const d = await keyClient.signPossession(containerBytes(device), dpw, domain, 1, rec.challengeHash as `0x${string}`);
          const r = await keyClient.signPossession(await readFile(kitFile), kpw, domain, 2, rec.challengeHash as `0x${string}`);
          const tx = buildCreateVaultTx({ factory, chainId: rec.chainId, device: d, recovery: r, challengeHash: rec.challengeHash as `0x${string}`, recoveryDelay: BigInt(rec.recoveryDelay), userSalt: rec.userSalt as `0x${string}` });
          const material = txMaterial(v.account!, tx, { recipient: predicted });
          const block = await rc.client.getBlockNumber();
          const job = openReview(jobs(), { kind: 'vault_action', material, meta: { title: `Create ${rec.label}`, route: '/vaults', summary: `createVault → ${predicted}`, environment: v.env }, simulatedAtBlock: block });
          patchVault(rec.id, { predicted, createJobId: job.job.id, factory });
          setBuilt({ jobId: job.job.id, tx, material });
          setBusy(null);
        } catch (x) {
          setBusy(null);
          setErr(/passphrase|decrypt|auth/i.test((x as Error).message) ? 'Wrong passphrase for the device key or the recovery kit.' : (x as Error).message);
        }
      }}
    >
      <p className="om-micro">Create the vault ({rec.chainId === 31337 ? 'test network' : chainLabel})</p>
      <Field label="Device passphrase">{(c) => <input {...c} type="password" className="om-input" value={devPass} onChange={(e) => setDevPass(e.target.value)} data-testid="build-device-pass" />}</Field>
      <input type="file" accept=".omgk" aria-label="Recovery kit file" onChange={(e) => setKitFile(e.target.files?.[0] ?? null)} data-testid="build-kit-file" />
      <Field label="Recovery passphrase">{(c) => <input {...c} type="password" className="om-input" value={kitPass} onChange={(e) => setKitPass(e.target.value)} data-testid="build-kit-pass" />}</Field>
      {err ? <Note k="Error" tone="warn">{err}</Note> : null}
      <div>
        <Button type="submit" variant="ink" arrow busy={!!busy}>
          Build and review
        </Button>
      </div>
      {busy ? <p className="w-fresh" role="status">{busy}</p> : null}
    </form>
  );
}

/**
 * Deposit: the vault's address to send to, from any wallet (owner 2026-12-18). No amount and nothing to sign here: the
 * vault takes plain ETH sends and plain token transfers (OmegaVault receive() and ERC-20 transfer). The balance on the
 * left updates on its own.
 */
function Deposit({ rec }: { rec: VaultRecord }) {
  const net = rec.chainId === 31337 ? 'the local test network' : vaultNetworkName(rec.chainId);
  const addr = rec.address as `0x${string}`;
  const checksum = getAddress(addr);
  const { toast } = useFeedback();
  return (
    <div className="w-stack w-vault__deposit" data-testid="vault-deposit">
      <p className="g-receive__k">Your vault’s address</p>
      <div className="w-vault__addr" data-testid="vault-deposit-address">
        <code className="om-data notranslate" translate="no">{checksum}</code>
        <Button variant="quiet" size="sm" onClick={() => (void navigator.clipboard?.writeText(checksum).catch(() => undefined), toast({ title: 'Address copied' }))}>
          Copy
        </Button>
      </div>
      <div className="w-vault__dep-row">
        <QR value={addr} caption={`${net} · chain ${rec.chainId}`} size={148} />
        <p className="w-fresh">Send ETH or any token on {net} to this address, from any wallet. It lands in the vault straight away.</p>
      </div>
    </div>
  );
}

/**
 * Withdraw ETH from the vault: the withdrawal and (once Omega's fee address is live) the VAULT_WITHDRAW fee are two
 * TRANSFER actions signed by this device in ONE review, then sent in order by the connected wallet (vault nonce n, n+1).
 * The wallet only pays the network fee; it takes nothing from the vault. Recovery and device changes never pay a fee.
 */
interface WithdrawStep {
  jobId: string;
  tx: BuiltTx;
  material: Material;
  title: string;
  amount: bigint;
  recipient: `0x${string}`;
  checks: { label: string; ok: boolean; detail: string }[];
}

function Withdraw({ rec, device, balance, onDone }: { rec: VaultRecord; device: DeviceKeyRecord; balance: bigint | undefined; onDone: () => void }) {
  const v = useView();
  const [text, setText] = useState('');
  const [parsed, setParsed] = useState<AmountParse>({ raw: null, error: null });
  const [to, setTo] = useState('');
  const [pass, setPass] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [review, setReview] = useState<null | { steps: WithdrawStep[]; lines: { label: string; value: string }[]; fee: bigint; feeText: string; amount: bigint; recipient: `0x${string}` }>(null);
  // Every token the vault holds (read on chain); the user taps the one to withdraw. ETH is always first.
  const holdings = useQuery<VaultHolding[]>(
    rec.address ? `vault:holdings:${rec.chainId}:${rec.address}` : null,
    async () => ({ data: await readVaultHoldings(readClient(rec.chainId), rec.chainId, rec.address as `0x${string}`), source: readClient(rec.chainId).provider }),
    { refetchMs: 30_000, maxAgeMs: 15_000, timeoutMs: 20_000 },
  );
  // Read the token list again whenever the vault's ETH balance moves (a deposit or withdrawal just landed).
  useEffect(() => {
    if (balance !== undefined) holdings.refetch();
  }, [balance]); // eslint-disable-line react-hooks/exhaustive-deps
  const all = useJobs();
  // Read the vault again as soon as a withdraw step is confirmed (a token withdrawal does not move the ETH balance).
  const stepStates = (review?.steps ?? []).map((st) => all.find((x) => x.job.id === st.jobId)?.job.state ?? '').join(',');
  useEffect(() => {
    if (!/confirming|finalized/.test(stepStates)) return;
    holdings.refetch();
    onDone();
  }, [stepStates]); // eslint-disable-line react-hooks/exhaustive-deps
  const eth0: VaultHolding = { address: null, symbol: 'ETH', decimals: 18, balance: balance ?? 0n, verified: true };
  const list = holdings.data ? [{ ...holdings.data[0]!, ...(balance !== undefined ? { balance } : {}) }, ...holdings.data.slice(1)] : [eth0];
  const [pick, setPick] = useState<string>('native');
  const held = list.find((h) => (h.address ?? 'native') === pick) ?? list[0]!;
  const token = held.address ? { ...held, address: held.address } : null;
  const assetSym = held.symbol;
  const decimals = held.decimals;
  const eth = (x: bigint) => `${formatUnits(x, decimals)} ${assetSym}`;
  if (!v.account || v.accountSource !== 'wallet') return <Note k="Withdraw">Connect a wallet to withdraw. It only pays the network fee; it gets no control over the vault.</Note>;
  const vault = rec.address as `0x${string}`;
  const chainLabel = `${vaultNetworkName(rec.chainId)} ${rec.chainId}`;

  if (review) {
    // Owner 2026-12-18: no review screen. Each signed step goes straight to the wallet (the decoded checks still gate
    // it). Step i+1 uses the vault nonce after step i, so it opens only once step i is included on chain.
    const gate = vaultStepsGate(review.steps.map((st) => {
      const j = all.find((x) => x.job.id === st.jobId)?.job;
      return { state: j?.state, txHash: j?.txHash };
    }));
    const step = gate.kind === 'review' ? review.steps[gate.index] : undefined;
    const to = `${review.recipient.slice(0, 6)}…${review.recipient.slice(-4)}`;
    return (
      <div className="w-stack" data-testid="vault-withdraw-review">
        {gate.kind === 'done' ? (
          <div data-testid="vault-withdraw-sent">
            <Note k="Sent">
              {eth(review.amount)} is on its way to {to}. The vault balance updates once the network confirms.
            </Note>
          </div>
        ) : gate.kind === 'stopped' ? (
          <Note k="Stopped" tone="warn">
            {review.steps[gate.index]!.title} did not go through on the network{gate.index < review.steps.length - 1 ? ', so nothing after it was sent' : ''}. Check Activity, then try again.
          </Note>
        ) : gate.kind === 'waiting' ? (
          <p className="w-fresh" role="status" data-testid="vault-withdraw-waiting">
            Sent. Next: {review.steps[gate.index + 1]?.title}. Your wallet opens as soon as the network confirms.
          </p>
        ) : step ? (
          <>
            <p className="w-fresh">{gate.index === 0 ? `Withdrawing ${eth(review.amount)} to ${to}.` : 'Last step: the Omega fee.'}</p>
            <AutoSend key={step.jobId} jobId={step.jobId} kind="vault_action" step={{ tx: step.tx, material: step.material, checks: step.checks }} last={gate.index === review.steps.length - 1} onStopped={(m) => (setReview(null), setErr(m))} />
          </>
        ) : null}
        {gate.kind === 'done' || gate.kind === 'stopped' ? (
          <div>
            <Button variant="quiet" onClick={() => (setReview(null), onDone())}>
              Close
            </Button>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <form
      className="w-stack"
      aria-label="Withdraw from the vault"
      onSubmit={async (e) => {
        e.preventDefault();
        setErr(null);
        const amount = parsed.raw;
        if (!amount || parsed.error) return setErr('Type an amount.');
        const recipient = (to.trim() || v.account!).toLowerCase();
        if (!/^0x[0-9a-f]{40}$/.test(recipient)) return setErr('That is not an address. An address starts with 0x and has 40 letters and numbers after it.');
        if (recipient === vault.toLowerCase()) return setErr('Pick an address outside the vault.');
        const pw = pass;
        setPass(''); // handed to the key worker; not kept in React state
        try {
          setBusy('Reading the vault and the Omega fee…');
          const rc = readClient(rec.chainId);
          const [st, fee] = await Promise.all([readVault(rc, vault, [rec.deviceKeyHash as `0x${string}`]), vaultWithdrawFee(rc)]);
          if (!st) throw new Error('The vault was not found on this network.');
          const asset = token ? (token.address.toLowerCase() as `0x${string}`) : null;
          const held = asset ? await rc.client.readContract({ address: asset, abi: ERC20_BALANCE, functionName: 'balanceOf', args: [vault] }) : st.balance;
          const expiry = BigInt(Math.floor(Date.now() / 1000) + 30 * 60);
          const plan = planVaultWithdraw({ chainId: rec.chainId, deviceKeyHash: rec.deviceKeyHash as `0x${string}`, asset, amount, recipient: recipient as `0x${string}`, nonce: st.nonce, expiry }, fee, eth);
          const total = plan.actions.reduce((a, x) => a + x.amount, 0n);
          if (total > held) throw new Error(`The vault holds ${eth(held)}; you asked for ${eth(total)}.`);
          setBusy(`Signing ${plan.actions.length === 1 ? 'the withdrawal' : 'the withdrawal and the Omega fee'} on this device…`);
          const domain = { chainId: rec.chainId, vault };
          const block = await rc.client.getBlockNumber();
          const steps: WithdrawStep[] = [];
          for (const [i, a] of plan.actions.entries()) {
            const proof = await keyClient.signAction(containerBytes(device), pw, domain, a as VaultAction);
            const tx = buildVaultTransferTx(rec.chainId, vault, a, { publicKey: publicKeyBytes(device), signature: proof.signature });
            const title = i === 0 ? `Withdraw ${eth(a.amount)}` : `Pay the Omega fee: ${eth(a.amount)}`;
            const material = { ...txMaterial(v.account!, tx, { recipient: a.recipient.toLowerCase() as `0x${string}` }), amountRaw: a.amount.toString() };
            const job = openReview(jobs(), { kind: 'vault_action', material, meta: { title, route: '/vaults', summary: describeVaultAction(domain, a), environment: v.env }, simulatedAtBlock: block });
            steps.push({ jobId: job.job.id, tx, material, title, amount: a.amount, recipient: a.recipient.toLowerCase() as `0x${string}`, checks: checkVaultTransferTx(tx, vault, { amount: a.amount, recipient: a.recipient.toLowerCase() as `0x${string}`, nonce: a.nonce, asset }) });
          }
          setReview({ steps, lines: plan.lines, fee: plan.actions.length > 1 ? plan.omegaFee.fee : 0n, feeText: plan.omegaFee.text, amount: plan.actions[0]!.amount, recipient: recipient as `0x${string}` });
          setBusy(null);
        } catch (x) {
          setBusy(null);
          setErr(/passphrase|decrypt|auth|tag/i.test((x as Error).message) ? 'Wrong device passphrase.' : (x as Error).message);
        }
      }}
    >
      <div className="w-vhold" role="radiogroup" aria-label="Token to withdraw" data-testid="withdraw-tokens">
        {list.map((h) => {
          const id = h.address ?? 'native';
          return (
            <button key={id} type="button" role="radio" aria-checked={id === (held.address ?? 'native')} className="w-vhold__row" data-testid={`withdraw-token-${h.symbol}`} onClick={() => (setPick(id), setText(''), setParsed({ raw: null, error: null }))}>
              <AssetIcon asset={{ chainId: rec.chainId, address: h.address ?? 'native', symbol: h.symbol }} size={26} {...(h.verified ? { trusted: true } : {})} />
              <span className="w-vhold__sym">
                {h.symbol}
                {h.verified ? null : <small>not verified</small>}
              </span>
              <span className="w-vhold__amt om-data">{formatUnits(h.balance, h.decimals)}</span>
            </button>
          );
        })}
        {holdings.status === 'loading' ? <p className="w-fresh" role="status">Looking for tokens in the vault…</p> : null}
      </div>
      {token ? <p className="w-tokaddr om-data w-hex">{token.symbol} contract: {token.address}</p> : null}
      <AmountInput key={held.address ?? 'native'} label={`Withdraw (${assetSym})`} value={text} onChange={(t, p) => (setText(t), setParsed(p))} decimals={decimals} symbol={assetSym} balance={held.balance} {...(token ? {} : { isNativeGasAsset: true })} />
      <Field label="Send to" hint="Leave empty to send to your connected wallet.">
        {(c) => <input {...c} className="om-input" value={to} placeholder={v.account ?? ''} onChange={(e) => setTo(e.target.value)} data-testid="withdraw-to" />}
      </Field>
      <Field label="Device passphrase" hint="Signs the withdrawal on this device. Never sent anywhere.">
        {(c) => <input {...c} type="password" className="om-input" value={pass} onChange={(e) => setPass(e.target.value)} autoComplete="current-password" data-testid="withdraw-device-pass" />}
      </Field>
      {err ? <Note k="Error" tone="warn">{err}</Note> : null}
      <div>
        <Button type="submit" variant="outline" arrow busy={!!busy} disabled={!parsed.raw || !!parsed.error}>
          Withdraw
        </Button>
      </div>
      {busy ? <p className="w-fresh" role="status">{busy}</p> : null}
    </form>
  );
}

/** "Import vault": the 24 words of a vault made here show it for the connected wallet (owner 2026-12-17). */
function ImportVault({ chainId, factory, keys, onDone }: { chainId: number; factory: `0x${string}` | null; keys: readonly DeviceKeyRecord[]; onDone: () => void }) {
  const v = useView();
  const { toast } = useFeedback();
  const [phrase, setPhrase] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  // A linking code from a device that already opens the vault (Devices → Show linking code) is the other way in.
  const [byCode, setByCode] = useState(false);
  // Owner 2026-12-18: importing must be enough to use the vault. The words alone cannot approve moves (the device key
  // is random, not made from them), so this browser gets its own key in the same go: a recovery to a new key here.
  const [p1, setP1] = useState('');
  const [p2, setP2] = useState('');
  const [adding, setAdding] = useState<null | { rec: VaultRecord; words: string; pass: string }>(null);
  useEffect(() => () => setPhrase(''), []);
  const go = async () => {
    setErr(null);
    if (!v.account) return setErr('Connect a wallet first.');
    const words = phrase;
    const pass = p1;
    try {
      const rec = await importWordsVault({ mnemonic: words, chainId, account: v.account, factory, factories: chainId === 31337 ? [] : vaultFactoriesFor(chainId, null), onStep: setBusy });
      setBusy(null);
      // This browser already holds the vault's key (it was made here): nothing more to do.
      if (keys.some((k) => k.keyHash.toLowerCase() === rec.deviceKeyHash.toLowerCase())) {
        setPhrase('');
        toast({ title: 'Vault imported', body: `${rec.label} now shows for this wallet.` });
        return onDone();
      }
      // The passphrase is only needed here, when this browser gets a new key.
      if (pass.length < 10) return setErr('Type a new passphrase for this browser: at least 10 characters.');
      if (pass !== p2) return setErr('The passphrases do not match.');
      setPhrase('');
      setP1('');
      setP2('');
      setAdding({ rec, words, pass });
    } catch (e) {
      setBusy(null);
      setErr((e as Error).message);
    }
  };
  if (adding)
    return (
      <Section n="00" title="Import vault">
        <RecoverVault into={adding.rec} preset={{ words: adding.words, pass: adding.pass }} onDone={onDone} onCancel={onDone} />
      </Section>
    );
  if (byCode)
    return (
      <Section n="00" title="Import vault">
        <div className="w-stack">
          <JoinVault chainId={chainId} />
          <div className="w-row">
            <Button variant="quiet" onClick={() => setByCode(false)}>
              Use my 24 words instead
            </Button>
            <Button variant="quiet" onClick={onDone}>
              Cancel
            </Button>
          </div>
        </div>
      </Section>
    );
  return (
    <Section n="00" title="Import vault">
      <form className="w-stack" aria-label="Import vault" onSubmit={(e) => (e.preventDefault(), void go())}>
        <Field label="The 24 words of your vault">
          {(c) => <textarea {...c} className="om-input notranslate" translate="no" rows={3} value={phrase} onChange={(e) => setPhrase(e.target.value)} autoComplete="off" autoCapitalize="none" spellCheck={false} data-testid="vault-import-words" />}
        </Field>
        <Field label="New passphrase for this browser">
          {(c) => <input {...c} type="password" className="om-input" value={p1} onChange={(e) => setP1(e.target.value)} autoComplete="new-password" data-testid="vault-import-pass" />}
        </Field>
        <Field label="Repeat the passphrase">{(c) => <input {...c} type="password" className="om-input" value={p2} onChange={(e) => setP2(e.target.value)} autoComplete="new-password" data-testid="vault-import-pass2" />}</Field>
        <p className="w-fresh w-delay__k">
          This browser gets its own key for the vault. You confirm it in your wallet.
          <HelpTip label="this">Your 24 words make a new key for this browser (a recovery). When it is done, this browser is the vault’s device and any other device that opened it stops working. To keep another device working, use a linking code from it instead.</HelpTip>
        </p>
        {err ? <Note k="Error" tone="warn">{err}</Note> : null}
        <div className="w-row">
          <Button type="submit" variant="ink" busy={!!busy} disabled={!!busy} data-testid="vault-import-submit">
            {busy ? 'Working…' : 'Import vault'}
          </Button>
          <Button variant="quiet" onClick={onDone}>
            Cancel
          </Button>
          <Button variant="quiet" onClick={() => setByCode(true)} data-testid="vault-import-use-code">
            I have a linking code instead
          </Button>
        </div>
        {busy ? <p className="w-fresh" role="status">{busy}</p> : null}
      </form>
    </Section>
  );
}

/** Hides the vault from this wallet after a confirmation. The vault and its money are untouched. */
function DisconnectVault({ rec }: { rec: VaultRecord }) {
  const v = useView();
  const { toast } = useFeedback();
  const [open, setOpen] = useState(false);
  if (!v.account) return null;
  return (
    <>
      <button type="button" className="w-textlink" onClick={() => setOpen(true)} data-testid="vault-disconnect">
        Disconnect vault
      </button>
      <Dialog open={open} onClose={() => setOpen(false)} title="Disconnect this vault?">
        <div className="w-stack">
          <p>
            {rec.label} will no longer show for this wallet. Your money stays in the vault. <b>You need your 24 words to get it back</b> with Import vault.
          </p>
          <div className="w-row">
            <Button
              variant="ink"
              onClick={() => {
                removeVaultOwner(rec.id, v.account!);
                setOpen(false);
                toast({ title: 'Vault disconnected', body: 'Import it again any time with its 24 words.' });
              }}
              data-testid="vault-disconnect-confirm"
            >
              Disconnect
            </Button>
            <Button variant="quiet" onClick={() => setOpen(false)}>
              Cancel
            </Button>
          </div>
        </div>
      </Dialog>
    </>
  );
}
