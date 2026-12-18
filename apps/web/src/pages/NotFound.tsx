import { EmptyState } from '@omega/design';
import { Link, PageHeader } from '../app/ui.tsx';

export default function NotFound() {
  return (
    <div className="w-page">
      <PageHeader kicker="Not found" title="Page not found" />
      <EmptyState title="There’s nothing here" body="The link may be old, or the page never existed." action={<Link to="/" className="om-btn om-btn--outline">Go to Overview</Link>} />
    </div>
  );
}
