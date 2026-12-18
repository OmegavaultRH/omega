import '@omega/design/fonts';
import '@omega/design/css';
import './styles/docs.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { loadHtml, pageFor } from './data.ts';
import { normalize } from './router.ts';

// Load the current page's content before the first render so the static copy is replaced without a blank frame.
const page = pageFor(normalize(location.pathname));
const ready = page ? loadHtml(page.key).catch(() => undefined) : Promise.resolve();
void ready.then(() => {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
});
