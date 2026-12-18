import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { arcPath, bezelTicks, briefTypeSizes, trackPerforations, computeCoreGeometry, CORE_R, LENS_BRIEF, sectorPath, type ArcSegment, type CoreGeometry, type CoreInput } from '../core/geometry.ts';
import { useDocumentHidden, useReducedMotion } from '../motion/MotionProvider.tsx';
import { Row, RuledList } from './RuledList.tsx';
import { Stamp } from './Stamp.tsx';
import { cx, useStableId } from './util.ts';

export interface OmegaCoreProps extends Omit<CoreInput, 'focusedIndex'> {
  /** Controlled orbit focus. Omit to let the Core manage it. */
  focusedIndex?: number;
  onFocusChange?: (index: number) => void;
  /** Enter / click on a destination. */
  onOpen?: (destinationId: string) => void;
  /** Esc with nothing open. */
  onEscape?: () => void;
  /** Printed proof (a <Receipt>) unfolded beneath the Core when the lens is pressed. */
  proof?: ReactNode;
  proofOpen?: boolean;
  onProofOpenChange?: (open: boolean) => void;
  /** Text view (accessible equivalent) — controlled or uncontrolled. */
  textView?: boolean;
  onTextViewChange?: (on: boolean) => void;
  /** Change this on a REAL event (finality, finding detected) to play one restrained pulse. Never on price. */
  pulseKey?: string | number;
  /** Announced politely with the pulse. */
  pulseMessage?: string;
  /** Popup / phone density: hides orbit hints. */
  compact?: boolean;
  /**
   * Lens text form. `full` (default) prints caption, value, unit, note and stamp. `brief` is for discs rendered
   * at about 140–200 px (the extension popup): every state prints one word (or amount) and one unit line at
   * >= 11 px. Mandatory stamps (DEMO, STALE, UNSUPPORTED NETWORK) move to a stamp row directly under the disc;
   * they are part of the component and its accessible name. The summary and the Text view carry the full text.
   */
  lensForm?: 'full' | 'brief';
  /** Hide the built-in Text view switch (when the app provides its own). */
  hideTextToggle?: boolean;
  className?: string;
}

const pct = (v: number) => `${50 + (v / 520) * 100}%`;
const HATCH_SPACING = 7;

function Segment({ s }: { s: ArcSegment }) {
  if (s.ring !== 'track') return null;
  const d = sectorPath(s.innerR, s.outerR, s.start, s.end);
  switch (s.style) {
    case 'ink':
      return <path d={d} className="om-core__seg om-core__seg--ink" fillRule="evenodd" data-meaning={s.meaning} />;
    case 'hatch':
      return null; // drawn by the clipped hatch group + outline below
    case 'dotted':
      return <path d={d} className="om-core__seg om-core__seg--dotted" fillRule="evenodd" data-meaning={s.meaning} />;
    default:
      return <path d={d} className="om-core__seg om-core__seg--outline" fillRule="evenodd" data-meaning={s.meaning} />;
  }
}

/** Lens type sizes in viewBox units. The disc renders ~300 px wide in a popup (compact) and ~400–520 px on
 * larger surfaces, so compact text is set larger in user units to land at the same printed size (≥ 10 px). */
const LENS_TYPE = {
  regular: { caption: 14, valueMax: 62, unit: 15, note: 12.5, stamp: 13, y: { caption: -44, unit: 44, note: 64, stamp: 88, stampNoNote: 72 } },
  compact: { caption: 17.5, valueMax: 70, unit: 18, note: 17, stamp: 16, y: { caption: -48, unit: 50, note: 74, stampNoNote: 80, stamp: 80 } },
} as const;

