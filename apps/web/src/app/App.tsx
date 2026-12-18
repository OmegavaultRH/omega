import { useEffect } from 'react';
import { FeedbackProvider, MotionProvider } from '@omega/design';
import { TokenLogoProvider } from '@omega/tokens/react';
import { Shell } from './Shell.tsx';
import { useSettings } from './hooks.ts';
import { applyDocumentPreferences, updateSettings } from '../state/settings.ts';
import { walletController } from '../state/app.ts';
import { reloadKeys } from '../vault/keyStore.ts';

export function App() {
  const s = useSettings();
  useEffect(() => {
    applyDocumentPreferences(s);
  }, [s]);
  useEffect(() => {
    walletController();
    void reloadKeys();
  }, []);
  return (
    <MotionProvider motion={s.motion !== 'reduced'} onMotionChange={(on) => updateSettings({ motion: on ? 'system' : 'reduced' })} defaultSound={s.sound === 'on'}>
      <FeedbackProvider>
        {/* Verified token logos load from this site (/token-logos/); creator pictures only through the Omega API. */}
        <TokenLogoProvider apiBase={s.apiBaseUrl}>
          <Shell />
        </TokenLogoProvider>
      </FeedbackProvider>
    </MotionProvider>
  );
}
