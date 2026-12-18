// Helpers for the 24-word vault backup (owner 2026-12-17: no recovery kit file to download).

/** The words shown in a list (ol.ow-words) inside the element with this test id. */
export async function readWords(page, testId) {
  const words = await page.getByTestId(testId).locator('.ow-words__w').allInnerTexts();
  if (words.length !== 24) throw new Error(`expected 24 words in ${testId}, got ${words.length}`);
  return words.map((w) => w.trim());
}

/** Fills the "type 3 words back" inputs (test ids `${prefix}-check-<index>`). */
export async function typeBack(page, words, prefix) {
  const inputs = page.locator(`input[data-testid^="${prefix}-check-"]`);
  await inputs.first().waitFor();
  const n = await inputs.count();
  for (let i = 0; i < n; i++) {
    const el = inputs.nth(i);
    const idx = Number((await el.getAttribute('data-testid')).slice(prefix.length + 7));
    await el.fill(words[idx]);
  }
  return n;
}

/** Vaults → Create vault with 24 words: device passphrase, words shown, 3 typed back. Returns the words. */
export async function createWordsVault(page, { pass, days } = {}) {
  await page.getByTestId('vault-create-open').click();
  if (days === 0) await page.getByTestId('delay-0').click();
  else if (days) await page.getByRole('button', { name: `${days} days` }).click();
  await page.getByTestId('device-pass').fill(pass);
  await page.getByTestId('device-pass2').fill(pass);
  await page.getByTestId('vault-create').click();
  await page.getByTestId('vault-words').waitFor({ timeout: 120_000 }).catch(async (e) => {
    throw new Error(`${e.message.split('\n')[0]} · page: ${(await page.locator('main').innerText().catch(() => '')).replace(/\s+/g, ' ').slice(0, 700)}`);
  });
  const words = await readWords(page, 'vault-words');
  await page.getByTestId('vault-wrote').check();
  await page.getByTestId('vault-to-check').click();
  await typeBack(page, words, 'vault');
  await page.getByTestId('vault-check-submit').click();
  await page.getByTestId('vault-record').first().waitFor({ timeout: 30_000 });
  return words;
}

/** The vault card shows one action at a time: open its tab (Deposit, Withdraw, Devices, Backup, Details). */
export async function vaultTab(page, name, timeout = 60_000) {
  await page.getByTestId('vault-record').first().getByRole('tab', { name, exact: true }).click({ timeout });
}

/** The vault address printed on the Deposit tab (lowercase). */
export async function depositAddress(page) {
  const t = await page.getByTestId('vault-deposit-address').first().innerText({ timeout: 60_000 });
  const a = (t.match(/0x[0-9a-fA-F]{40}/) ?? [''])[0].toLowerCase();
  if (!a) throw new Error(`no vault address on the Deposit tab: ${t}`);
  return a;
}
