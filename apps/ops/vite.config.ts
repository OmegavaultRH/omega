import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Local-only operational console. Binds to 127.0.0.1; never expose this dev server publicly.
export default defineConfig({
  plugins: [react()],
  server: { port: 3400, strictPort: true, host: '127.0.0.1' },
  preview: { port: 3400, strictPort: true, host: '127.0.0.1' },
});
