import { Mechanics } from './Mechanics.tsx';
import { Showroom } from './Showroom.tsx';
import { LabDoor, ProofDoor } from './Doors.tsx';
import { useScrollToHash } from '../lib/useHash.ts';

/** Everything below the hero, in its own chunk so the first paint only needs the arrival. Hash links
 *  (/#mechanics …) land once this chunk has mounted. */
export default function HomeRest() {
  useScrollToHash();
  return (
    <>
      <Mechanics />
      <LabDoor />
      <Showroom />
      <ProofDoor />
    </>
  );
}
