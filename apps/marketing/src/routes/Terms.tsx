import termsMd from '../../../docs/content/legal/terms-of-use.md?raw';
import { Markdown, stripFrontmatter } from '../lib/markdown.tsx';
import { Link } from '../lib/router.tsx';

/** Terms of use. The text comes from the docs track (apps/docs/content/legal/terms-of-use.md). */
export default function Terms() {
  const { body } = stripFrontmatter(termsMd);
  return (
    <div className="page page-top legal">
      <article className="doc prose"><Markdown source={body} shift={0} /></article>
      <p className="muted">How OMEGA handles data: <Link className="textlink" to="/privacy-policy">privacy policy</Link>. See also: <Link className="textlink" to="/legal/risk">risk disclosures</Link> · <Link className="textlink" to="/legal/rewards">rewards disclosure</Link>.</p>
    </div>
  );
}
