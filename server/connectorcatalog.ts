// The connector catalog as GET /api/connectors/catalog answers it (docs/connectors-catalog.md "The catalog API"):
// the kit's built-in and team manifests (`taskdesk catalog --json`, the person's own) and the service's index of the
// MCP Registry (connectorindex.ts), filtered, counted, ordered and cut into pages. Pure: the route gathers the inputs.
//
// Order: connected, featured (by rank), tested (built-in), team, publisher entries with an icon, the rest; community
// and relay entries only when `source` asks for them or `q` is set, and then after all others. With `q` the best
// match goes first within those two halves (web/search.ts `score`, the one search rule of every app).
// Facets count the entries that match `q` and the other two filters (so a picked source still shows the counts of the
// others); `total` is the whole filtered list. A registry entry that a built-in or team manifest replaces
// (`registryName`) is left out, and so are entries Dreamshift cannot run (`unsupported`: OCI or MCPB only).
import { score } from '../web/search.ts';
import { iconPath } from './connectoricons.ts';
import type { Manifest } from './connectorindex.ts';

export const PAGE_SIZE = 50;
/** A built-in or team manifest as the kit lists it. */
export type KitEntry = Manifest & { source?: string; trust?: string; connected?: string[] };
/** One of the person's connectors (`taskdesk list --json`): its name and, when the kit says, the registry entry it came from. */
export type MyConnector = { name: string; registryName?: string };
export type CatalogQuery = { q?: string; source?: string; kind?: string; category?: string; cursor?: string };
export type CatalogEntry = {
  /** What POST /api/connectors/connect takes: the manifest id (built-in, team) or the registry name (registry). */
  id: string;
  /** The connector's default name. */
  name: string;
  title: string;
  about: string;
  publisher: { name?: string; domain?: string } | null;
  icon: string | null;
  category: string;
  source: string;
  trust: string | null;
  auth: { kind: string; keys: { name: string; label?: string; help?: string; url?: string; shared?: boolean }[]; provider?: string };
  vars: { name: string; label?: string; help?: string; required?: boolean; default?: string | null }[];
  accounts: boolean;
  tools: number | null;
  connected: string[];
  featured?: number;
  registryName?: string;
  note?: string;
};
export type CatalogAnswer = {
  total: number;
  facets: { source: Record<string, number>; kind: Record<string, number>; category: Record<string, number> };
  featured: CatalogEntry[];
  entries: CatalogEntry[];
  next: string | null;
  indexing: boolean;
};

/** Sources of the `source` filter and facet: built-in, team, a registry entry's trust, an address the person gave. */
const OUTSIDE = new Set(['community', 'proxy']);

export type Row = { e: CatalogEntry; facet: string; kind: string; category: string; fields: string[]; tier: number };

