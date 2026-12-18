/**
 * Small load generator for a LOCAL API instance (never production). No dependencies: node:http keep-alive agent.
 *
 *   node scripts/loadtest.ts <baseUrl> <scenario> [seconds=10] [concurrency=32] [serverPid]
 *
 * Scenarios: health, search-hot (repeated queries), search-miss (a fresh query every request, no memo hits),
 * logo (random token addresses), activity, economics (revenue summary + fees + epochs), mixed.
 * Reports requests/s, p50/p99 latency, status counts, the latency of a /v1/health probe sent every 50 ms alongside
 * (event-loop blocking shows up there) and, with a pid, the server's peak RSS.
 */
import { Agent, request } from 'node:http';
import { execFileSync } from 'node:child_process';

const [base = 'http://127.0.0.1:3901', scenario = 'health', secs = '10', conc = '32', pid] = process.argv.slice(2);
const agent = new Agent({ keepAlive: true, maxSockets: Number(conc) + 4 });
let n = 0;
const rnd = () => Math.random().toString(36).slice(2, 10);
const hex40 = () => Array.from({ length: 40 }, () => '0123456789abcdef'[Math.floor(Math.random() * 16)]).join('');
const HOT = ['pepe', 'doge', 'moon', 'hood', 'omega', 'cat', 'frog', 'rocket', 'based', 'gm'];
const paths: Record<string, () => string> = {
  health: () => '/v1/health',
  'search-hot': () => `/v1/tokens/search?q=${HOT[n % HOT.length]}`,
  'search-miss': () => `/v1/tokens/search?q=zz${rnd()}`,
  logo: () => `/v1/token-logo/4663/0x${hex40()}`,
  activity: () => '/v1/activity',
  economics: () => ['/v1/revenue/summary', '/v1/fees', '/v1/epochs', '/v1/hoodlock/stats'][n % 4]!,
  mixed: () => [`/v1/tokens/search?q=zz${rnd()}`, '/v1/activity', '/v1/revenue/summary', `/v1/token-logo/4663/0x${hex40()}`, '/v1/health'][n % 5]!,
};
const gen = paths[scenario];
if (!gen) throw new Error(`unknown scenario; use one of ${Object.keys(paths).join(', ')}`);

function get(path: string): Promise<{ status: number; ms: number }> {
  const t = performance.now();
  return new Promise((ok) => {
    const r = request(base + path, { agent }, (res) => {
      res.resume();
      res.on('end', () => ok({ status: res.statusCode ?? 0, ms: performance.now() - t }));
    });
    r.on('error', () => ok({ status: 0, ms: performance.now() - t }));
    r.end();
  });
}

const pct = (xs: number[], p: number) => (xs.length ? xs[Math.min(xs.length - 1, Math.floor((p / 100) * xs.length))]! : NaN);
const end = Date.now() + Number(secs) * 1000;
const lat: number[] = [];
const probe: number[] = [];
const statuses: Record<number, number> = {};
let rss = 0;
const sample = () => {
  if (!pid) return;
  try {
    rss = Math.max(rss, Number(execFileSync('ps', ['-o', 'rss=', '-p', pid]).toString().trim()) * 1024);
  } catch {}
};
const rssTimer = setInterval(sample, 250);
const probeLoop = (async () => {
  while (Date.now() < end) {
    probe.push((await get('/v1/health')).ms);
    await new Promise((r) => setTimeout(r, 50));
  }
})();
await Promise.all(
  Array.from({ length: Number(conc) }, async () => {
    while (Date.now() < end) {
      const path = gen();
      n++;
      const r = await get(path);
      lat.push(r.ms);
      statuses[r.status] = (statuses[r.status] ?? 0) + 1;
    }
  }),
);
await probeLoop;
clearInterval(rssTimer);
sample();
lat.sort((a, b) => a - b);
probe.sort((a, b) => a - b);
console.log(
  JSON.stringify({
    scenario,
    seconds: Number(secs),
    concurrency: Number(conc),
    requests: lat.length,
    rps: Math.round(lat.length / Number(secs)),
    p50: +pct(lat, 50).toFixed(1),
    p99: +pct(lat, 99).toFixed(1),
    max: +(lat.at(-1) ?? NaN).toFixed(1),
    statuses,
    healthProbe: { n: probe.length, p50: +pct(probe, 50).toFixed(1), p99: +pct(probe, 99).toFixed(1), max: +(probe.at(-1) ?? NaN).toFixed(1) },
    ...(pid ? { peakRssMB: Math.round(rss / 1048576) } : {}),
  }),
);
agent.destroy();
