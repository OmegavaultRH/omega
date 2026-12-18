import { FEATURES } from '../lib/domain.ts';

type F = (typeof FEATURES)[number];
export const feature = (id: string): F | undefined => FEATURES.find((f) => f.id === id);

/** Availability is printed only from the @omega/domain registry: Live / Launching soon / Coming soon. */
export function Avail({ id, label }: { id: string; label?: string }) {
  const f = feature(id);
  const a = f?.availability ?? 'Coming soon';
  return <span className="avail" data-a={a} title={f?.availabilityText}>{label ? `${label} · ` : ''}{a}</span>;
}

export function FeatureRows({ ids }: { ids: string[] }) {
  return (
    <ul className="feat-rows">
      {ids.map((id) => {
        const f = feature(id);
        if (!f) return null;
        return (
          <li key={id}>
            <span className="feat-name">{f.name}</span>
            <Avail id={id} />
            <span className="feat-text muted">{f.availabilityText}</span>
          </li>
        );
      })}
    </ul>
  );
}
