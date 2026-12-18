import { useCallback, useEffect, useState } from 'react';
import { API_URL, MONITOR_URL, getJson, type Remote } from './api.ts';
import type { ApiHealth, ApiStatus, Diagnostic, Incident, JobProbe, OpsStatus, RoleAssignment } from './types.ts';
import { Dash, Empty, HealthMark, Mono, RemoteView, Section } from './components/common.tsx';
import { Gate } from './components/Gate.tsx';
import { IncidentEditor } from './components/Incidents.tsx';

const NAV = [
  ['health', 'Service health'],
  ['rpc', 'Chain RPC'],
  ['indexer', 'Indexer lag'],
  ['jobs', 'Jobs / queue'],
  ['failed', 'Failed settlement jobs'],
  ['discrepancies', 'Discrepancies'],
  ['incidents', 'Incidents'],
  ['diagnostics', 'Diagnostics'],
  ['roles', 'Roles (view)'],
] as const;

const REFRESH_MS = 15_000;

function loading<T>(base: string, path: string): Remote<T> {
  return { state: 'loading', url: base + path };
}

export function App() {
  const [passphrase, setPassphrase] = useState<string | null>(null);
  if (passphrase === null) return <Gate onUnlock={setPassphrase} />;
  return <Console passphrase={passphrase} onLock={() => setPassphrase(null)} />;
}

