import { useCallback, useEffect, useState } from 'react';
import type { ExhibitId } from '../content/lab.ts';

/** Optional learning progress: which exhibits were finished on this device. Stored only in this browser. */
const KEY = 'omega.lab.finished.v1';
const read = (): ExhibitId[] => { try { return JSON.parse(localStorage.getItem(KEY) ?? '[]') as ExhibitId[]; } catch { return []; } };

export function useLabProgress() {
  const [done, setDone] = useState<ExhibitId[]>(read);
  useEffect(() => { try { localStorage.setItem(KEY, JSON.stringify(done)); } catch { /* private mode */ } }, [done]);
  const finish = useCallback((id: ExhibitId) => setDone((d) => (d.includes(id) ? d : [...d, id])), []);
  const reset = useCallback(() => setDone([]), []);
  return { done, finish, reset };
}
