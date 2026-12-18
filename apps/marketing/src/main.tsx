import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@omega/design/css';
import '@omega/design/glass.css';
import './styles/site.css';
import './styles/scenes.css';
import './styles/motion.css';
import { App } from './App.tsx';

const root = document.getElementById('root')!;
// The static shell in index.html (headline, CTAs, no-JS text) is replaced by the app in one commit.
createRoot(root).render(<StrictMode><App /></StrictMode>);
