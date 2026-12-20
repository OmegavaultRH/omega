/**
 * The bridge between the prover host (proverHost.ts) and the one hidden WebView on screen (ProverWebView.tsx). The host
 * opens a page, injects the job and closes the page; the component renders the WebView only while a page is open, with
 * a new key each time, so every job gets a fresh page (and a fresh web content process where the system allows).
 */
import type { ProverPage } from './proverHost';

export interface PageSession {
  key: number;
  onRaw: (raw: unknown) => void;
  onGone: (reason: string) => void;
}

type Injector = (script: string) => void;

let session: PageSession | null = null;
let injector: Injector | null = null;
let nextKey = 1;
const subs = new Set<() => void>();
const notify = () => subs.forEach((cb) => cb());

export const proverPageHost: ProverPage & {
  subscribe(cb: () => void): () => void;
  current(): PageSession | null;
  attach(key: number, inject: Injector | null): void;
} = {
  open(onRaw, onGone) {
    session = { key: nextKey++, onRaw, onGone };
    injector = null;
    notify();
  },
  inject(script) {
    if (!injector) throw new Error('the prover page is not open');
    injector(script);
  },
  close() {
    session = null;
    injector = null;
    notify();
  },
  subscribe(cb) {
    subs.add(cb);
    return () => void subs.delete(cb);
  },
  current: () => session,
  attach(key, inject) {
    if (session?.key === key) injector = inject;
  },
};
