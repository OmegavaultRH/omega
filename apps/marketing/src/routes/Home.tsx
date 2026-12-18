import { lazy, Suspense } from 'react';
import { Arrival } from '../chapters/Arrival.tsx';

// Below the hero: fetched as soon as the home page renders, in parallel with the hero's first paint.
const HomeRest = lazy(() => import('../chapters/HomeRest.tsx'));

export function Home() {
  return (
    <>
      <Arrival />
      <Suspense fallback={<div className="home-rest-fallback" aria-busy="true" />}>
        <HomeRest />
      </Suspense>
    </>
  );
}
