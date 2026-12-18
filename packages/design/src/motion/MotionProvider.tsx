import { createContext, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';

/**
 * Motion is reduced when the OS asks for it OR the in-app Motion switch is off. The app switch cannot force motion
 * on against the OS setting. The provider also writes `data-motion="off"` on its wrapper so CSS durations collapse.
 */

const QUERY = '(prefers-reduced-motion: reduce)';

function subscribeSystem(cb: () => void): () => void {
  if (typeof window === 'undefined' || !window.matchMedia) return () => {};
  const mq = window.matchMedia(QUERY);
  mq.addEventListener('change', cb);
  return () => mq.removeEventListener('change', cb);
}
const getSystem = () => (typeof window !== 'undefined' && !!window.matchMedia && window.matchMedia(QUERY).matches);

/** System `prefers-reduced-motion`, live. SSR: false. */
export function useSystemReducedMotion(): boolean {
  return useSyncExternalStore(subscribeSystem, getSystem, () => false);
}

interface MotionCtx {
  /** Effective: system OR app switch. */
  reduced: boolean;
  system: boolean;
  /** In-app switch: true = motion allowed by the app. */
  appMotion: boolean;
  setAppMotion: (on: boolean) => void;
  /** Sound preference (off by default). */
  sound: boolean;
  setSound: (on: boolean) => void;
}

const Ctx = createContext<MotionCtx | null>(null);

export interface MotionProviderProps {
  children: ReactNode;
  /** Initial in-app Motion switch (default on). Persisting it is the app's job. */
  defaultMotion?: boolean;
  defaultSound?: boolean;
  /** Controlled variants. */
  motion?: boolean;
  onMotionChange?: (on: boolean) => void;
  /** Render a wrapper element carrying data-motion (default true). Set false to manage the attribute yourself. */
  wrapper?: boolean;
}

export function MotionProvider({ children, defaultMotion = true, defaultSound = false, motion, onMotionChange, wrapper = true }: MotionProviderProps) {
  const system = useSystemReducedMotion();
  const [inner, setInner] = useState(defaultMotion);
  const [sound, setSound] = useState(defaultSound);
  const appMotion = motion ?? inner;
  const value = useMemo<MotionCtx>(
    () => ({
      reduced: system || !appMotion,
      system,
      appMotion,
      setAppMotion: (on) => {
        setInner(on);
        onMotionChange?.(on);
      },
      sound,
      setSound,
    }),
    [system, appMotion, sound, onMotionChange],
  );
  return (
    <Ctx.Provider value={value}>
      {wrapper ? (
        <div className="om-motion-root" data-motion={value.reduced ? 'off' : 'on'}>
          {children}
        </div>
      ) : (
        children
      )}
    </Ctx.Provider>
  );
}

/** Effective reduced-motion flag. Works without a provider (falls back to the system setting). */
export function useReducedMotion(): boolean {
  const ctx = useContext(Ctx);
  const system = useSystemReducedMotion();
  return ctx ? ctx.reduced : system;
}

export function useMotionSettings(): MotionCtx {
  const ctx = useContext(Ctx);
  const system = useSystemReducedMotion();
  return (
    ctx ?? {
      reduced: system,
      system,
      appMotion: true,
      setAppMotion: () => {},
      sound: false,
      setSound: () => {},
    }
  );
}

/** True while the document is hidden. Used to pause ambient CSS animation (no frames while hidden). */
export function useDocumentHidden(): boolean {
  const [hidden, setHidden] = useState(() => typeof document !== 'undefined' && document.hidden);
  useEffect(() => {
    const on = () => setHidden(document.hidden);
    document.addEventListener('visibilitychange', on);
    return () => document.removeEventListener('visibilitychange', on);
  }, []);
  return hidden;
}
