/**
 * Owner 2026-12-19: the Transparency page stays hidden (no route, no nav item, no links) until Omega has users and has
 * earned fees. Set to true to bring it back; the page, its data code and the API are unchanged.
 */
export const TRANSPARENCY_PAGE_OPEN = false;

/**
 * Owner 2026-12-17: the privacy tools page (privacy pools on Robinhood Chain and Base, private sends, private addresses)
 * is hidden in the web app; /privacy opens the Privacy guide in Help. Set to true to bring the page back for everyone.
 * A build that is NOT production may open it with VITE_PRIVACY_TOOLS=on (the fork e2e runs on Robinhood Chain and Base),
 * so the tool flows stay tested while hidden. A production build ignores the variable.
 */
export const PRIVACY_TOOLS_OPEN = false;
const env = (import.meta as { env?: Record<string, string | undefined> }).env ?? {};
export const privacyToolsRouted = (open = PRIVACY_TOOLS_OPEN, mode = env.MODE, flag = env.VITE_PRIVACY_TOOLS): boolean => open || (mode !== 'production' && flag === 'on');
