/**
 * Token picker (paste any address, or pick a token with a new pool) and the token check summary for the Swap screen.
 * Every token shows its full address. Pictures follow src/lib/tokenLogo.ts: checked logos ship with the app, creator
 * pictures come only through the Omega server and are marked "from the creator · not verified", copycat names get a
 * warning sign, everything else a pattern generated from the address.
 */
import { useMemo, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import type { TokenRiskReport } from '@omega/security';
import { gType, useTheme, space } from '../theme';
import { readClient, useLoad } from '../chain/reads';
import { discoveredTokens, filterTokens, fullAddress, mergeTokens, parsePastedAddress, pastedToken, registryTokens, shortAddr, type PhoneToken } from '../lib/anyToken';
import { Badge, Btn, Field, Icon, Note, Section, T, Toggle } from './index';
import { TokenIcon, TokenLogoTag } from './TokenIcon';
import { TOKEN_LOGO_NOTE } from '../lib/tokenLogo';

/** Token chooser: the selected token in one row; "Change" opens search (name or pasted address) and the list. */
export function TokenPicker({ value, onSelect, label = 'You get' }: { value: PhoneToken; onSelect: (t: PhoneToken) => void; label?: string }) {
  const { g } = useTheme();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const pasted = parsePastedAddress(q);
  const [disc] = useLoad(open ? 'anytoken-discovered' : null, () => discoveredTokens(readClient()));
  const [paste] = useLoad(pasted ? `anytoken-paste-${pasted}` : null, () => pastedToken(readClient(), pasted!));
  const all = useMemo(() => mergeTokens(paste.status === 'ok' ? [paste.data] : [], registryTokens(), disc.status === 'ok' ? disc.data : []), [paste, disc]);
  const list = pasted ? all.filter((t) => t.address === pasted) : filterTokens(all, q).slice(0, 12);
  const row = (t: PhoneToken, selected: boolean, onPress?: () => void, last?: boolean) => (
    <Pressable
      key={t.address}
      accessibilityRole="button"
      accessibilityState={{ selected }}
      accessibilityLabel={`${t.symbol}, ${t.checked ? 'checked token' : 'not checked'}, address ${t.address}`}
      disabled={!onPress}
      onPress={onPress}
      style={({ pressed }) => ({ flexDirection: 'row', gap: space[3], alignItems: 'center', paddingVertical: 10, borderBottomWidth: last ? 0 : 1, borderColor: g.hair, opacity: pressed ? 0.6 : 1 })}
    >
      <TokenIcon symbol={t.symbol} name={t.name} address={t.address} size={34} />
      <View style={{ flex: 1, gap: 2 }}>
        <View style={{ flexDirection: 'row', gap: 6, alignItems: 'center' }}>
          <Text style={[gType('headline'), { color: g.text, fontSize: 15.5 }]}>{t.symbol}</Text>
          <Badge tone={t.checked ? 'good' : 'warn'} plain>{t.checked ? 'Checked' : 'Not checked yet'}</Badge>
        </View>
        <Text selectable style={[gType('data'), { color: g.text3, fontSize: 11 }]}>{fullAddress(t.address)}</Text>
        <TokenLogoTag symbol={t.symbol} name={t.name} address={t.address} />
        {t.origin === 'recent_pool' ? <Text style={[gType('label'), { color: g.text2, fontWeight: '400' }]}>New pool on Uniswap</Text> : null}
      </View>
      {selected ? <Icon name="check" size={18} color={g.good} strokeWidth={2.2} /> : null}
    </Pressable>
  );
  return (
    <Section label={label} right={<Btn kind="quiet" size="sm" label={open ? 'Done' : 'Change'} onPress={() => setOpen((v) => !v)} />}>
      {!open ? (
        row(value, false, () => setOpen(true), true)
      ) : (
        <>
          <Field label="Search or paste a token address" value={q} onChangeText={setQ} placeholder="0x… or a name" />
          <Text style={[gType('label'), { color: g.text2, fontWeight: '400' }]}>
            {pasted
              ? paste.status === 'error'
                ? paste.error
                : paste.status === 'ok'
                  ? 'Found it. Check the address. Names can be copied; the address cannot.'
                  : 'Reading this token from the chain…'
              : disc.status === 'error'
                ? 'Could not load new tokens right now. You can still paste an address.'
                : disc.status === 'ok'
                  ? 'Tokens other than WETH and USDG are checked before you can continue.'
                  : 'Looking for tokens with new pools…'}
          </Text>
          <View>{list.map((t, i) => row(t, t.address === value.address, () => { onSelect(t); setOpen(false); setQ(''); }, i === list.length - 1))}</View>
          <Text style={[gType('label'), { color: g.text3, fontWeight: '400' }]}>{TOKEN_LOGO_NOTE} Selected: {value.symbol} · {shortAddr(value.address)}</Text>
        </>
      )}
    </Section>
  );
}

const LEVEL: Record<TokenRiskReport['level'], string> = { known: 'Known token', low: 'No problems found', caution: 'Be careful', high: 'High risk', blocked: 'Blocked' };
const LEVEL_TONE: Record<TokenRiskReport['level'], 'good' | 'warn' | 'bad'> = { known: 'good', low: 'good', caution: 'warn', high: 'bad', blocked: 'bad' };

export function RiskSummary({ token, report, error, acked, onAck, onRetry }: { token: PhoneToken; report?: TokenRiskReport; error?: string; acked: boolean; onAck: (v: boolean) => void; onRetry: () => void }) {
  return (
    <Section label={`Token check · ${token.symbol}`} right={report ? <Badge tone={LEVEL_TONE[report.level]} plain>{LEVEL[report.level]}</Badge> : undefined}>
      <View style={{ flexDirection: 'row', gap: space[2], alignItems: 'center' }}>
        <TokenIcon symbol={token.symbol} name={token.name} address={token.address} size={24} />
        <T role="micro" muted selectable keepCase style={{ flex: 1 }}>
          {fullAddress(token.address)}
        </T>
      </View>
      <TokenLogoTag symbol={token.symbol} name={token.name} address={token.address} />
      {!report ? (
        error ? (
          <Note tone="signal" title="Check not finished">{`${error}. Tap Try again.`}</Note>
        ) : (
          <T role="bodySm" muted>
            Checking this token… We read its code and pools and try a test buy and sell. Nothing is sent.
          </T>
        )
      ) : (
        <>
          <T role="body">{report.headline}</T>
          {report.findings.map((f) => (
            <T key={f.id} role="bodySm">
              · {f.title} {f.detail}
            </T>
          ))}
          {report.level === 'blocked' ? <Note tone="signal" title="Stopped">You can’t swap this token here.</Note> : null}
          {report.level === 'high' ? <Toggle label="I read the warnings" hint="I understand I could lose all of what I pay." value={acked} onChange={onAck} /> : null}
          {report.limitations.map((l) => (
            <T key={l} role="micro" muted keepCase>
              {l}
            </T>
          ))}
        </>
      )}
      {error ? <Pressable accessibilityRole="button" onPress={onRetry}><T role="label">Try again</T></Pressable> : null}
    </Section>
  );
}
