/**
 * Monitoring HTTP (127.0.0.1 only). LOCAL DEV GATE: incident writes require `x-ops-passphrase` matching
 * OPS_DEV_PASSPHRASE. This is not authentication; production needs SSO/WebAuthn + least privilege
 * (docs/runbooks/ops-access.md). No endpoint here can move funds, read keys or show note plaintext.
 */
import { createServer, type Server } from 'node:http';
import { createHash, timingSafeEqual, randomUUID } from 'node:crypto';
import type { Db } from '@omega/indexer';
import { buildOpsStatus, buildStatusPage, diagnostics, IncidentFile, incidentTextProblems, readIncidents, roleAssignments, writeIncidents, type MonitorConfig } from './monitor.ts';
import type { Incident, OpsStatus } from './types.ts';

export interface MonitorServerOptions {
  db: Db;
  config: MonitorConfig;
  incidentsPath: string;
  passphrase?: string | undefined;
  allowedOrigins?: string[];
  statusCacheMs?: number;
  /**
   * Extra Host header names accepted besides loopback, e.g. `monitoring.railway.internal` when the service listens on
   * a private network (infra/railway/monitoring). Never a public hostname: this server has no authentication.
   */
  allowedHosts?: string[];
}

const sha = (s: string) => createHash('sha256').update(s).digest();

/** True for Host headers naming the loopback interface (any port). */
export function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return false;
  const m = /^(\[[^\]]+\]|[^:]+)(?::\d{1,5})?$/.exec(host.trim().toLowerCase());
  return !!m && ['127.0.0.1', 'localhost', '[::1]'].includes(m[1]!);
}

/** True for loopback or an exact allow-listed host name (any port). */
export function isAllowedHost(host: string | undefined, allowed: readonly string[] = []): boolean {
  if (isLoopbackHost(host)) return true;
  if (!host || !allowed.length) return false;
  const m = /^(\[[^\]]+\]|[^:]+)(?::\d{1,5})?$/.exec(host.trim().toLowerCase());
  return !!m && allowed.map((a) => a.toLowerCase()).includes(m[1]!);
}

export function createMonitorServer(o: MonitorServerOptions): Server {
  const origins = o.allowedOrigins ?? ['http://127.0.0.1:3400', 'http://localhost:3400'];
  let cache: { at: number; status: OpsStatus } | null = null;
  const status = async () => {
    if (cache && Date.now() - cache.at < (o.statusCacheMs ?? 10_000)) return cache.status;
    cache = { at: Date.now(), status: await buildOpsStatus(o.db, o.config) };
    return cache.status;
  };
  return createServer(async (req, res) => {
    const requestId = randomUUID();
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    const h: Record<string, string> = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-request-id': requestId, 'x-content-type-options': 'nosniff' };
    if (origin && origins.includes(origin)) Object.assign(h, { 'access-control-allow-origin': origin, vary: 'Origin' });
    const send = (code: number, body: unknown) => {
      res.writeHead(code, h);
      res.end(JSON.stringify(body));
    };
    const err = (code: number, c: string, message: string) => send(code, { error: { code: c, message, requestId } });
    try {
      // DNS-rebinding guard: this server binds to loopback, but a hostile page can rebind its own domain to
      // 127.0.0.1 and then read /ops/* same-origin. Such requests carry the attacker's Host header.
      const url = new URL(req.url ?? '/', 'http://localhost');
      // Liveness only (no data): platform health probes send their own Host header.
      if (req.method === 'GET' && url.pathname === '/health') return send(200, { status: 'ok' });
      if (!isAllowedHost(req.headers.host, o.allowedHosts)) return err(421, 'misdirected_request', 'host not allowed');
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { ...h, 'access-control-allow-methods': 'GET, PUT, OPTIONS', 'access-control-allow-headers': 'content-type, x-ops-passphrase', 'access-control-max-age': '600' });
        return res.end();
      }
      const p = url.pathname;
      if (req.method === 'GET' && p === '/ops/status') return send(200, await status());
      if (req.method === 'GET' && p === '/ops/roles') return send(200, { items: roleAssignments(o.db), source: 'indexed RoleGranted/RoleRevoked events (view only; no actions)' });
      if (req.method === 'GET' && p === '/ops/diagnostics') return send(200, { items: diagnostics(o.db) });
      if (req.method === 'GET' && p === '/ops/incidents') return send(200, { items: readIncidents(o.incidentsPath) });
      if (req.method === 'GET' && p === '/public/status.json') {
        h['cache-control'] = 'public, max-age=30';
        h['access-control-allow-origin'] = '*';
        return send(200, buildStatusPage(await status(), readIncidents(o.incidentsPath)));
      }
      if (req.method === 'PUT' && p === '/ops/incidents') {
        if (!o.passphrase) return err(503, 'disabled', 'incident editing is disabled: OPS_DEV_PASSPHRASE is not set');
        const given = req.headers['x-ops-passphrase'];
        if (typeof given !== 'string' || !timingSafeEqual(sha(given), sha(o.passphrase))) return err(401, 'unauthorized', 'missing or wrong x-ops-passphrase (local dev gate)');
        let size = 0;
        const chunks: Buffer[] = [];
        for await (const c of req) {
          size += (c as Buffer).length;
          if (size > 256 * 1024) return err(413, 'too_large', 'body too large');
          chunks.push(c as Buffer);
        }
        let parsed;
        try {
          parsed = IncidentFile.safeParse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          return err(400, 'invalid_request', 'body is not JSON');
        }
        if (!parsed.success) return err(400, 'invalid_request', parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
        const items = parsed.data.items as Incident[];
        const problems = incidentTextProblems(items);
        if (problems.length) return err(400, 'invalid_request', problems.join('; '));
        writeIncidents(o.incidentsPath, items);
        return send(200, { items, saved: true });
      }
      return err(404, 'not_found', 'no such endpoint');
    } catch (e) {
      return err(500, 'internal', (e as Error).name);
    }
  });
}
