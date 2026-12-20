/**
 * The hidden WebView that makes privacy-pool proofs (see src/privacy/page/proverPage.ts for why a WebView). Mounted once
 * in the root layout; it renders nothing until the prover host opens a page (pageHost.ts), and unmounts the page as soon
 * as the job ends. The page is a local file that can read only its own folder (the key files next to it); it may not
 * navigate anywhere, open windows or load anything from the network.
 */
import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { View } from 'react-native';
import { WebView, type WebViewProps } from 'react-native-webview';
import { proverPageUri } from './device';
import { proverPageHost } from './pageHost';

/** The only page the WebView may load: the prover page itself (compared without scheme, slashes or escapes). */
export const samePath = (a: string, b: string) => {
  const n = (u: string) => {
    try {
      return decodeURI(u.split('#')[0]!).replace(/^file:\/+/, '/');
    } catch {
      return u;
    }
  };
  return n(a) === n(b);
};

export function ProverWebView() {
  const s = useSyncExternalStore(proverPageHost.subscribe, proverPageHost.current, proverPageHost.current);
  const where = useMemo(() => {
    if (!s) return null;
    try {
      return proverPageUri();
    } catch (e) {
      setTimeout(() => s.onGone(`could not write the prover page: ${String((e as Error)?.message ?? e).slice(0, 80)}`), 0);
      return null;
    }
  }, [s]);
  const ref = useCallback(
    (w: { injectJavaScript(js: string): void } | null): void => {
      if (s) proverPageHost.attach(s.key, w ? (js: string): void => w.injectJavaScript(js) : null);
    },
    [s],
  );
  if (!s || !where) return null;
  const session = s;
  const page = where;
  const props: WebViewProps = {
    source: { uri: page.page },
    originWhitelist: ['file://*'],
    onShouldStartLoadWithRequest: (r) => samePath(r.url, page.page),
    allowingReadAccessToURL: page.dir,
    allowFileAccess: true,
    allowFileAccessFromFileURLs: true,
    allowUniversalAccessFromFileURLs: false,
    javaScriptEnabled: true,
    domStorageEnabled: false,
    cacheEnabled: false,
    setSupportMultipleWindows: false,
    javaScriptCanOpenWindowsAutomatically: false,
    mediaPlaybackRequiresUserAction: true,
    webviewDebuggingEnabled: false,
    onMessage: (e) => session.onRaw(e.nativeEvent.data),
    onError: () => session.onGone('the page could not load'),
    onContentProcessDidTerminate: () => session.onGone('the system stopped it, usually for lack of memory'),
    onRenderProcessGone: () => session.onGone('the system stopped it, usually for lack of memory'),
    style: { width: 1, height: 1 },
  };
  return (
    <View pointerEvents="none" style={{ position: 'absolute', width: 1, height: 1, opacity: 0, left: -10, top: -10 }} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      {/* The library types its class with props `WebViewProps & undefined`; the ref is the instance (injectJavaScript). */}
      <WebView key={session.key} {...props} {...({ ref } as object)} />
    </View>
  );
}
