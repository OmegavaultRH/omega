/** Brand lockup for the web shell: the shared block Ω (OmegaMark) on a glass tile + wordmark. */
import { OmegaMark } from '@omega/design/glass';

export function Brand({ compact }: { compact?: boolean }) {
  return (
    <span className="g-brand">
      <span className="g-brand__tile">
        <OmegaMark size={20} />
      </span>
      {compact ? null : <span className="g-brand__word">OMEGA</span>}
    </span>
  );
}
