/**
 * Plain-language text for a failed call to the public API. The raw reason (e.g. "HTTP 503 · unavailable: maintenance"
 * or "No response from …") is kept short at the end for anyone debugging; the sentence itself never claims the API
 * does not exist, because it does (api.omegavault.tech).
 */
export function apiDownText(reason: string, apiUrl: string): string {
  const host = apiUrl.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  const code = /HTTP (\d{3})/.exec(reason)?.[1];
  const why = code === '429' ? 'is busy right now (too many requests)'
    : code && code.startsWith('5') ? 'is not answering right now'
    : code ? `answered with an error (HTTP ${code})`
    : /No response/i.test(reason) ? 'could not be reached from your browser'
    : 'sent data this page could not check';
  return `Omega’s public API (${host}) ${why}. Please try again in a few minutes.`;
}
