/**
 * Copy a secret (a finder / scanning key) and take it off the clipboard again after a short while, if it is still
 * there. Other apps and clipboard history can read a key that stays on the clipboard indefinitely. If the page cannot
 * read the clipboard back (no permission), it is overwritten anyway: a key must not stay there by default.
 */
export const SECRET_CLIPBOARD_MS = 60_000;

export interface ClipboardLike {
  writeText(t: string): Promise<void>;
  readText?(): Promise<string>;
}

export async function copySecret(text: string, clip: ClipboardLike | undefined = typeof navigator !== 'undefined' ? navigator.clipboard : undefined, ms = SECRET_CLIPBOARD_MS, timer: (fn: () => void, ms: number) => unknown = setTimeout): Promise<boolean> {
  if (!clip) return false;
  try {
    await clip.writeText(text);
  } catch {
    return false;
  }
  timer(() => {
    void (async () => {
      let still = true;
      try {
        if (clip.readText) still = (await clip.readText()) === text;
      } catch {
        still = true;
      }
      if (still) await clip.writeText('').catch(() => undefined);
    })();
  }, ms);
  return true;
}
