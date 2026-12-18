import '@omega/design/css';
import '@omega/design/glass.css';
import '../ext.css';
import { createRoot } from 'react-dom/client';
import type { ReactNode } from 'react';
import { applyTheme, cachedTheme } from '../App.tsx';
import { ExtTokenLogos } from '../tokens.tsx';

export function mount(node: ReactNode) {
  performance.mark('omega:entry');
  // Last theme choice, before the first paint (the worker's settings confirm it a moment later).
  applyTheme(cachedTheme());
  // Token pictures: verified logos from this extension's own files, creator pictures only via the Omega server.
  createRoot(document.getElementById('root')!).render(<ExtTokenLogos>{node}</ExtTokenLogos>);
}