function Console({ passphrase, onLock }: { passphrase: string; onLock: () => void }) {
  const [status, setStatus] = useState<Remote<OpsStatus>>(loading(MONITOR_URL, '/ops/status'));
  const [roles, setRoles] = useState<Remote<{ items: RoleAssignment[]; source: string }>>(loading(MONITOR_URL, '/ops/roles'));
  const [diag, setDiag] = useState<Remote<{ items: Diagnostic[] }>>(loading(MONITOR_URL, '/ops/diagnostics'));
  const [incidents, setIncidents] = useState<Remote<{ items: Incident[] }>>(loading(MONITOR_URL, '/ops/incidents'));
  const [apiHealth, setApiHealth] = useState<Remote<ApiHealth>>(loading(API_URL, '/v1/health'));
  const [apiStatus, setApiStatus] = useState<Remote<ApiStatus>>(loading(API_URL, '/v1/status'));

  const refresh = useCallback(async () => {
    const [s, r, d, i, ah, as] = await Promise.all([
      getJson<OpsStatus>(MONITOR_URL, '/ops/status'),
      getJson<{ items: RoleAssignment[]; source: string }>(MONITOR_URL, '/ops/roles'),
      getJson<{ items: Diagnostic[] }>(MONITOR_URL, '/ops/diagnostics'),
      getJson<{ items: Incident[] }>(MONITOR_URL, '/ops/incidents'),
      getJson<ApiHealth>(API_URL, '/v1/health'),
      getJson<ApiStatus>(API_URL, '/v1/status'),
    ]);
    setStatus(s);
    setRoles(r);
    setDiag(d);
    setIncidents(i);
    setApiHealth(ah);
    setApiStatus(as);
  }, []);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), REFRESH_MS);
    return () => clearInterval(t);
  }, [refresh]);

  return (
    <>
      <a className="skip" href="#main">Skip to content</a>
      <header className="banner" role="banner">
        <strong>OMEGA Ops</strong>
        <span>Read-only console. No fund movement, no keys, no note plaintext.</span>
        <span className="gate-tag">LOCAL DEV GATE — not security (see docs/runbooks/ops-access.md)</span>
        <button type="button" onClick={() => void refresh()}>Refresh</button>
        <button type="button" onClick={onLock}>Lock</button>
      </header>
      <div className="layout">
        <nav aria-label="Sections">
          <ul>
            {NAV.map(([id, label]) => (
              <li key={id}>
                <a href={`#${id}`}>{label}</a>
              </li>
            ))}
          </ul>
        </nav>
        <main id="main" tabIndex={-1}>
          <Section id="health" title="Service health and deployment">
            <h3>Monitoring</h3>
            <RemoteView r={status}>
              {(s) => (
                <table>
                  <caption>Overall status and build</caption>
                  <tbody>
                    <tr><th scope="row">Overall</th><td><HealthMark h={s.overall} /></td></tr>
                    <tr><th scope="row">Generated</th><td><Mono>{s.generatedAt}</Mono></td></tr>
                    <tr><th scope="row">Service / code hash</th><td><Mono>{s.version.service} · {s.version.codeHash}</Mono></td></tr>
                    <tr><th scope="row">Node</th><td><Mono>{s.version.node}</Mono></td></tr>
                    <tr><th scope="row">Environment</th><td>{s.deployment.environment}</td></tr>
                    <tr><th scope="row">Omega contracts</th><td>{s.deployment.omegaContracts}</td></tr>
                  </tbody>
                </table>
              )}
            </RemoteView>
            <RemoteView r={status}>
              {(s) =>
                s.alerts.length === 0 ? (
                  <Empty text="No alert rules firing." />
                ) : (
                  <table>
                    <caption>Firing alerts</caption>
                    <thead><tr><th scope="col">Rule</th><th scope="col">Severity</th><th scope="col">Message</th></tr></thead>
                    <tbody>
                      {s.alerts.map((a, i) => (
                        <tr key={i} className={a.severity === 'critical' ? 'row-signal' : ''}>
                          <td><Mono>{a.rule}</Mono></td><td>{a.severity}</td><td>{a.message}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )
              }
            </RemoteView>
            <h3>Public API</h3>
            <RemoteView r={apiHealth}>{(h) => <pre className="raw">{JSON.stringify(h, null, 2)}</pre>}</RemoteView>
            <RemoteView r={apiStatus}>{(h) => <pre className="raw">{JSON.stringify(h, null, 2)}</pre>}</RemoteView>
          </Section>

          <Section id="rpc" title="Chain RPC health">
            <RemoteView r={status}>
              {(s) =>
                s.rpc.length === 0 ? <Empty text="No RPC probes configured." /> : (
                  <table>
                    <caption>RPC probes (provider host only)</caption>
                    <thead>
                      <tr>
                        <th scope="col">Chain</th><th scope="col">Provider</th><th scope="col">Health</th><th scope="col" className="num">Latency ms</th>
                        <th scope="col" className="num">Latest</th><th scope="col" className="num">Finalized</th><th scope="col" className="num">Final lag (blocks)</th>
                        <th scope="col" className="num">Final lag (s)</th><th scope="col">Error</th><th scope="col">Checked</th>
                      </tr>
                    </thead>
                    <tbody>
                      {s.rpc.map((p) => (
                        <tr key={`${p.chainId}-${p.provider}`}>
                          <td>{p.name} <Mono>({p.chainId})</Mono></td><td><Mono>{p.provider}</Mono></td><td><HealthMark h={p.health} /></td>
                          <td className="num"><Dash v={p.latencyMs} /></td><td className="num"><Dash v={p.latestBlock} /></td>
                          <td className="num"><Dash v={p.finalizedBlock} /></td><td className="num"><Dash v={p.finalizedLagBlocks} /></td>
                          <td className="num"><Dash v={p.finalizedLagSeconds} /></td><td><Dash v={p.error} /></td><td><Mono>{p.checkedAt}</Mono></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )
              }
            </RemoteView>
          </Section>

          <Section id="indexer" title="Indexer lag per source">
            <RemoteView r={status}>
              {(s) =>
                s.indexer.length === 0 ? <Empty text="No indexer sources recorded." /> : (
                  <table>
                    <caption>Indexer checkpoints vs finalized head</caption>
                    <thead>
                      <tr>
                        <th scope="col">Source</th><th scope="col">Chain</th><th scope="col">Health</th><th scope="col" className="num">Checkpoint</th>
                        <th scope="col" className="num">Head</th><th scope="col" className="num">Lag (blocks)</th><th scope="col">Last run</th>
                        <th scope="col">Status</th><th scope="col" className="num">Events</th><th scope="col" className="num">Reorgs</th>
                      </tr>
                    </thead>
                    <tbody>
                      {s.indexer.map((x) => (
                        <tr key={x.sourceId}>
                          <td><Mono>{x.sourceId}</Mono></td><td><Mono>{x.chainId}</Mono></td><td><HealthMark h={x.health} /></td>
                          <td className="num"><Dash v={x.checkpointBlock} /></td><td className="num"><Dash v={x.headBlock} /></td>
                          <td className="num"><Dash v={x.lagBlocks} /></td><td><Dash v={x.lastRunAt} /></td><td><Dash v={x.lastRunStatus} /></td>
                          <td className="num"><Mono>{x.events}</Mono></td><td className="num"><Mono>{x.reorgs}</Mono></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )
              }
            </RemoteView>
          </Section>

          <Section id="jobs" title="Jobs and queue status">
            <RemoteView r={status}>{(s) => <JobTable jobs={s.jobs} caption="All jobs" empty="No job runs recorded." />}</RemoteView>
          </Section>

          <Section id="failed" title="Failed settlement jobs">
            <RemoteView r={status}>
              {(s) => <JobTable jobs={s.failedSettlementJobs} caption="Settlement jobs with failures" empty="No failed settlement jobs." />}
            </RemoteView>
          </Section>

          <Section id="discrepancies" title="Reconciliation discrepancies">
            <RemoteView r={status}>
              {(s) =>
                s.discrepancies.length === 0 ? <Empty text="No discrepancies recorded by the reconciliation job." /> : (
                  <table>
                    <caption>Contract liabilities vs indexed records (never hidden)</caption>
                    <thead>
                      <tr>
                        <th scope="col">Check</th><th scope="col">Severity</th><th scope="col">Asset</th><th scope="col" className="num">Expected</th>
                        <th scope="col" className="num">Actual</th><th scope="col">Detected</th><th scope="col">Resolved</th>
                      </tr>
                    </thead>
                    <tbody>
                      {s.discrepancies.map((d) => (
                        <tr key={d.id} className={d.severity === 'critical' && !d.resolved ? 'row-signal' : ''}>
                          <td><Mono>{d.check}</Mono></td><td>{d.severity}</td><td><Dash v={d.asset} /></td>
                          <td className="num"><Mono>{d.expected}</Mono></td><td className="num"><Mono>{d.actual}</Mono></td>
                          <td><Mono>{d.detectedAt}</Mono></td><td>{d.resolved ? 'yes' : 'no'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )
              }
            </RemoteView>
          </Section>

          <Section id="incidents" title="Incident status (local JSON)">
            <p className="muted">
              Edits are saved to the monitoring service's local incidents file. Only incidents marked public appear on the status page.
            </p>
            <RemoteView r={incidents}>
              {(d) => <IncidentEditor initial={d.items} passphrase={passphrase} onSaved={() => void refresh()} />}
            </RemoteView>
          </Section>

          <Section id="diagnostics" title="Error diagnostics (redacted)">
            <RemoteView r={diag}>
              {(d) =>
                d.items.length === 0 ? <Empty text="No errors recorded." /> : (
                  <table>
                    <caption>Recent errors; addresses, keys, credentials and long hex are masked by the service</caption>
                    <thead><tr><th scope="col">At</th><th scope="col">Job</th><th scope="col">Message</th></tr></thead>
                    <tbody>
                      {d.items.map((x, i) => (
                        <tr key={i}><td><Mono>{x.at}</Mono></td><td><Mono>{x.job}</Mono></td><td className="wrap">{x.message}</td></tr>
                      ))}
                    </tbody>
                  </table>
                )
              }
            </RemoteView>
          </Section>

          <Section id="roles" title="Role management — view only">
            <p className="muted">
              Read from indexed <code>RoleGranted</code>/<code>RoleRevoked</code> events. This console offers no role actions; any role
              change is an onchain transaction through the reviewed multisig process.
            </p>
            <RemoteView r={roles}>
              {(d) =>
                d.items.length === 0 ? <Empty text={`No role assignments indexed (source: ${d.source}).`} /> : (
                  <table>
                    <caption>Current role holders (source: {d.source})</caption>
                    <thead>
                      <tr>
                        <th scope="col">Chain</th><th scope="col">Contract</th><th scope="col">Role</th><th scope="col">Account</th>
                        <th scope="col" className="num">Granted at block</th><th scope="col">Tx</th>
                      </tr>
                    </thead>
                    <tbody>
                      {d.items.map((x, i) => (
                        <tr key={i}>
                          <td><Mono>{x.chainId}</Mono></td>
                          <td>{x.contractName} <Mono>{x.contract}</Mono></td>
                          <td>{x.roleName ?? <Mono>{x.role}</Mono>}</td>
                          <td><Mono>{x.account}</Mono></td>
                          <td className="num"><Mono>{x.grantedAtBlock}</Mono></td>
                          <td><Mono>{x.txHash}</Mono></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )
              }
            </RemoteView>
          </Section>
        </main>
      </div>
    </>
  );
}

function JobTable({ jobs, caption, empty }: { jobs: JobProbe[]; caption: string; empty: string }) {
  if (jobs.length === 0) return <Empty text={empty} />;
  return (
    <table>
      <caption>{caption}</caption>
      <thead>
        <tr>
          <th scope="col">Job</th><th scope="col">Health</th><th scope="col">Last status</th><th scope="col">Last run</th>
          <th scope="col" className="num">Failures 24h</th><th scope="col">Last error (redacted)</th>
        </tr>
      </thead>
      <tbody>
        {jobs.map((j) => (
          <tr key={j.job} className={j.health === 'down' ? 'row-signal' : ''}>
            <td><Mono>{j.job}</Mono></td><td><HealthMark h={j.health} /></td><td><Dash v={j.lastStatus} /></td>
            <td><Dash v={j.lastRunAt} /></td><td className="num"><Mono>{j.failuresLast24h}</Mono></td><td className="wrap"><Dash v={j.lastError} /></td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