function LensText({ g, compact, brief }: { g: CoreGeometry; compact?: boolean; brief?: boolean }) {
  const { lens } = g;
  if (brief && lens.brief) {
    const b = lens.brief;
    const size = briefTypeSizes(b);
    return (
      <g className="om-core__lenstext is-brief" aria-hidden="true">
        <text y={LENS_BRIEF.y.word - (LENS_BRIEF.word - size.word) * 0.25} className={cx('om-core__value', !b.amount && 'is-word')} style={{ fontSize: size.word }}>
          {b.truncated ? <tspan className="om-core__approx">≈</tspan> : null}
          {b.word}
        </text>
        <text y={LENS_BRIEF.y.unit} className="om-core__unit om-core__unit--brief" style={{ fontSize: size.unit }}>
          {b.unit}
        </text>
      </g>
    );
  }
  const T = compact ? LENS_TYPE.compact : LENS_TYPE.regular;
  const vlen = lens.value.length + (lens.truncated ? 1 : 0);
  const isWord = lens.value === 'Unknown' || lens.value === 'None';
  const valueSize = Math.min(T.valueMax, (isWord ? 176 : 192) / Math.max(1, vlen * (isWord ? 0.5 : 0.54)));
  // In compact, a note and a stamp do not both fit: the stamp wins (DEMO / STALE / UNKNOWN), else the note prints.
  const noteText = compact ? (lens.noteShort ?? lens.note) : lens.note;
  const showNote = !!noteText && (!compact || !lens.stamp);
  const stampW = lens.stamp ? lens.stamp.length * T.stamp * 0.68 + T.stamp : 0;
  return (
    <g className="om-core__lenstext" aria-hidden="true">
      <text y={T.y.caption} className="om-core__caption" style={{ fontSize: T.caption }}>
        {lens.caption}
      </text>
      <text y={valueSize * 0.36} className={cx('om-core__value', isWord ? 'is-word' : undefined)} style={{ fontSize: valueSize }}>
        {lens.truncated ? <tspan className="om-core__approx">≈</tspan> : null}
        {lens.value}
      </text>
      <text y={T.y.unit} className="om-core__unit" style={{ fontSize: T.unit }}>
        {lens.unit}
      </text>
      {showNote ? (
        <text y={T.y.note} className="om-core__note" style={{ fontSize: Math.min(T.note, 150 / Math.max(1, noteText!.length * 0.68)) }}>
          {noteText}
        </text>
      ) : null}
      {lens.stamp ? (
        <g transform={`translate(0 ${showNote ? T.y.stamp : T.y.stampNoNote})`} className={cx('om-core__stamp', lens.stamp === 'DEMO' ? 'is-demo' : 'is-dotted')}>
          <rect x={-stampW / 2} y={-T.stamp * 0.95} width={stampW} height={T.stamp * 1.6} />
          <text y={T.stamp * 0.3} style={{ fontSize: T.stamp }}>
            {lens.stamp}
          </text>
        </g>
      ) : null}
    </g>
  );
}

/**
 * The Omega Core: a layered disc that is navigation (orbit), feedback (pulse) and proof (lens unfold).
 * Pure SVG + CSS. No requestAnimationFrame: orbit rotation is a CSS transition, the closure and pulse are one-shot
 * CSS animations, and the hatch drift is a stepped (15 fps) CSS animation that pauses while the document is
 * hidden and is removed under reduced motion.
 */
