/** Open findings shown on the Core (amber markers). Session-only: derived from scans/analyses, never persisted. */
import { createStore } from '../lib/store.ts';

export interface OpenFinding {
  id: string;
  severity: 'info' | 'warning' | 'high';
  label: string;
  source: string;
}

export const findingsStore = createStore<OpenFinding[]>([]);

export function setFindings(source: string, list: OpenFinding[]): void {
  findingsStore.set((all) => [...all.filter((f) => f.source !== source), ...list]);
}