const list = (v: string | undefined) =>
  (v ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

function facetOf(m: KitEntry): string {
  if (m.source === 'registry') return m.trust === 'vendor' || m.trust === 'proxy' ? m.trust : 'community';
  return m.source === 'team' || m.source === 'url' ? m.source : 'dreamshift';
}

function entryOf(m: KitEntry, connected: string[]): CatalogEntry {
  const registry = m.source === 'registry';
  const tools = typeof m.tools === 'number' ? m.tools : Array.isArray(m.tools) ? m.tools.length : null;
  return {
    id: registry ? (m.registryName ?? m.id) : m.id,
    name: m.id,
    title: m.title || m.id,
    about: m.about ?? '',
    publisher: m.publisher && typeof m.publisher === 'object' ? { ...(m.publisher.name ? { name: m.publisher.name } : {}), ...(m.publisher.domain ? { domain: m.publisher.domain } : {}) } : null,
    icon: iconPath(m.icon),
    category: m.category || 'other',
    source: registry ? 'registry' : facetOf(m),
    trust: registry ? facetOf(m) : (m.trust ?? null),
    auth: { kind: m.auth?.kind ?? 'none', keys: Array.isArray(m.auth?.keys) ? m.auth.keys : [], ...(m.auth?.provider ? { provider: m.auth.provider } : {}) },
    vars: Array.isArray(m.vars) ? m.vars : [],
    accounts: m.accounts === true,
    tools,
    connected,
    ...(typeof m.featured === 'number' && !registry ? { featured: m.featured } : {}),
    ...(m.registryName ? { registryName: m.registryName } : {}),
    ...(m.note ? { note: m.note } : {}),
  };
}

function tierOf(e: CatalogEntry, facet: string): number {
  if (e.connected.length) return 0;
  if (e.featured !== undefined) return 1;
  if (facet === 'dreamshift') return 2;
  if (facet === 'team') return 3;
  if (facet === 'vendor' && e.icon) return 4;
  if (OUTSIDE.has(facet)) return 6;
  return 5;
}

/** The rows of every entry, built once per input (the route keeps them while nothing changed). */
export function catalogRows(kit: KitEntry[], registry: Manifest[], mine: MyConnector[]): Row[] {
  const rows: Row[] = [];
  const replaced = new Set<string>();
  const ids = new Set<string>();
  for (const m of kit) {
    if (!m || typeof m.id !== 'string' || m.unsupported || ids.has(m.id)) continue;
    ids.add(m.id);
    if (m.registryName) replaced.add(m.registryName);
    rows.push(rowOf(m, Array.isArray(m.connected) ? m.connected.filter((n) => typeof n === 'string') : []));
  }
  const byRegistry = new Map<string, string[]>();
  for (const c of mine) if (c.registryName) byRegistry.set(c.registryName, [...(byRegistry.get(c.registryName) ?? []), c.name]);
  for (const m of registry) {
    if (!m || typeof m.id !== 'string' || m.unsupported || !m.registryName || replaced.has(m.registryName)) continue;
    rows.push(rowOf({ ...m, source: 'registry' }, byRegistry.get(m.registryName) ?? []));
  }
  return rows;
}

function rowOf(m: KitEntry, connected: string[]): Row {
  const e = entryOf(m, connected);
  const facet = facetOf(m);
  return { e, facet, kind: e.auth.kind, category: e.category, fields: [e.title, e.name, e.id, e.publisher?.name ?? '', e.publisher?.domain ?? '', e.about], tier: tierOf(e, facet) };
}

const count = (rows: Row[], key: (r: Row) => string) => {
  const out: Record<string, number> = {};
  for (const r of rows) out[key(r)] = (out[key(r)] ?? 0) + 1;
  return out;
};

/** One page of the catalog for a query. */
export function catalogPage(rows: Row[], query: CatalogQuery, indexing: boolean): CatalogAnswer {
  const q = (query.q ?? '').trim().slice(0, 200);
  const sources = list(query.source);
  const kinds = list(query.kind);
  const categories = list(query.category);
  // Without a source asked for and without a search, community and relay entries stay out.
  const sourceOk = (r: Row) => (sources.length ? sources.includes(r.facet) : q || !OUTSIDE.has(r.facet));
  const kindOk = (r: Row) => !kinds.length || kinds.includes(r.kind);
  const categoryOk = (r: Row) => !categories.length || categories.includes(r.category);

  const scores = new Map<Row, number>();
  const matching = q
    ? rows.filter((r) => {
        const s = score(r.fields, q);
        if (s === null) return false;
        scores.set(r, s);
        return true;
      })
    : rows;

  const facets = {
    // The source facet counts every source (also the ones left out by default), so the person sees what is there.
    source: count(
      matching.filter((r) => kindOk(r) && categoryOk(r)),
      (r) => r.facet,
    ),
    kind: count(
      matching.filter((r) => sourceOk(r) && categoryOk(r)),
      (r) => r.kind,
    ),
    category: count(
      matching.filter((r) => sourceOk(r) && kindOk(r)),
      (r) => r.category,
    ),
  };
  const hits = matching.filter((r) => sourceOk(r) && kindOk(r) && categoryOk(r));
  const rank = (r: Row) => r.e.featured ?? Number.MAX_SAFE_INTEGER;
  hits.sort(
    (a, b) =>
      (q ? Number(OUTSIDE.has(a.facet)) - Number(OUTSIDE.has(b.facet)) || scores.get(a)! - scores.get(b)! : 0) ||
      a.tier - b.tier ||
      rank(a) - rank(b) ||
      a.e.title.localeCompare(b.e.title, 'en', { sensitivity: 'base' }) ||
      a.e.id.localeCompare(b.e.id),
  );
  const offset = /^\d{1,7}$/.test(query.cursor ?? '') ? Number(query.cursor) : 0;
  const first = !query.cursor || offset === 0;
  const featured =
    first && !q
      ? hits
          .filter((r) => r.e.featured !== undefined)
          .sort((a, b) => rank(a) - rank(b))
          .map((r) => r.e)
      : [];
  return {
    total: hits.length,
    facets,
    featured,
    entries: hits.slice(offset, offset + PAGE_SIZE).map((r) => r.e),
    next: offset + PAGE_SIZE < hits.length ? String(offset + PAGE_SIZE) : null,
    indexing,
  };
}