export function OmegaCore(props: OmegaCoreProps) {
  const {
    onOpen,
    onEscape,
    onFocusChange,
    proof,
    proofOpen: proofOpenProp,
    onProofOpenChange,
    textView: textViewProp,
    onTextViewChange,
    pulseKey,
    pulseMessage,
    compact,
    lensForm = 'full',
    hideTextToggle,
    className,
    ...input
  } = props;
  const uid = useStableId('om-core');
  const brief = lensForm === 'brief';
  const reduced = useReducedMotion();
  const hidden = useDocumentHidden();
  const [focusInner, setFocusInner] = useState(-1);
  const focusedIndex = props.focusedIndex ?? focusInner;
  const [proofInner, setProofInner] = useState(false);
  const proofOpen = proofOpenProp ?? proofInner;
  const [textInner, setTextInner] = useState(false);
  const textView = textViewProp ?? textInner;
  const btns = useRef<(HTMLButtonElement | null)[]>([]);
  const lensBtn = useRef<HTMLButtonElement>(null);

  const g = useMemo(
    () => computeCoreGeometry({ ...input, focusedIndex }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [input.vaultBalance, input.walletBalance, input.pending, input.findings, input.destinations, input.state, input.staleSeconds, input.finalBlock, input.vaultName, input.lensDecimals, focusedIndex],
  );

  // Cumulative rotation so the CSS transition always takes the short way round (288° → 0° turns +72°, not −288°).
  const rot = useRef(0);
  {
    const targetDeg = focusedIndex >= 0 ? g.bezelRotation : 0;
    const delta = ((((targetDeg - rot.current) % 360) + 540) % 360) - 180;
    rot.current += delta;
  }

  const setFocus = (i: number) => {
    if (props.focusedIndex === undefined) setFocusInner(i);
    onFocusChange?.(i);
  };
  const setProof = (open: boolean) => {
    if (proofOpenProp === undefined) setProofInner(open);
    onProofOpenChange?.(open);
  };
  const setText = (on: boolean) => {
    if (textViewProp === undefined) setTextInner(on);
    onTextViewChange?.(on);
  };

  const n = g.orbit.length;
  const onOrbitKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const cur = focusedIndex < 0 ? 0 : focusedIndex;
    let next = -1;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = (cur + 1) % n;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = (cur - 1 + n) % n;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = n - 1;
    else if (e.key === 'Escape') {
      e.preventDefault();
      escape();
      return;
    }
    if (next >= 0) {
      e.preventDefault();
      setFocus(next);
      btns.current[next]?.focus();
    }
  };
  const escape = () => {
    if (proofOpen) {
      setProof(false);
      lensBtn.current?.focus();
    } else if (focusedIndex >= 0) {
      setFocus(-1);
      onEscape?.();
    } else onEscape?.();
  };

  // Pulse: one ring on a real event; announce politely.
  const [pulse, setPulse] = useState<{ k: string | number; msg?: string } | null>(null);
  const firstPulse = useRef(true);
  useEffect(() => {
    if (pulseKey === undefined) return;
    if (firstPulse.current) {
      firstPulse.current = false;
      return;
    }
    setPulse({ k: pulseKey, ...(pulseMessage !== undefined ? { msg: pulseMessage } : {}) });
  }, [pulseKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const hatchSegs = g.segments.filter((s) => s.style === 'hatch');
  const clipId = `${uid}-hclip`;
  const walletPath = `${uid}-wp`;
  const wallet = g.segments.find((s) => s.ring === 'wallet')!;
  const lensSeg = g.segments.find((s) => s.ring === 'lens')!;
  const security = g.orbit.find((o) => o.markers.length);
  const hatchLines = useMemo(() => {
    const out: string[] = [];
    const R = CORE_R.trackOuter + 10;
    for (let k = -2 * R; k <= 2 * R; k += HATCH_SPACING) out.push(`M${k - R} ${R}L${k + R} ${-R}`);
    return out.join('');
  }, []);
  const ticks = useMemo(() => bezelTicks(), []);
  const perfs = useMemo(() => trackPerforations(), []);
  const proofId = `${uid}-proof`;

  return (
    <section
      className={cx('om-core', compact && 'is-compact', hidden && 'is-doc-hidden', className)}
      data-state={g.state}
      data-lens={brief ? 'brief' : undefined}
      data-motion={reduced ? 'off' : undefined}
      aria-label={input.vaultName ? `${input.vaultName} · Omega Core` : 'Omega Core'}
    >
      {!hideTextToggle ? (
        <div className="om-core__bar">
          <button type="button" className="om-core__textbtn" aria-pressed={textView} onClick={() => setText(!textView)}>
            <span className={cx('om-core__textbox', textView && 'is-on')} aria-hidden="true" />
            Show as list
          </button>
        </div>
      ) : null}

      {textView ? (
        <div className="om-core__text">
          <RuledList aria-label="Core, as text">
            {g.rows.map((r) => (
              <Row key={r.key} label={r.label} value={r.value} data={r.key !== 'state'} />
            ))}
          </RuledList>
          <nav className="om-core__textnav" aria-label="Core destinations">
            {g.orbit.map((o) => (
              <button key={o.id} type="button" className="om-core__textdest" onClick={() => onOpen?.(o.id)}>
                {o.label}
                {o.markers.length ? <span className="om-marker om-marker--sm" aria-label={`, warning ${o.markers.join(', ')}`}>{o.markers.join(',')}</span> : null}
              </button>
            ))}
            {proof ? (
              <button type="button" className="om-core__textdest" aria-expanded={proofOpen} aria-controls={proofId} onClick={() => setProof(!proofOpen)}>
                {proofOpen ? 'Hide details' : 'Show details'}
              </button>
            ) : null}
          </nav>
        </div>
      ) : (
        <div className="om-core__stage">
          <div className="om-core__disc">
          <svg className="om-core__svg" viewBox="-260 -260 520 520" role="img" aria-labelledby={`${uid}-t`} aria-describedby={`${uid}-d`}>
            <title id={`${uid}-t`}>{`Omega Core: ${g.lens.caption.toLowerCase()} ${g.lens.value} ${g.lens.unit}${g.lens.stamp ? `, ${g.lens.stamp}` : ''}`}</title>
            <desc id={`${uid}-d`}>{g.summary}</desc>
            <defs>
              <path id={walletPath} d={arcPath(CORE_R.wallet + 17, 252, 108, true)} />
              <clipPath id={clipId}>
                {hatchSegs.map((s) => (
                  <path key={s.id} d={sectorPath(s.innerR, s.outerR, s.start, s.end)} />
                ))}
              </clipPath>
            </defs>

            {/* registration crosses: printed matter */}
            <g className="om-core__reg" aria-hidden="true">
              {[
                [-246, -246],
                [246, -246],
                [-246, 246],
                [246, 246],
              ].map(([x, y]) => (
                <path key={`${x}${y}`} d={`M${x! - 7} ${y}h14M${x} ${y! - 7}v14`} />
              ))}
            </g>

            {/* bezel: ticks + index, turns to the focused destination */}
            <g className="om-core__bezel" style={{ ['--om-rot' as string]: `${rot.current}deg` } as CSSProperties}>
              <circle r={CORE_R.bezel} className="om-core__bezelring" />
              {ticks.map((t, i) => (
                <line key={i} x1={t.x1} y1={t.y1} x2={t.x2} y2={t.y2} className={t.major ? 'om-core__tick is-major' : 'om-core__tick'} />
              ))}
            </g>
            <g className="om-core__indexer" style={{ ['--om-rot' as string]: `${rot.current}deg` } as CSSProperties}>
              <path d={`M0 ${-CORE_R.bezel - 3}l-6 -10h12z`} className="om-core__index" />
              {focusedIndex >= 0 ? <line x1="0" y1={-CORE_R.trackOuter - 4} x2="0" y2={-CORE_R.bezel + 14} className="om-core__beam" /> : null}
            </g>

            {/* wallet: open outline (ordinary) */}
            <circle r={CORE_R.wallet} className={cx('om-core__walletfill', `is-${wallet.style}`)} />
            <circle r={CORE_R.wallet} className={cx('om-core__wallet', `is-${wallet.style}`)} />
            {/* brief form: the ring caption would print at ~4 px on a 138 px disc; it stays in the accessible name and text view */}
            {brief ? null : (
              <text className="om-core__walletcap" aria-hidden="true" style={{ fontSize: compact ? 15 : 12 }}>
                <textPath href={`#${walletPath}`} startOffset="50%" textAnchor="middle">
                  {g.walletCaption}
                </textPath>
              </text>
            )}

            {/* transit track */}
            <circle r={CORE_R.trackOuter} className="om-core__guide" />
            <circle r={CORE_R.trackInner} className="om-core__guide" />
            {hatchSegs.length ? (
              <g clipPath={`url(#${clipId})`} className="om-core__hatchclip">
                <path d={hatchLines} className="om-core__hatch" />
              </g>
            ) : null}
            {g.segments.map((s) => (
              <Segment key={s.id} s={s} />
            ))}
            {hatchSegs.map((s) => (
              <path key={`${s.id}-e`} d={sectorPath(s.innerR, s.outerR, s.start, s.end)} className="om-core__seg om-core__seg--hatch-outline" />
            ))}
            <g className="om-core__perf" aria-hidden="true">
              {perfs.map((l, i) => (
                <line key={i} x1={l.x1} y1={l.y1} x2={l.x2} y2={l.y2} />
              ))}
            </g>
            {g.closure ? <path key={`closure-${g.state}`} d={arcPath(CORE_R.trackOuter + 7, 0, 360)} className="om-core__closure" pathLength={1} /> : null}

            {/* lens: the vault */}
            <circle r={CORE_R.lens} className="om-core__lens" />
            {lensSeg.style === 'walls' ? (
              <>
                <circle r={CORE_R.lens} className="om-core__wall" />
                <circle r={CORE_R.lens - 5} className="om-core__wall" />
              </>
            ) : (
              <circle r={CORE_R.lens} className="om-core__wall is-dotted" />
            )}
            <LensText g={g} brief={brief} {...(compact !== undefined ? { compact } : {})} />

            {/* findings: numbered amber markers on the side they concern, with a leader to their destination */}
            {g.markers.map((m) => (
              <g key={m.findingId} className="om-core__marker" data-finding={m.findingId}>
                <line x1={m.x} y1={m.y} x2={m.leaderX} y2={m.leaderY} className="om-core__leader" />
                <circle cx={m.x} cy={m.y} r={compact ? 17 : 14} className="om-core__markerdot" />
                <text x={m.x} y={m.y + (compact ? 6.4 : 5.2)} className="om-core__markern" style={{ fontSize: compact ? 19 : 15 }}>
                  {m.n}
                </text>
              </g>
            ))}

            {/* pulse: one ring per real event */}
            {pulse && !reduced ? <circle key={String(pulse.k)} r={CORE_R.lens} className="om-core__pulse" /> : null}
          </svg>

          <button
            ref={lensBtn}
            type="button"
            className="om-core__lensbtn"
            aria-expanded={proof ? proofOpen : undefined}
            aria-controls={proof ? proofId : undefined}
            aria-describedby={`${uid}-d`}
            onClick={() => (proof ? setProof(!proofOpen) : onOpen?.('proof'))}
            onKeyDown={(e) => e.key === 'Escape' && (e.preventDefault(), escape())}
          >
            <span className="om-sr-only">{proofOpen ? 'Hide details' : 'Show details'}</span>
          </button>

          <div className="om-core__orbit" role="toolbar" aria-label="Core destinations" aria-orientation="horizontal" onKeyDown={onOrbitKey}>
            {g.orbit.map((o, i) => (
              <button
                key={o.id}
                ref={(el) => {
                  btns.current[i] = el;
                }}
                type="button"
                className={cx('om-orb', `is-${o.side}`, o.focused && 'is-focus', o.markers.length > 0 && 'is-risk')}
                style={{ left: pct(o.x), top: pct(o.y) }}
                tabIndex={i === (focusedIndex < 0 ? 0 : focusedIndex) ? 0 : -1}
                onFocus={() => focusedIndex !== i && setFocus(i)}
                onPointerEnter={() => setFocus(i)}
                onClick={() => onOpen?.(o.id)}
                aria-label={`${o.label}${o.markers.length ? `, warning ${o.markers.join(', ')}` : ''}${o.hint ? `: ${o.hint}` : ''}`}
              >
                <span className="om-orb__dot" aria-hidden="true" />
                <span className="om-orb__text" aria-hidden="true">
                  <span className="om-orb__label">
                    {o.label}
                    {o.markers.length ? <span className="om-marker om-marker--sm">{o.markers.join(',')}</span> : null}
                  </span>
                  {o.hint && !compact ? <span className="om-orb__hint">{o.hint}</span> : null}
                </span>
              </button>
            ))}
          </div>
          </div>
          {brief && g.lens.brief?.stamp ? (
            <p className="om-core__stamps" id={`${uid}-s`}>
              <Stamp kind={g.lens.brief.stamp.kind} size="sm" {...(g.lens.brief.stamp.detail ? { detail: g.lens.brief.stamp.detail } : {})} />
            </p>
          ) : null}
        </div>
      )}

      {proof ? (
        <div className={cx('om-core__proof', proofOpen && 'is-open')} id={proofId} inert={!proofOpen} aria-hidden={!proofOpen}>
          <div className="om-core__proofinner">{proof}</div>
        </div>
      ) : null}

      {security && !textView ? (
        <p className="om-sr-only">
          {g.markers.length} finding{g.markers.length === 1 ? '' : 's'}: {g.markers.map((m) => `${m.n}, ${m.label}`).join('; ')}. Open {security.label}.
        </p>
      ) : null}
      <p className="om-sr-only" aria-live="polite">
        {pulse?.msg ?? ''}
      </p>
    </section>
  );
}
