/**
 * Tracked canonical-bridge transfers (hashes only, non-sensitive, persisted). Shared by the Bridge page tracker and
 * any flow that starts a withdrawal elsewhere (e.g. Privacy → bridge out privately) so its claim step shows up there.
 */
import { z } from 'zod';
import { createStore } from '../lib/store.ts';
import { load, save } from '../lib/persist.ts';

const HASHES = z.array(z.string().regex(/^0x[0-9a-fA-F]{64}$/)).max(50);
export const trackedWithdrawals = createStore<string[]>(load('bridgeTracked', HASHES, []));
trackedWithdrawals.subscribe(() => save('bridgeTracked', trackedWithdrawals.get()));
export const trackedDeposits = createStore<string[]>(load('bridgeDepositsTracked', HASHES, []));
trackedDeposits.subscribe(() => save('bridgeDepositsTracked', trackedDeposits.get()));
export const track = (s: typeof trackedWithdrawals, h: string) => s.set((all) => [h.toLowerCase(), ...all.filter((x) => x !== h.toLowerCase())].slice(0, 50));
