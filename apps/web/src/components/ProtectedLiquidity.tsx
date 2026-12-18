import { useState } from 'react';
import { Button, Field, Receipt, Row, RuledList, Stamp, Tabs, type FieldControlProps } from '@omega/design';
import { formatUnits } from '@omega/domain';
import { describeVaultAction, type LpWithdrawTerms, type VaultAction } from '@omega/crypto';
import { getAddress, isAddress, parseAbi } from 'viem';
import { Note } from '../app/ui.tsx';
import { useView } from '../app/hooks.ts';
import { readClient } from '../data/clients.ts';
import { keyClient } from '../vault/keyClient.ts';
import { containerBytes, publicKeyBytes, type DeviceKeyRecord } from '../vault/keyStore.ts';
import { buildLpRequest, positionManagerFor, type LpExitMode } from '../flows/protectedLiquidity.ts';
import { vaultWithdrawFee, type VaultRecord } from '../flows/vault.ts';
import {
  buildPositionDepositTx,
  buildTransferNftAction,
  buildTransferNftTx,
  buildWithdrawLiquidityTx,
  checkPositionDepositTx,
  checkTransferNftTx,
  checkWithdrawLiquidityTx,
  minWithSlippage,
  readPosition,
  readRecoveryState,
  simulateDecrease,
  vaultStepFeeText,
  type PositionInfo,
} from '../flows/vaultActions.ts';
import { AssetIcon } from './TokenPicture.tsx';
import { prepareVaultStep, VaultStepReview, type VaultStep } from './VaultSteps.tsx';

type Mode = LpExitMode | 'move_out';
const MODES: { id: Mode; label: string }[] = [
  { id: 'full_exit', label: 'Take everything out' },
  { id: 'partial', label: 'Remove part' },
  { id: 'collect_fees', label: 'Collect fees' },
  { id: 'move_out', label: 'Move the position out' },
];
const ERC20 = parseAbi(['function symbol() view returns (string)', 'function decimals() view returns (uint8)']);

interface TokenMeta {
  symbol: string;
  decimals: number;
}
async function tokenMeta(chainId: number, t: `0x${string}`): Promise<TokenMeta> {
  const rc = readClient(chainId);
  try {
    const [symbol, decimals] = await Promise.all([rc.client.readContract({ address: getAddress(t), abi: ERC20, functionName: 'symbol' }), rc.client.readContract({ address: getAddress(t), abi: ERC20, functionName: 'decimals' })]);
    return { symbol, decimals: Number(decimals) };
  } catch {
    return { symbol: `${t.slice(0, 8)}…`, decimals: 0 };
  }
}
/** Both token pictures of a position's pool (addresses are printed in the rows below). */
function PoolIcons({ chainId, p, m0, m1 }: { chainId: number; p: PositionInfo; m0: TokenMeta; m1: TokenMeta }) {
  const c = chainId === 31337 ? 4663 : chainId;
  return (
    <span className="w-pool-icons">
      <AssetIcon asset={{ chainId: c, address: p.token0.toLowerCase(), symbol: m0.symbol }} size={20} />
      <AssetIcon asset={{ chainId: c, address: p.token1.toLowerCase(), symbol: m1.symbol }} size={20} />
    </span>
  );
}
const amt = (v: bigint, m: TokenMeta) => (m.decimals ? `${formatUnits(v, m.decimals)} ${m.symbol}` : `${v} base units of ${m.symbol}`);

function positionRows(p: PositionInfo, m0: TokenMeta, m1: TokenMeta, vault?: string) {
  return [
    { label: 'Pool', value: `${m0.symbol} / ${m1.symbol} · ${(p.fee / 10_000).toFixed(2)}% fee` },
    { label: 'Price range (ticks)', value: `${p.tickLower} to ${p.tickUpper}` },
    { label: 'Liquidity', value: p.liquidity.toString() },
    { label: 'Uncollected fees (last update)', value: `${amt(p.tokensOwed0, m0)} · ${amt(p.tokensOwed1, m1)}` },
    { label: 'Owner now', value: vault && p.owner === vault.toLowerCase() ? `${p.owner} (your vault)` : p.owner },
  ];
}

/**
 * Protected liquidity (docs/protected-liquidity.md): move a Uniswap v3 position NFT into your vault, then remove
 * liquidity, collect fees, burn or move it out, each with your vault device signature over the exact terms (LP_WITHDRAW,
 * vault action type 10; TRANSFER_NFT, type 9). The exact terms are shown first; the review decodes the transaction again.
 * Proceeds always go to the vault itself, so they stay protected; taking them out is a normal vault withdrawal.
 */
