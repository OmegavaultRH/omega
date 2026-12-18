import { useEffect } from 'react';
import { hashToId } from './fragment.ts';

export { hashToId };

/** After a route renders, scroll to location.hash once (the router cannot, because lazy content mounts later). */
export function useScrollToHash() {
  useEffect(() => {
    const id = hashToId(location.hash);
    if (!id) return;
    const t = requestAnimationFrame(() => document.getElementById(id)?.scrollIntoView({ block: 'start' }));
    return () => cancelAnimationFrame(t);
  }, []);
}
