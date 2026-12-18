/**
 * Red team L6: the recovery-phrase import field opts out of keyboard learning (Android visible-password keyboard,
 * no autocorrect / autocomplete / spellcheck), and the backup quiz blocks screen capture. Source checks: the
 * components are React Native screens that do not render under vitest.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const src = (p: string) => readFileSync(path.resolve(__dirname, '..', p), 'utf8');

describe('secret input hygiene', () => {
  it('import phrase field: visible-password keyboard on Android, autocorrect and autocomplete off', () => {
    const s = src('app/wallet/import.tsx');
    const field = s.slice(s.indexOf('<Field'), s.indexOf('/>', s.indexOf('<Field')));
    expect(field).toMatch(/keyboardType=\{Platform\.OS === 'android' \? 'visible-password' : 'default'\}/);
    expect(field).toContain('autoCorrect={false}');
    expect(field).toContain('autoComplete="off"');
    expect(field).toContain('spellCheck={false}');
    expect(field).toContain('importantForAutofill="no"');
    expect(s).toMatch(/useSecretScreen\('wallet-import'\)/);
  });

  it('BackupFlow (phrase + quiz) blocks screen capture', () => {
    const s = src('src/ui/walletKit.tsx');
    const body = s.slice(s.indexOf('export function BackupFlow'));
    expect(body.slice(0, body.indexOf('if (step'))).toMatch(/useSecretScreen\('wallet-backup'\)/);
  });
});