export function ProtectedLiquidity({ vaults, chainId, keys }: { vaults: VaultRecord[]; chainId: number; keys: DeviceKeyRecord[] }) {
  const v = useView();
  const usable = vaults.filter((x) => x.address && keys.some((k) => k.keyHash === x.deviceKeyHash));
  const [vaultId, setVaultId] = useState(usable[0]?.id ?? '');
  const rec = usable.find((x) => x.id === vaultId) ?? usable[0];
  const npm = positionManagerFor(chainId === 31337 ? 4663 : chainId);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [step, setStep] = useState<null | { step: VaultStep; kind: 'vault_action' | 'vault_deposit' }>(null);
  // deposit
  const [depId, setDepId] = useState('');
  const [dep, setDep] = useState<null | { p: PositionInfo; m0: TokenMeta; m1: TokenMeta }>(null);
  // act
  const [mode, setMode] = useState<Mode>('full_exit');
  const [tokenId, setTokenId] = useState('');
  const [liquidity, setLiquidity] = useState('');
  const [slip, setSlip] = useState('0.5');
  const [moveTo, setMoveTo] = useState('');
  const [pass, setPass] = useState('');
  const [terms, setTerms] = useState<null | { action: VaultAction; terms?: LpWithdrawTerms; rows: { label: string; value: string; note?: string }[]; description: string; p: PositionInfo; nonce: bigint; feeText: string; m0: TokenMeta; m1: TokenMeta; expected?: { amount0: bigint; amount1: bigint } }>(null);

  if (!npm) return <Note k="Protected liquidity">No Uniswap v3 position manager is known on this network.</Note>;
  if (!rec) return <Note k="Protected liquidity">Create or link a vault first (its device key must be in this browser). A pool position becomes protected once you move it into the vault.</Note>;
  const vault = rec.address as `0x${string}`;
  const device = keys.find((k) => k.keyHash === rec.deviceKeyHash)!;
  const wallet = v.account && v.accountSource === 'wallet' ? v.account : null;
  const fail = (e: unknown) => (setBusy(null), setErr(/passphrase|decrypt|auth|tag/i.test((e as Error).message) ? 'Wrong device passphrase.' : (e as Error).message.split('\n')[0]!.slice(0, 300)));
  const uint = (s: string, what: string) => {
    if (!/^\d+$/.test(s.trim())) throw new Error(`${what} must be a whole number`);
    return BigInt(s.trim());
  };

  if (step) {
    return (
      <div className="w-stack" data-testid="lp-review">
        <VaultStepReview step={step.step} kind={step.kind} onSubmitted={() => (setDep(null), setTerms(null))} onClose={() => setStep(null)} />
        <div>
          <Button variant="quiet" onClick={() => setStep(null)}>
            Close
          </Button>
        </div>
      </div>
    );
  }

  const input = (value: string, set: (s: string) => void, placeholder: string, testid: string) => (c: FieldControlProps) => (
    <input {...c} className="om-input" value={value} placeholder={placeholder} inputMode="numeric" spellCheck={false} data-testid={testid} onChange={(e) => (set(e.target.value), setTerms(null), setDep(null))} />
  );

  const checkDeposit = async () => {
    setErr(null);
    try {
      setBusy('Reading the position…');
      const p = await readPosition(readClient(chainId), npm, uint(depId, 'Position number'));
      const [m0, m1] = await Promise.all([tokenMeta(chainId, p.token0), tokenMeta(chainId, p.token1)]);
      setDep({ p, m0, m1 });
      setBusy(null);
    } catch (e) {
      fail(/ownerOf|nonexistent|invalid token/i.test((e as Error).message) ? new Error('No position with this number exists (it may have been burned).') : e);
    }
  };
  const reviewDeposit = async () => {
    if (!dep || !wallet) return setErr('Connect the wallet that holds the position.');
    setErr(null);
    try {
      if (dep.p.owner !== wallet.toLowerCase()) throw new Error(`Your connected wallet does not hold this position (owner ${dep.p.owner}).`);
      const tx = buildPositionDepositTx(chainId, npm, wallet, vault, dep.p.tokenId);
      setStep({
        kind: 'vault_deposit',
        step: await prepareVaultStep({
          account: wallet,
          env: v.env,
          tx,
          kind: 'vault_deposit',
          title: `Move position #${dep.p.tokenId} into ${rec.label}`,
          summary: `safeTransferFrom → ${vault}`,
          recipient: vault,
          checks: checkPositionDepositTx(tx, { npm, from: wallet, vault, tokenId: dep.p.tokenId, owner: dep.p.owner }),
          intent: { kind: 'transfer', token: npm, recipient: vault },
          values: {
            recipient: `${vault} (your vault)`,
            amount: `Uniswap v3 position #${dep.p.tokenId} (${dep.m0.symbol}/${dep.m1.symbol})`,
            balanceChange: [{ label: '− Wallet', value: `position #${dep.p.tokenId}` }, { label: '+ Vault', value: `position #${dep.p.tokenId}` }],
            permissions: ['After this, removing liquidity, collecting fees or moving the position needs your vault device signature'],
            feeOmega: vaultStepFeeText('lp_deposit'),
            minReceived: 'Not applicable',
          },
        }),
      });
    } catch (e) {
      fail(e);
    }
  };

  const showTerms = async () => {
    setErr(null);
    setTerms(null);
    try {
      setBusy('Reading the position and the vault…');
      const rc = readClient(chainId);
      const id = uint(tokenId, 'Position number');
      const [p, st, fee] = await Promise.all([readPosition(rc, npm, id), readRecoveryState(rc, vault), vaultWithdrawFee(rc).catch(() => undefined)]);
      if (!st) throw new Error('The vault was not found on this network.');
      if (p.owner !== vault.toLowerCase()) throw new Error(`Your vault does not hold position #${id} (owner ${p.owner}). Move it into the vault first.`);
      const [m0, m1] = await Promise.all([tokenMeta(chainId, p.token0), tokenMeta(chainId, p.token1)]);
      const feeText = mode === 'move_out' ? vaultStepFeeText('nft_move') : vaultStepFeeText('lp_withdraw', fee?.bps);
      if (mode === 'move_out') {
        if (!isAddress(moveTo.trim())) throw new Error('Type the address the position should go to.');
        const to = moveTo.trim().toLowerCase() as `0x${string}`;
        if (to === vault.toLowerCase()) throw new Error('Pick an address outside the vault.');
        const action = buildTransferNftAction({ deviceKeyHash: rec.deviceKeyHash as `0x${string}`, npm, tokenId: id, to, vault, chainId, nonce: st.nonce, expiry: st.chainNow + 900n, nowSeconds: st.chainNow });
        const rows = [
          { label: 'Action', value: 'TRANSFER_NFT (vault action type 9)', note: 'Only this vault, with your device signature, can run it.' },
          { label: 'Position', value: `#${id} at ${npm} (Uniswap v3)`, note: 'Signed.' },
          { label: 'To', value: getAddress(to), note: 'After this the position is not protected by the vault any more.' },
          { label: 'Nonce · expires', value: `${st.nonce} · ${action.expiry} (unix s)`, note: 'Single use, then refused.' },
          ...positionRows(p, m0, m1, vault),
        ];
        setTerms({ action, rows, description: `${describeVaultAction({ chainId, vault }, action)}; this moves the position out of the vault`, p, nonce: st.nonce, feeText, m0, m1 });
      } else {
        const liq = mode === 'full_exit' ? p.liquidity : mode === 'partial' ? uint(liquidity, 'Liquidity to remove') : 0n;
        if (mode !== 'collect_fees' && liq === 0n) throw new Error('This position has no liquidity left to remove. Choose “Collect fees” instead.');
        if (liq > p.liquidity) throw new Error(`The position has only ${p.liquidity} liquidity.`);
        const bps = Math.round(Number(slip) * 100);
        if (!Number.isFinite(bps) || bps < 0 || bps > 5000) throw new Error('Slippage must be between 0 and 50%.');
        let expected: { amount0: bigint; amount1: bigint } | undefined;
        let min0 = 0n;
        let min1 = 0n;
        if (liq > 0n) {
          setBusy('Working out what you get (simulated, nothing sent)…');
          const sim = await simulateDecrease(rc, npm, vault, id, liq, st.chainNow + 900n);
          if (!sim) throw new Error('Could not simulate removing this liquidity right now. Try again.');
          expected = sim;
          min0 = minWithSlippage(sim.amount0, bps);
          min1 = minWithSlippage(sim.amount1, bps);
        }
        const r = buildLpRequest({ chainId, vault, deviceKeyHash: rec.deviceKeyHash, tokenId: id.toString(), mode, liquidity: liq.toString(), amount0Min: min0.toString(), amount1Min: min1.toString(), recipient: '', nonce: st.nonce.toString(), nowSeconds: st.chainNow, positionManager: npm });
        const rows = [
          ...(expected ? [{ label: 'You should get about', value: `${amt(expected.amount0, m0)} + ${amt(expected.amount1, m1)}`, note: `Simulated now; at least ${amt(min0, m0)} + ${amt(min1, m1)} (${slip}% slippage), or nothing happens.` }] : []),
          ...r.rows,
          ...positionRows(p, m0, m1, vault),
        ];
        setTerms({ action: r.action, terms: r.terms, rows, description: r.description, p, nonce: st.nonce, feeText, m0, m1, ...(expected ? { expected } : {}) });
      }
      setBusy(null);
    } catch (e) {
      fail(e);
    }
  };

  const sign = async () => {
    if (!terms) return;
    if (!wallet) return setErr('Connect a wallet to send it. It only pays the network fee.');
    setErr(null);
    const pw = pass;
    setPass('');
    try {
      setBusy('Signing on this device…');
      const domain = { chainId, vault };
      const proof = await keyClient.signAction(containerBytes(device), pw, domain, terms.action);
      const approver = { publicKey: publicKeyBytes(device), signature: proof.signature };
      const id = terms.p.tokenId;
      const signer = rec.deviceKeyHash as `0x${string}`;
      if (mode === 'move_out') {
        const tx = buildTransferNftTx(chainId, vault, terms.action, approver);
        const to = terms.action.recipient.toLowerCase() as `0x${string}`;
        setStep({
          kind: 'vault_action',
          step: await prepareVaultStep({
            account: wallet,
            env: v.env,
            tx,
            title: `Move position #${id} out of ${rec.label}`,
            summary: terms.description,
            recipient: to,
            checks: checkTransferNftTx(tx, vault, { npm, tokenId: id, to, nonce: terms.nonce, signerKeyHash: signer }),
            intent: { kind: 'other', recipient: vault },
            values: { recipient: getAddress(to), amount: `Uniswap v3 position #${id}`, balanceChange: [{ label: '− Vault', value: `position #${id}` }, { label: `+ ${to.slice(0, 8)}…`, value: `position #${id}` }], permissions: ['The position leaves the vault: it is not protected any more'], feeOmega: terms.feeText, minReceived: 'Not applicable', expiresAt: Number(terms.action.expiry) * 1000 },
          }),
        });
      } else {
        const t = terms.terms!;
        const tx = buildWithdrawLiquidityTx(chainId, vault, terms.action, approver, t);
        setStep({
          kind: 'vault_action',
          step: await prepareVaultStep({
            account: wallet,
            env: v.env,
            tx,
            title: mode === 'collect_fees' ? `Collect fees of position #${id}` : mode === 'full_exit' ? `Take everything out of position #${id}` : `Remove part of position #${id}`,
            summary: terms.description,
            recipient: vault,
            checks: checkWithdrawLiquidityTx(tx, vault, { npm, tokenId: id, recipient: vault, terms: t, nonce: terms.nonce, signerKeyHash: signer }),
            intent: { kind: 'other', recipient: vault },
            values: {
              recipient: `${vault} (your vault)`,
              amount: terms.expected ? `About ${amt(terms.expected.amount0, terms.m0)} + ${amt(terms.expected.amount1, terms.m1)}, plus uncollected fees` : 'Uncollected fees of the position',
              balanceChange: [{ label: '− Position', value: t.liquidity > 0n ? `${t.liquidity} liquidity${t.burn ? ', then burned' : ''}` : 'fees only' }, { label: '+ Vault', value: `${terms.m0.symbol} and ${terms.m1.symbol}` }],
              permissions: ['Tokens go to your vault and stay protected'],
              feeOmega: terms.feeText,
              slippage: `${slip}%`,
              minReceived: t.liquidity > 0n ? `${amt(t.amount0Min, terms.m0)} + ${amt(t.amount1Min, terms.m1)}` : 'Not applicable',
              expiresAt: Number(terms.action.expiry) * 1000,
            },
          }),
        });
      }
      setBusy(null);
    } catch (e) {
      fail(e);
    }
  };

  return (
    <div className="w-stack" data-testid="protected-liquidity">
      <p className="w-fresh">
        Protected means one thing: removing liquidity, collecting fees, burning or moving a Uniswap v3 position held by your vault needs your vault device signature (ML-DSA-65). It does not protect against impermanent loss, price moves, pool or token failures, and the position stays public.
      </p>
      {usable.length > 1 ? <Tabs label="Vault" items={usable.map((x) => ({ id: x.id, label: x.label }))} value={rec.id} onChange={(x) => (setVaultId(x), setTerms(null), setDep(null))} numbered={false} /> : null}

      <p className="om-micro">1 · Move a position into {rec.label}</p>
      <Field label="Position number (in your wallet)" hint={`Uniswap v3 position NFT at ${npm}.`}>
        {input(depId, setDepId, '1818570', 'lp-deposit-id')}
      </Field>
      <div className="w-row">
        <Button variant="outline" onClick={() => void checkDeposit()} disabled={!depId.trim() || !!busy} data-testid="lp-deposit-check">
          Check position
        </Button>
        {dep ? (
          <Button variant="ink" arrow onClick={() => void reviewDeposit()} data-testid="lp-deposit-review">
            Review move into vault
          </Button>
        ) : null}
      </div>
      {dep ? (
        <RuledList dense aria-label="Position to move">
          {positionRows(dep.p, dep.m0, dep.m1, vault).map((r) => (
            <Row key={r.label} label={r.label} value={r.label === 'Pool' ? <><PoolIcons chainId={chainId} p={dep.p} m0={dep.m0} m1={dep.m1} /> {r.value}</> : r.value} />
          ))}
        </RuledList>
      ) : null}

      <p className="om-micro">2 · Use a position held by {rec.label}</p>
      <Tabs label="What to do" items={MODES} value={mode} onChange={(x) => (setMode(x as Mode), setTerms(null))} numbered={false} />
      <Field label="Position number (held by the vault)">{input(tokenId, setTokenId, '1818570', 'lp-token-id')}</Field>
      {mode === 'partial' ? <Field label="Liquidity to remove (units)" hint="Part of the position’s liquidity; the position stays in the vault.">{input(liquidity, setLiquidity, '388921850475022', 'lp-liquidity')}</Field> : null}
      {mode === 'full_exit' || mode === 'partial' ? (
        <Field label="Allowed slippage (%)" hint="The minimum you accept is worked out from a simulation now, minus this. If you’d get less, nothing happens.">
          {input(slip, setSlip, '0.5', 'lp-slippage')}
        </Field>
      ) : null}
      {mode === 'move_out' ? (
        <Field label="Send the position to" hint="An address outside the vault. The position is not protected after this.">
          {(c) => <input {...c} className="om-input" value={moveTo} placeholder="0x…" spellCheck={false} data-testid="lp-move-to" onChange={(e) => (setMoveTo(e.target.value), setTerms(null))} />}
        </Field>
      ) : (
        <p className="w-fresh">The tokens go into your vault and stay protected. To take them out later, use Withdraw.</p>
      )}
      <div>
        <Button variant="outline" arrow onClick={() => void showTerms()} disabled={!tokenId.trim() || !!busy} data-testid="lp-build">
          Show exact terms
        </Button>
      </div>
      {terms ? (
        <Receipt title={`Exactly what your device key approves (${mode === 'move_out' ? 'TRANSFER_NFT' : 'LP_WITHDRAW'})`} stamp={<Stamp kind="pending" size="sm" detail="not signed yet" />} pending>
          <RuledList dense>
            {terms.rows.map((r) => (
              <Row key={r.label} label={r.label} value={r.label === 'Pool' ? <><PoolIcons chainId={chainId} p={terms.p} m0={terms.m0} m1={terms.m1} /> {r.value}</> : r.value} {...(r.note ? { hint: r.note } : {})} />
            ))}
            <Row label="Omega fee" value={terms.feeText} />
          </RuledList>
          <p className="w-fresh" data-testid="lp-description">{terms.description}</p>
          <Field label="Device passphrase" hint="Signs exactly these terms on this device. Never sent anywhere.">
            {(c) => <input {...c} type="password" className="om-input" value={pass} onChange={(e) => setPass(e.target.value)} autoComplete="current-password" data-testid="lp-device-pass" />}
          </Field>
          <div>
            <Button variant="ink" arrow busy={!!busy} onClick={() => void sign()} data-testid="lp-sign">
              Sign and review
            </Button>
          </div>
        </Receipt>
      ) : null}
      {busy ? <p className="w-fresh" role="status">{busy}</p> : null}
      {err ? (
        <p className="om-field__error" role="alert" data-testid="lp-error">
          {err}
        </p>
      ) : null}
    </div>
  );
}
