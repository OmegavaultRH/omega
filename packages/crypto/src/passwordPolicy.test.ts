/** Red team RT5 L5: guessable passwords are refused for wallet / vault keys (length alone is not enough). */
import { describe, expect, it } from 'vitest';
import { passphraseMeetsPolicy, passphraseProblem, ROLE_DEVICE, ROLE_RECOVERY } from './container.ts';

describe('passphrase policy', () => {
  it.each([
    'password123',
    'Password2024!',
    'qwerty123456',
    'iloveyou123',
    'sunshine2020',
    'p@ssw0rd!!!!',
    '1qaz2wsx3edc',
    'aaaaaaaaaaaa',
    'abababababab',
    'abcdefghijkl',
    '9876543210',
    'qwertyuiop12',
    'MyOmegaPassword1',
    'omegaomega12',
    'trustno1trustno1',
  ])('refuses %s', (pw) => {
    expect(passphraseMeetsPolicy(ROLE_DEVICE, pw)).toBe(false);
    expect(passphraseProblem(ROLE_DEVICE, pw)).toMatch(/^This password is too (common|easy to guess)\. Pick another\.$/);
  });

  it.each(['correct horse battery staple', 'Xk9#mP2$vLq', 'e2e only: synthetic wallet password', 'river lamp 47 orange'])('accepts %s', (pw) => {
    expect(passphraseProblem(ROLE_DEVICE, pw)).toBeNull();
  });

  it('keeps the minimum lengths', () => {
    expect(passphraseProblem(ROLE_DEVICE, 'Xk9#mP2$v')).toBe('Use at least 10 characters.');
    expect(passphraseProblem(ROLE_RECOVERY, 'Xk9#mP2$vLq')).toBe('Use at least 16 characters.');
    expect(passphraseProblem(ROLE_RECOVERY, 'Xk9#mP2$vLq river lamp')).toBeNull();
  });
});
