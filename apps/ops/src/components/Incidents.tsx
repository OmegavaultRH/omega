import { useEffect, useState } from 'react';
import { putIncidents, type Remote } from '../api.ts';
import type { Incident, IncidentStatus } from '../types.ts';
import { Mono } from './common.tsx';

const STATUSES: IncidentStatus[] = ['investigating', 'identified', 'monitoring', 'resolved'];
const IMPACTS: Incident['impact'][] = ['none', 'minor', 'major', 'critical'];

function newIncident(): Incident {
  const now = new Date().toISOString();
  return {
    id: `inc-${now.replace(/[-:.TZ]/g, '').slice(0, 14)}`,
    title: '',
    status: 'investigating',
    impact: 'minor',
    components: [],
    startedAt: now,
    updatedAt: now,
    resolvedAt: null,
    updates: [],
    public: false,
  };
}

/** Local incident status editor. Writes the monitoring service's local incidents JSON via PUT. */
export function IncidentEditor({ initial, passphrase, onSaved }: { initial: Incident[]; passphrase: string; onSaved: () => void }) {
  const [items, setItems] = useState<Incident[]>(initial);
  const [dirty, setDirty] = useState(false);
  const [saveResult, setSaveResult] = useState<Remote<unknown> | null>(null);
  const [draftMsg, setDraftMsg] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!dirty) setItems(initial);
  }, [initial, dirty]);

  const update = (id: string, patch: Partial<Incident>) => {
    setDirty(true);
    setItems((xs) => xs.map((x) => (x.id === id ? { ...x, ...patch, updatedAt: new Date().toISOString() } : x)));
  };

  const addUpdate = (inc: Incident) => {
    const msg = (draftMsg[inc.id] ?? '').trim();
    if (!msg) return;
    const at = new Date().toISOString();
    update(inc.id, { updates: [...inc.updates, { at, status: inc.status, message: msg }] });
    setDraftMsg((d) => ({ ...d, [inc.id]: '' }));
  };

  const resolve = (inc: Incident) => {
    const at = new Date().toISOString();
    update(inc.id, { status: 'resolved', resolvedAt: at, updates: [...inc.updates, { at, status: 'resolved', message: 'Resolved.' }] });
  };

  const save = async () => {
    const r = await putIncidents(items, passphrase);
    setSaveResult(r);
    if (r.state === 'ok') {
      setDirty(false);
      onSaved();
    }
  };

  return (
    <div>
      <div className="toolbar">
        <button
          type="button"
          onClick={() => {
            setDirty(true);
            setItems((xs) => [newIncident(), ...xs]);
          }}
        >
          Add incident
        </button>
        <button type="button" onClick={save} disabled={!dirty}>
          Save to monitoring
        </button>
        {dirty && <span className="signal">Unsaved changes</span>}
        {saveResult?.state === 'ok' && !dirty && <span>Saved <Mono>{saveResult.fetchedAt}</Mono></span>}
        {saveResult && saveResult.state !== 'ok' && saveResult.state !== 'loading' && (
          <span className="signal" role="alert">
            Save failed: {saveResult.state === 'error' ? `HTTP ${saveResult.status} ${saveResult.message}` : saveResult.message} (<Mono>{saveResult.url}</Mono>)
          </span>
        )}
      </div>
      {items.length === 0 && <p className="muted">No incidents recorded.</p>}
      {items.map((inc) => (
        <fieldset key={inc.id} className="incident">
          <legend>
            <Mono>{inc.id}</Mono> · {inc.status} {inc.public ? '· public' : '· internal'}
          </legend>
          <div className="grid2">
            <label>
              Title (public text)
              <input value={inc.title} onChange={(e) => update(inc.id, { title: e.target.value })} />
            </label>
            <label>
              Components (comma separated)
              <input
                value={inc.components.join(', ')}
                onChange={(e) => update(inc.id, { components: e.target.value.split(',').map((s) => s.trim()).filter(Boolean) })}
              />
            </label>
            <label>
              Status
              <select value={inc.status} onChange={(e) => update(inc.id, { status: e.target.value as IncidentStatus })}>
                {STATUSES.map((s) => (
                  <option key={s}>{s}</option>
                ))}
              </select>
            </label>
            <label>
              Impact
              <select value={inc.impact} onChange={(e) => update(inc.id, { impact: e.target.value as Incident['impact'] })}>
                {IMPACTS.map((s) => (
                  <option key={s}>{s}</option>
                ))}
              </select>
            </label>
            <label className="check">
              <input type="checkbox" checked={inc.public} onChange={(e) => update(inc.id, { public: e.target.checked })} /> Show on public status page
            </label>
            <span className="muted">
              Started <Mono>{inc.startedAt}</Mono> · updated <Mono>{inc.updatedAt}</Mono>
              {inc.resolvedAt && (
                <>
                  {' '}· resolved <Mono>{inc.resolvedAt}</Mono>
                </>
              )}
            </span>
          </div>
          <table>
            <caption>Updates for {inc.id}</caption>
            <thead>
              <tr>
                <th scope="col">At (UTC)</th>
                <th scope="col">Status</th>
                <th scope="col">Message</th>
              </tr>
            </thead>
            <tbody>
              {inc.updates.length === 0 && (
                <tr>
                  <td colSpan={3} className="muted">No updates yet.</td>
                </tr>
              )}
              {inc.updates.map((u, i) => (
                <tr key={i}>
                  <td><Mono>{u.at}</Mono></td>
                  <td>{u.status}</td>
                  <td>{u.message}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="toolbar">
            <label className="grow">
              New update (public text; no addresses, keys or user data)
              <input value={draftMsg[inc.id] ?? ''} onChange={(e) => setDraftMsg((d) => ({ ...d, [inc.id]: e.target.value }))} />
            </label>
            <button type="button" onClick={() => addUpdate(inc)}>
              Add update
            </button>
            {inc.status !== 'resolved' && (
              <button type="button" onClick={() => resolve(inc)}>
                Resolve
              </button>
            )}
          </div>
        </fieldset>
      ))}
    </div>
  );
}
