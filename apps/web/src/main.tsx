import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@omega/design/css';
import '@omega/design/glass.css';
import './styles/app.css';
import './glass/web.css';
import { App } from './app/App.tsx';

const root = document.getElementById('root');
if (!root) throw new Error('#root missing');
document.body.classList.add('om-surface');
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
