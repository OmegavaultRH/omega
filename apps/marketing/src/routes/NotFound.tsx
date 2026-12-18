import { Link } from '../lib/router.tsx';

export default function NotFound() {
  return (
    <div className="page page-top notfound">
      <p className="micro">404</p>
      <h1 className="display">Nothing printed here.</h1>
      <p className="lede">This page does not exist. <Link className="textlink" to="/">Back to the start</Link>.</p>
    </div>
  );
}
