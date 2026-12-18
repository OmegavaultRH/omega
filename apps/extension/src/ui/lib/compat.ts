/**
 * Browser differences the UI needs to know about (Chromium vs Firefox). `__OMEGA_BROWSER__` is a string literal set by
 * scripts/build.mjs (`--browser firefox`), so each bundle keeps only its own branch.
 * Both browsers expose the promise-based `chrome.*` namespace for every API used here.
 */
export const IS_FIREFOX = typeof __OMEGA_BROWSER__ !== 'undefined' && __OMEGA_BROWSER__ === 'firefox';

/**
 * Why "sign on the Omega website" is off. Firefox has no `externally_connectable`, so the website cannot hand the
 * signed result back to the extension; the built-in wallet still signs (same review, same approval window).
 */
export const HANDOFF_OFF_TEXT = IS_FIREFOX
  ? 'Not available in Firefox yet: Firefox does not let the Omega website send the result back to the extension. Sign with your Omega wallet instead.'
  : "This version can't open the Omega website.";

/** Firefox calls it the sidebar. */
export const SIDE_VIEW_LABEL = IS_FIREFOX ? 'Open in sidebar' : 'Open in side panel';

/** How a prepared action gets signed (review screen). Firefox: the built-in wallet only (no website handoff). */
export const SIGNING_TEXT = IS_FIREFOX
  ? 'The Omega wallet in this extension (signing it on the Omega website is not available in Firefox yet)'
  : 'You choose: the Omega wallet in this extension, or your own wallet on the Omega website';

export const REVIEW_NEXT_TEXT = IS_FIREFOX
  ? "Reviewing doesn't send anything. Next you sign with your Omega wallet here."
  : "Reviewing doesn't send anything. Next you choose how to sign: your Omega wallet here, or your own wallet on the Omega website.";

/**
 * Open the side view. Chromium: sidePanel.open for the current window. Firefox: sidebarAction.open, which Firefox only
 * allows synchronously inside the click handler, so it is called before any await.
 * Returns false when the browser has neither.
 */
export async function openSideView(): Promise<boolean> {
  if (IS_FIREFOX) {
    const sidebar = (globalThis as { browser?: { sidebarAction?: { open?: () => Promise<void> } } }).browser?.sidebarAction ?? chrome.sidebarAction;
    if (typeof sidebar?.open !== 'function') return false;
    await sidebar.open();
    return true;
  }
  if (typeof chrome.sidePanel?.open === 'function') {
    const w = await chrome.windows.getCurrent();
    await chrome.sidePanel.open({ windowId: w.id! });
    return true;
  }
  return false;
}
