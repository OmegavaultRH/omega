import manifestJson from './generated/manifest.json';

export type Status = 'Live' | 'Launching soon' | 'Coming soon';
export interface Heading { id: string; text: string; depth: number }
export interface PageMeta {
  route: string;
  key: string;
  title: string;
  summary: string;
  status: Status | null;
  section: 'user' | 'developers' | 'legal' | 'status';
  group: string | null;
  kind: 'doc' | 'legal' | 'repo' | 'openapi';
  source: string;
  raw: string;
  updated: string;
  headings: Heading[];
  prev: string | null;
  next: string | null;
}
export interface NavSection { id: string; title: string; groups: { title: string | null; routes: string[] }[] }
export interface Manifest { generated: string; statuses: Status[]; nav: NavSection[]; pages: Record<string, PageMeta> }
export interface SearchRecord { r: string; t: string; h: string | null; a: string | null; x: string }

export const manifest = manifestJson as unknown as Manifest;
export const pageFor = (route: string): PageMeta | undefined => manifest.pages[route];

const loaders = import.meta.glob<{ html: string }>('./generated/pages/*.json', { import: 'default' });
const cache = new Map<string, string>();
export const cachedHtml = (key: string) => cache.get(key);
export async function loadHtml(key: string): Promise<string> {
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const load = loaders[`./generated/pages/${key}.json`];
  if (!load) throw new Error(`no page ${key}`);
  const { html } = await load();
  cache.set(key, html);
  return html;
}

let searchIndex: Promise<SearchRecord[]> | null = null;
export const loadSearch = () => (searchIndex ??= import('./generated/search.json').then((m) => m.default as unknown as SearchRecord[]));

export const SECTION_LABEL: Record<string, string> = { user: 'User guide', developers: 'Developers', legal: 'Legal', status: 'Status' };
