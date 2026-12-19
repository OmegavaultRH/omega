/** The web app's privacy runtime: its own analyzer (address book, contract labels) and its prover worker. */
import { setPrivacyRuntime } from '@omega/privacy';
import { analyze } from '../flows/security.ts';

setPrivacyRuntime({
  analyze: (tx, o) => analyze(tx, o),
  proverWorker: () => new Worker(new URL('../workers/privacyProver.worker.ts', import.meta.url), { type: 'module', name: 'privacy-prover' }),
});
