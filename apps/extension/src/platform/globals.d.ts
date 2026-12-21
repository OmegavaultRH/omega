// The WebExtension global. Access is funnelled through typed wrappers (platform/ext.ts, ui/client.ts);
// we do not depend on @types/chrome (see DECISIONS.md D-EXT-04).
declare const chrome: any;
declare const __OMEGA_BUILD__: { flavour: 'dev' | 'prod'; handoffOrigins: string[]; webAppUrl?: string; devRpcUrl?: string; apiUrl?: string; baseRpcUrl?: string; wcProjectId?: string; wcRelayUrl?: string; privacy?: { keysPin: string; keysBase: string; relayerUrl: string }; builtAt: string; commit: string; e2e?: true };
/** Build target, a literal set by scripts/build.mjs (`--browser`). Undefined in unit tests. */
declare const __OMEGA_BROWSER__: 'chromium' | 'firefox';
