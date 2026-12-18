import { Button } from '@omega/design';
import { lazy, Suspense, useEffect, useRef, useState, type CSSProperties } from 'react';
import { Chapter } from '../components/Chapter.tsx';
import { useMotion } from '../lib/motion.tsx';

const AuthorizationRoom = lazy(() => import('../rooms/AuthorizationRoom.tsx').then((m) => ({ default: m.AuthorizationRoom })));
const AssetRoom = lazy(() => import('../rooms/AssetRoom.tsx').then((m) => ({ default: m.AssetRoom })));
const NoteRoom = lazy(() => import('../rooms/NoteRoom.tsx').then((m) => ({ default: m.NoteRoom })));
const FeesRoom = lazy(() => import('../rooms/FeesRoom.tsx').then((m) => ({ default: m.FeesRoom })));
const ProofRoom = lazy(() => import('../rooms/ProofRoom.tsx').then((m) => ({ default: m.ProofRoom })));

export const ROOMS = [
  { id: 'authorization', no: '01', verb: 'Protect', name: 'Authorization', q: 'Why can’t a stolen wallet key move a vault?', C: AuthorizationRoom },
  { id: 'asset', no: '02', verb: 'Protect', name: 'Protected asset', q: 'When is a deposit real?', C: AssetRoom },
  { id: 'notes', no: '03', verb: 'Privatize', name: 'Note ownership', q: 'How do you own a note without saying it is yours?', C: NoteRoom },
  { id: 'fees', no: '04', verb: 'Verify', name: 'Fee routing', q: 'Where does a fee go, to the unit?', C: FeesRoom },
  { id: 'proof', no: '05', verb: 'Verify', name: 'Proof visibility', q: 'What does proof reveal, and what never?', C: ProofRoom },
] as const;
type RoomId = (typeof ROOMS)[number]['id'];

function Glyph({ id }: { id: RoomId }) {
  const common = { viewBox: '0 0 120 64', 'aria-hidden': true as const, className: 'room-glyph' };
  switch (id) {
    case 'authorization': return (
      <svg {...common}><rect x="4" y="6" width="54" height="52" fill="none" stroke="currentColor" />{[16, 26, 36, 46].map((y) => <line key={y} x1="10" x2="52" y1={y} y2={y} stroke="currentColor" strokeDasharray="2 2" />)}
        <path d="M66 32 H88" stroke="currentColor" strokeWidth="2" /><rect x="90" y="20" width="24" height="24" fill="currentColor" /><rect x="94" y="24" width="16" height="16" fill="none" stroke="var(--om-paper)" strokeWidth="1.5" /></svg>);
    case 'asset': return (
      <svg {...common}><defs><pattern id="gh" width="4" height="4" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="4" stroke="currentColor" /></pattern></defs>
        {[0, 1, 2, 3].map((i) => <rect key={i} x={6 + i * 13} y="26" width="10" height="10" fill="none" stroke="currentColor" />)}
        <rect x="60" y="26" width="10" height="10" fill="url(#gh)" stroke="currentColor" />
        <rect x="78" y="8" width="38" height="48" fill="none" stroke="currentColor" strokeWidth="3" />{[0, 1, 2, 3, 4, 5].map((i) => <rect key={i} x={84 + (i % 2) * 15} y={14 + Math.floor(i / 2) * 13} width="10" height="10" fill="currentColor" />)}</svg>);
    case 'notes': return (
      <svg {...common}>{Array.from({ length: 12 }, (_, i) => <rect key={i} x={6 + (i % 6) * 14} y={i < 6 ? 12 : 30} width="10" height="10" fill={i === 8 ? 'currentColor' : 'none'} stroke="currentColor" />)}
        <line x1="96" y1="10" x2="96" y2="54" stroke="currentColor" /><line x1="100" y1="20" x2="116" y2="20" stroke="currentColor" /><line x1="100" y1="30" x2="116" y2="30" stroke="currentColor" /><line x1="100" y1="40" x2="112" y2="40" stroke="currentColor" strokeWidth="2.5" /></svg>);
    case 'fees': return (
      <svg {...common}><rect x="4" y="22" width="30" height="20" fill="currentColor" /><path d="M34 22 C50 22 50 8 66 8 H116 V16 H66 C56 16 52 30 34 30Z M34 30 C52 30 52 24 66 24 H116 V34 H66 C56 34 50 38 34 38Z M34 38 C50 38 52 46 66 46 H116 V48 H66 C56 48 50 42 34 42Z" fill="none" stroke="currentColor" /></svg>);
    case 'proof': return (
      <svg {...common}><rect x="4" y="6" width="56" height="52" fill="none" stroke="currentColor" />{[14, 22, 30, 38, 46].map((y) => <line key={y} x1="10" x2="54" y1={y} y2={y} stroke="currentColor" />)}
        <rect x="68" y="6" width="48" height="52" fill="none" stroke="currentColor" strokeDasharray="1.5 3" />{[16, 28, 40].map((y) => <line key={y} x1="74" x2="110" y1={y} y2={y} stroke="currentColor" strokeDasharray="1.5 3" />)}</svg>);
  }
}

