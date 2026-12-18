/**
 * /ceremony — why the privacy pools need no setup ceremony. The proofs are PLONK over the public Hermez Powers of Tau
 * (a universal setup), so there is no circuit-specific secret to destroy and nothing for participants to contribute.
 * Old coordinator links still land here. The former contribution tooling stays in the repository
 * (contracts/circuits/ceremony) but is not part of the launch.
 */
import { Row, RuledList } from '@omega/design';
import { PageHeader, Section, Note } from '../app/ui.tsx';

const PTAU = 'powersOfTau28_hez_final_15.ptau';
const PTAU_BLAKE2B =
  '982372c867d229c236091f767e703253249a9b432c1710b4f326306bfa2428a17b06240359606cfe4d580b10a5a1f63fbed499527069c18ae17060472969ae6e';

export default function Ceremony() {
  return (
    <div className="w-page" data-testid="no-ceremony">
      <PageHeader
        kicker="Privacy pools · Proof setup"
        title="No setup ceremony needed"
        lede="The privacy pools use PLONK proofs built on a public, universal setup. There is no project-specific secret, so there is nothing to contribute and nothing anyone has to forget."
      />

      <Section n="01" title="How the keys are made">
        <RuledList>
          <Row data={false} label="Proof system" value="PLONK (snarkjs 0.7.6) on BN254. One universal setup serves every circuit." />
          <Row data={false} label="Universal setup" value={`The public Hermez Powers of Tau (${PTAU}), made by many independent participants and published with the snarkjs tools.`} />
          <Row data={false} label="Circuit keys" value="Derived from that file and the circuit alone, with no randomness. Anyone who rebuilds them gets the same bytes." />
          <Row data={false} label="Your browser" value="Downloads the keys from this site and uses them only if their fingerprints match the ones built into the app." />
        </RuledList>
      </Section>

      <Section n="02" title="Check it yourself">
        <RuledList>
          <Row label="Setup file blake2b" value={<code className="om-data" style={{ wordBreak: 'break-all' }}>{PTAU_BLAKE2B}</code>} />
        </RuledList>
        <Note k="Rebuild">
          In the Omega repository, run <code>contracts/circuits/scripts/build.sh</code>. It checks the setup file against the
          published fingerprint, rebuilds the proving keys and the Solidity verifiers, and they must match the files in{' '}
          <code>contracts/src/privacy/generated</code> and the deployed verifier code.
        </Note>
      </Section>
    </div>
  );
}
