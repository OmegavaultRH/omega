/** A destination handed from "Send privately" to the private balance's Send (same page; not saved anywhere). */
import { createStateStore } from '@omega/privacy';

export const sendPrefill = createStateStore<string | null>(null);