/** Nº 003: an architectural plan of five rooms. Opening a room zooms the plan into it (Direction B's portal). */
export function Mechanics() {
  const { motion } = useMotion();
  const stage = useRef<HTMLDivElement>(null);
  const plan = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState<RoomId | null>(null);
  const [phase, setPhase] = useState<'plan' | 'zoom' | 'room'>('plan');
  const [zoom, setZoom] = useState<CSSProperties>({});
  const lastBtn = useRef<HTMLButtonElement | null>(null);
  const roomHead = useRef<HTMLHeadingElement>(null);

  const enter = (id: RoomId, btn: HTMLButtonElement) => {
    lastBtn.current = btn;
    const s = stage.current!.getBoundingClientRect(), r = btn.getBoundingClientRect();
    const k = Math.min(s.width / r.width, s.height / r.height);
    const tx = s.left + s.width / 2 - (r.left + r.width / 2), ty = s.top + s.height / 2 - (r.top + r.height / 2);
    setOpen(id);
    if (!motion) { setPhase('room'); return; }
    setZoom({ transform: `translate(${tx.toFixed(1)}px, ${ty.toFixed(1)}px) scale(${k.toFixed(3)})`, transformOrigin: `${r.left - s.left + r.width / 2}px ${r.top - s.top + r.height / 2}px` });
    setPhase('zoom');
    if (s.top < 0 || s.top > innerHeight * 0.4) stage.current!.scrollIntoView({ block: 'start', behavior: 'smooth' });
  };
  useEffect(() => {
    if (phase !== 'zoom') return;
    const t = setTimeout(() => setPhase('room'), 480);
    return () => clearTimeout(t);
  }, [phase]);
  useEffect(() => { if (phase === 'room') roomHead.current?.focus(); }, [phase, open]);
  const back = () => {
    setPhase('plan'); setZoom({}); setOpen(null);
    requestAnimationFrame(() => lastBtn.current?.focus());
  };
  useEffect(() => {
    if (!open) return;
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') back(); };
    addEventListener('keydown', k);
    return () => removeEventListener('keydown', k);
  }, [open]);

  const room = ROOMS.find((r) => r.id === open);
  const idx = room ? ROOMS.indexOf(room) : -1;
  const go = (d: number) => { const n = ROOMS[(idx + d + ROOMS.length) % ROOMS.length]!; setOpen(n.id); setPhase('room'); };

  return (
    <Chapter id="mechanics" no="002" kicker="Protect · Privatize · Verify" aside="Five rooms · every exhibit is a simulation"
      title={<>Don’t trust it.<br />Take it apart.</>}
      lede={<p>Post-quantum authorization, deposit finality, private note ownership, fee routing, proof visibility. Five rooms, one mechanism each: try it instead of reading about it. Open a room; Esc or “Back to plan” returns.</p>}>
      <div className="page">
        <div ref={stage} className={`plan-stage phase-${phase}`}>
          {phase !== 'room' && (
            <div ref={plan} className="plan" style={zoom} aria-hidden={phase === 'zoom'}>
              <span className="plan-axis plan-axis-x micro" aria-hidden="true"><i>A</i><i>B</i><i>C</i><i>D</i></span>
              <ul className="plan-rooms" aria-label="Rooms">
                {ROOMS.map((r) => (
                  <li key={r.id} className={`plan-room pr-${r.id}`}>
                    <button type="button" onClick={(e) => enter(r.id, e.currentTarget)} aria-label={`Room ${r.no}, ${r.name}: ${r.q}`}>
                      <span className="pr-top"><span className="micro">{r.no} · {r.verb}</span><span className="micro pr-enter" aria-hidden="true">Enter →</span></span>
                      <span className="pr-name title">{r.name}</span>
                      <span className="pr-q">{r.q}</span>
                      <Glyph id={r.id} />
                    </button>
                  </li>
                ))}
              </ul>
              <span className="plan-title micro" aria-hidden="true">Plan · level 003 · five rooms · scale: one mechanism</span>
            </div>
          )}
          {phase === 'room' && room && (
            <section className={`room-open room-${room.id}`} aria-labelledby="room-h">
              <header className="room-head">
                <Button variant="outline" size="sm" onClick={back}><span className="om-btn__arrow" aria-hidden="true">←</span> Back to plan</Button>
                <h3 id="room-h" ref={roomHead} tabIndex={-1} className="title room-title"><span className="micro">{room.no} · {room.verb}</span> {room.name}</h3>
                <span className="room-nav">
                  <button type="button" className="chip" onClick={() => go(-1)} aria-label="Previous room">←</button>
                  <span className="micro">{room.no} / 05</span>
                  <button type="button" className="chip" onClick={() => go(1)} aria-label="Next room">→</button>
                </span>
              </header>
              <Suspense fallback={<p className="micro muted room-loading">Opening the room…</p>}>
                <room.C />
              </Suspense>
            </section>
          )}
        </div>
      </div>
    </Chapter>
  );
}
