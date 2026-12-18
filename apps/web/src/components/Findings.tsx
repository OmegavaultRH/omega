import type { ReactNode } from 'react';
import { FindingNote } from '@omega/design';
import type { AnalysisReport, Finding } from '@omega/security';
import { Note } from '../app/ui.tsx';

const SEV: Record<Finding['severity'], 'info' | 'warning' | 'high'> = { info: 'info', low: 'info', medium: 'warning', high: 'high', critical: 'high' };
const BASIS: Record<Finding['basis'], 'confirmed' | 'heuristic' | 'unknown'> = { evidence: 'confirmed', heuristic: 'heuristic', unknown: 'unknown' };

/** Readable names for analyzer evidence keys; unknown keys print as-is. Exact base units stay secondary. */
const EVIDENCE_LABEL: Record<string, string> = { amount: 'Amount', valueWei: 'Exact value' };

/** Plain first sentence for the riskiest kinds of finding; the analyzer's exact title follows in the evidence. */
const PLAIN_LEAD: Partial<Record<Finding['category'], string>> = {
  unlimited_approval: 'This gives permission to spend all of this token. That’s risky.',
  operator_approval: 'This lets someone move your NFTs. That’s risky.',
  known_malicious: 'This address is on a list of known scams. Don’t sign.',
  unexpected_spender: 'This gives spending permission to someone you didn’t expect.',
  unexpected_recipient: 'The money may not go where you expect.',
  zero_min_output: 'This swap accepts any price, even almost nothing back.',
  wrong_chain: 'Your wallet is on the wrong network.',
  simulation_reverted: 'This transaction would fail if you sent it now.',
};

/** Analyzer report: verdict line (never "safe"), caveat, numbered findings split by evidence kind. */
export function AnalysisView({ report, source, start = 1 }: { report: AnalysisReport; source: string; start?: number }) {
  return (
    <div className="w-stack" aria-label="Transaction analysis">
      <p className="w-row">
        <b className="w-verdict">{report.verdictText}</b>
        <span className="om-micro">Checked on this device · nothing sent to anyone else</span>
      </p>
      {report.caveat ? <Note k="Good to know">{report.caveat}</Note> : null}
      {report.findings.map((f, i) => (
        <FindingNote
          key={f.id}
          n={start + i}
          title={PLAIN_LEAD[f.category] ?? f.title}
          severity={SEV[f.severity]}
          evidence={[{ kind: BASIS[f.basis], text: PLAIN_LEAD[f.category] ? `${f.title}. ${f.explanation}` : f.explanation }, ...Object.entries(f.evidence).slice(0, 4).map(([k, v]) => ({ kind: BASIS[f.basis], text: `${EVIDENCE_LABEL[k] ?? k}: ${v}` }))]}
          source={`${source} · ${f.basis === 'evidence' ? 'we read this from the transaction data' : f.basis === 'heuristic' ? 'our best guess' : 'we don’t know'} · confidence ${f.confidence}`}
        />
      ))}
      {report.limitations.length ? (
        <details>
          <summary className="om-micro">What we couldn’t check ({report.limitations.length})</summary>
          <ul className="w-doc">
            {report.limitations.map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}

/**
 * The analysis in one line (verdict · notes · checks that match), with everything else one tap away. A high-risk
 * finding or a failed check opens the details by itself.
 */
export function SecuritySummary({ report, source, checks = [], children }: { report: AnalysisReport; source: string; checks?: readonly { label: string; ok: boolean; detail: string }[]; children?: ReactNode }) {
  const serious = report.findings.some((f) => f.severity === 'high' || f.severity === 'critical');
  const failed = checks.filter((c) => !c.ok).length;
  const notes = report.findings.length;
  return (
    <details className={`w-secsum${serious || failed ? ' is-warn' : ''}`} open={serious || failed > 0} data-testid="security-summary">
      <summary>
        <b>{report.verdictText}</b>
        <span className="w-secsum__meta">
          {checks.length ? ` · ${checks.length - failed}/${checks.length} checks match` : ''}
          {notes ? ` · ${notes} note${notes > 1 ? 's' : ''}` : ''} · checked on this device
        </span>
      </summary>
      <div className="w-secsum__body">
        {checks.length ? (
          <ul className="w-secsum__checks">
            {checks.map((c) => (
              <li key={c.label} className={c.ok ? 'is-ok' : 'is-bad'}>
                <span aria-hidden="true">{c.ok ? '✓' : '✕'}</span> {c.label} <span className="om-data om-muted">{c.detail}</span>
              </li>
            ))}
          </ul>
        ) : null}
        <AnalysisView report={report} source={source} />
        {children}
      </div>
    </details>
  );
}
