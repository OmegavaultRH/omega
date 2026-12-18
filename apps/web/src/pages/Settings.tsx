import { useState } from 'react';
import { Button, Dialog, Field, Toggle, useFeedback } from '@omega/design';
import { CHAINS } from '@omega/chain';
import { PageHeader, Section, FeatureStamp } from '../app/ui.tsx';
import { useSettings } from '../app/hooks.ts';
import { ENVIRONMENTS, ENV_INFO, DEV_SETTINGS, LOCAL_ENDPOINTS_ALLOWED, confirmEnvironmentChange, confirmationWord, updateSettings, type Environment } from '../state/settings.ts';
import { walletController } from '../state/app.ts';
import { queryCache } from '../data/queryCache.ts';
import { deviceKeysStore } from '../vault/keyStore.ts';
import { vaultsStore } from '../flows/vault.ts';
import { useStore } from '../lib/store.ts';
import { ownKeys, remove, NS } from '../lib/persist.ts';
import { OmegaWalletSettings } from '../components/OmegaWallet.tsx';

const ALLOWED_RPC = /^http:\/\/(127\.0\.0\.1|localhost):8545\/?$/;
const ALLOWED_API = /^http:\/\/(127\.0\.0\.1|localhost):3500\/?$/;

export default function Settings() {
  const s = useSettings();
  const keys = useStore(deviceKeysStore);
  const vaults = useStore(vaultsStore);
  const { toast } = useFeedback();
  const [pending, setPending] = useState<Environment | null>(null);
  const [typed, setTyped] = useState('');
  const [typedErr, setTypedErr] = useState<string | null>(null);
  const [rpc, setRpc] = useState(s.localRpcUrl);
  const [api, setApi] = useState(s.apiBaseUrl);
  const [clearOpen, setClearOpen] = useState(false);

  return (
    <div className="w-page">
      <PageHeader kicker="System" title="Settings" lede="Saved in this browser only." />
      <div className="w-split">
        <div>
          {/* Developer settings (network choice, local endpoints) exist only in development builds. */}
          {DEV_SETTINGS ? (<Section n="01" title="Network (developer)" id="environment" aside={<span className="om-micro">Now: {ENV_INFO[s.environment].label}</span>}>
            <div className="w-stack" role="radiogroup" aria-label="Environment">
              {ENVIRONMENTS.filter((e) => e !== 'local' || LOCAL_ENDPOINTS_ALLOWED).map((e) => (
                <label key={e} className="w-check">
                  <input
                    type="radio"
                    name="env"
                    checked={s.environment === e}
                    disabled={e === 'local' && !LOCAL_ENDPOINTS_ALLOWED}
                    onChange={() => {
                      if (e === s.environment) return;
                      setPending(e);
                      setTyped('');
                      setTypedErr(null);
                    }}
                  />
                  <span>
                    <b>{ENV_INFO[e].label}</b> <span className="om-data om-muted">chain {ENV_INFO[e].chainId}</span>
                    <br />
                    <span className="w-fresh">{ENV_INFO[e].description}</span>
                  </span>
                </label>
              ))}
            </div>
          </Section>) : null}
          <Section n="02" title="Omega Wallet" id="omega-wallet" aside={<FeatureStamp id="web-wallet" />}>
            <OmegaWalletSettings />
          </Section>
          {DEV_SETTINGS ? (<Section n="03" title="Developer connections" id="endpoints">
            <form
              className="w-stack"
              onSubmit={(e) => {
                e.preventDefault();
                if (!ALLOWED_RPC.test(rpc) || !ALLOWED_API.test(api)) return toast({ title: 'Not saved', body: 'This build only connects to 127.0.0.1/localhost on ports 8545 (RPC) and 3500 (API) (Content-Security-Policy).', timeout: 0 });
                updateSettings({ localRpcUrl: rpc, apiBaseUrl: api });
                queryCache.invalidate('');
                toast({ title: 'Saved', body: 'We’ll load everything fresh.' });
              }}
            >
              <Field label="Local devnet RPC" hint={`Mainnet and testnet use ${CHAINS[4663]?.rpcUrls?.[0] ?? 'the public RPC'} and its testnet twin.`}>
                {(c) => <input {...c} className="om-input" value={rpc} onChange={(e) => setRpc(e.target.value)} spellCheck={false} />}
              </Field>
              <Field label="Omega API (transparency)" hint="services/api on this computer (port 3500). The public Omega API is https://api.omegavault.tech/v1.">
                {(c) => <input {...c} className="om-input" value={api} onChange={(e) => setApi(e.target.value)} spellCheck={false} />}
              </Field>
              <div>
                <Button type="submit" variant="outline" size="sm">
                  Save endpoints
                </Button>
              </div>
            </form>
          </Section>) : null}
        </div>
        <div>
          <Section n="04" title="Appearance">
            <div className="w-stack">
              <div>
                <p className="om-micro">Theme</p>
                <div className="w-seg" role="group" aria-label="Theme">
                  {(['system', 'paper', 'graphite'] as const).map((t) => (
                    <button key={t} type="button" aria-pressed={s.theme === t} onClick={() => updateSettings({ theme: t })}>
                      {t === 'system' ? 'Auto' : t === 'paper' ? 'Light' : 'Dark'}
                    </button>
                  ))}
                </div>
              </div>
              <div>
                <p className="om-micro">Glass</p>
                <div className="w-seg" role="group" aria-label="Glass">
                  {(['auto', 'full', 'reduced'] as const).map((t) => (
                    <button key={t} type="button" aria-pressed={s.transparency === t} onClick={() => updateSettings({ transparency: t })}>
                      {t === 'auto' ? 'Auto' : t === 'full' ? 'Full blur' : 'Less see-through'}
                    </button>
                  ))}
                </div>
              </div>
              <Toggle label="Confirmation sound" description="A short sound when a transaction is confirmed." checked={s.sound === 'on'} onChange={(on) => updateSettings({ sound: on ? 'on' : 'off' })} />
              <Toggle label="Reveal full addresses" description="Otherwise addresses are partly hidden." checked={s.revealAddresses} onChange={(on) => updateSettings({ revealAddresses: on })} />
            </div>
          </Section>
          <Section n="06" title="Data on this device">
            <div className="w-stack">
              <p className="w-fresh">
                Saved here: {ownKeys().length} settings and history items · {keys.keys.length} encrypted device keys · {vaults.length} vaults.
              </p>
              <div>
                <Button variant="outline" size="sm" onClick={() => setClearOpen(true)}>
                  Clear settings and history…
                </Button>
              </div>
            </div>
          </Section>
        </div>
      </div>
      <Dialog
        open={pending !== null}
        onClose={() => setPending(null)}
        dismissOnBackdrop={false}
        kicker="Deliberate change"
        title={pending ? `Switch to ${ENV_INFO[pending].label}?` : ''}
        footer={
          <div className="w-row">
            <Button variant="outline" onClick={() => setPending(null)}>
              Cancel
            </Button>
            <Button
              variant="ink"
              onClick={() => {
                const err = confirmEnvironmentChange(pending!, typed);
                if (err) return setTypedErr(err);
                queryCache.invalidate('');
                walletController().refresh();
                toast({ title: `Network: ${ENV_INFO[pending!].label}`, body: 'Prices and open reviews from the other network were cleared.' });
                setPending(null);
              }}
            >
              Switch
            </Button>
          </div>
        }
      >
        {pending ? (
          <div className="w-stack">
            <p>{ENV_INFO[pending].description}</p>
            <p className="w-fresh">Open prices and reviews are cleared. Anything you already sent keeps being tracked.</p>
            <Field label={`Type ${confirmationWord(pending)} to confirm`} {...(typedErr ? { error: typedErr } : {})}>
              {(c) => <input {...c} className="om-input" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" data-testid="env-confirm" />}
            </Field>
          </div>
        ) : null}
      </Dialog>
      <Dialog
        open={clearOpen}
        onClose={() => setClearOpen(false)}
        dismissOnBackdrop={false}
        title="Clear settings and history?"
        footer={
          <div className="w-row">
            <Button variant="outline" onClick={() => setClearOpen(false)}>
              Cancel
            </Button>
            <Button
              variant="ink"
              onClick={() => {
                for (const k of ownKeys()) remove(k.slice(NS.length));
                location.reload();
              }}
            >
              Clear and reload
            </Button>
          </div>
        }
      >
        <p>This removes your settings, your transaction history and vault records from this browser. Your locked keys and your Omega Wallet are kept, remove those on the Vaults page and above. Anything already sent is not affected.</p>
      </Dialog>
    </div>
  );
}
