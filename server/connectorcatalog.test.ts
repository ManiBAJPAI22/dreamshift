// The connector catalog (connectorcatalog.ts): filters, facets, order and pages; the MCP Registry index
// (connectorindex.ts) with an injected fetch (no network in tests); the icon route's refusals (connectoricons.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { catalogPage, catalogRows, type KitEntry } from './connectorcatalog.ts';
import { ConnectorIndex, type Manifest } from './connectorindex.ts';
import { fetchIcon, iconHash, iconPath, privateAddress, resetIcons, serveIcon, type IconDeps, type IconResponse } from './connectoricons.ts';

const kit: KitEntry[] = [
  { id: 'linear', title: 'Linear', about: 'Issues', icon: 'linear.svg', category: 'tasks', featured: 2, registryName: 'app.linear/linear', auth: { kind: 'oauth' }, source: 'dreamshift', trust: 'tested', connected: ['linear', 'linear-work'] },
  { id: 'notion', title: 'Notion', about: 'Pages', icon: 'notion.svg', category: 'work', featured: 1, auth: { kind: 'oauth' }, source: 'dreamshift', trust: 'tested', connected: [] },
  { id: 'cua', title: 'Computer', about: 'This computer', category: 'auto', auth: { kind: 'none' }, source: 'dreamshift', trust: 'tested' },
  { id: 'crm', title: 'Team CRM', about: 'Customers', category: 'sales', auth: { kind: 'key', keys: [{ name: 'CRM_KEY' }] }, source: 'team' },
];
const reg = (name: string, o: Partial<Manifest> = {}): Manifest => ({ id: name.split('/').pop()!, title: name.split('/').pop()!, registryName: name, category: 'data', auth: { kind: 'none' }, trust: 'vendor', ...o });
const registry: Manifest[] = [
  reg('com.example/zeta', { icon: 'https://cdn.example.com/zeta.svg', title: 'Zeta' }),
  reg('com.example/alpha', { title: 'Alpha' }),
  reg('io.github.someone/notes', { trust: 'community', title: 'Notes', about: 'notes relay' }),
  reg('com.relay/everything', { trust: 'proxy', title: 'Everything relay', auth: { kind: 'oauth' } }),
  // Replaced by the built-in linear (its registryName): never listed twice.
  reg('app.linear/linear', { title: 'Linear (registry)' }),
  // Only an OCI image: Dreamshift cannot run it.
  reg('com.example/docker-only', { unsupported: 'oci' }),
];

test('the default page: connected, featured, tested, team, publisher with icon, the rest; no community or relays', () => {
  const rows = catalogRows(kit, registry, []);
  const p = catalogPage(rows, {}, false);
  assert.deepEqual(
    p.entries.map((e) => e.id),
    ['linear', 'notion', 'cua', 'crm', 'com.example/zeta', 'com.example/alpha'],
  );
  assert.equal(p.total, 6);
  assert.equal(p.next, null);
  assert.equal(p.indexing, false);
  // The source facet still counts what is left out by default, so the person sees it is there.
  assert.deepEqual(p.facets.source, { dreamshift: 3, team: 1, vendor: 2, community: 1, proxy: 1 });
  assert.deepEqual(p.facets.kind, { oauth: 2, none: 3, key: 1 });
  assert.deepEqual(
    p.featured.map((e) => e.id),
    ['notion', 'linear'],
  );
  const linear = p.entries[0];
  assert.deepEqual(linear.connected, ['linear', 'linear-work']);
  assert.equal(linear.icon, '/connectors/linear.svg');
  assert.equal(linear.source, 'dreamshift');
  const zeta = p.entries.find((e) => e.id === 'com.example/zeta')!;
  assert.equal(zeta.source, 'registry');
  assert.equal(zeta.trust, 'vendor');
  assert.equal(zeta.name, 'zeta');
  assert.match(String(zeta.icon), /^\/connector-icons\/[0-9a-f]{64}\.svg$/);
  assert.ok(!p.entries.some((e) => e.title === 'Linear (registry)' || e.id === 'com.example/docker-only'));
});

test('filters: source asks for community, kind and category narrow, facets count the other filters', () => {
  const rows = catalogRows(kit, registry, []);
  const community = catalogPage(rows, { source: 'community,proxy' }, false);
  assert.deepEqual(
    community.entries.map((e) => e.id),
    ['com.relay/everything', 'io.github.someone/notes'],
  );
  assert.deepEqual(community.facets.kind, { oauth: 1, none: 1 });
  const oauth = catalogPage(rows, { kind: 'oauth' }, false);
  assert.deepEqual(
    oauth.entries.map((e) => e.id),
    ['linear', 'notion'],
  );
  // The kind facet ignores the kind filter itself (the other kinds stay pickable); source counts within the kind.
  assert.deepEqual(oauth.facets.kind, { oauth: 2, none: 3, key: 1 });
  assert.deepEqual(oauth.facets.source, { dreamshift: 2, proxy: 1 });
  const sales = catalogPage(rows, { category: 'sales' }, false);
  assert.deepEqual(
    sales.entries.map((e) => e.id),
    ['crm'],
  );
  assert.deepEqual(sales.featured, []);
});

test('search: best match first, community and relays found but after the others, no featured row', () => {
  const rows = catalogRows(kit, registry, []);
  const p = catalogPage(rows, { q: 'notes' }, false);
  assert.deepEqual(
    p.entries.map((e) => e.id),
    ['io.github.someone/notes'],
  );
  const relay = catalogPage(rows, { q: 'e' }, false);
  // Community and relay entries come after every tested or publisher entry, whatever their score.
  const outside = relay.entries.map((e) => e.trust === 'community' || e.trust === 'proxy');
  assert.ok(outside.includes(true) && outside.includes(false), JSON.stringify(relay.entries.map((e) => e.id)));
  assert.equal(outside.indexOf(true), outside.lastIndexOf(false) + 1);
  assert.deepEqual(relay.featured, []);
  const n = catalogPage(rows, { q: 'not' }, false);
  assert.equal(n.entries[0].id, 'notion', 'title starts with the query before a match in the about line');
});

test('pages of 50 with a cursor; featured only on the first page', () => {
  const many = Array.from({ length: 120 }, (_, i) => reg(`com.example/s${String(i).padStart(3, '0')}`, { title: `Server ${String(i).padStart(3, '0')}` }));
  const rows = catalogRows(kit, many, []);
  const first = catalogPage(rows, {}, true);
  assert.equal(first.total, 124);
  assert.equal(first.entries.length, 50);
  assert.equal(first.next, '50');
  assert.equal(first.indexing, true);
  assert.equal(first.featured.length, 2);
  const second = catalogPage(rows, { cursor: '50' }, true);
  assert.equal(second.entries[0].id, 'com.example/s046');
  assert.deepEqual(second.featured, []);
  const last = catalogPage(rows, { cursor: '100' }, true);
  assert.equal(last.entries.length, 24);
  assert.equal(last.next, null);
  assert.equal(catalogPage(rows, { cursor: 'nonsense' }, true).entries[0].id, 'linear', 'a bad cursor is the first page');
});

test('registry entries are connected through the registry name the kit lists', () => {
  const rows = catalogRows([], registry, [{ name: 'alpha-work', registryName: 'com.example/alpha' }]);
  const p = catalogPage(rows, {}, false);
  assert.equal(p.entries[0].id, 'com.example/alpha');
  assert.deepEqual(p.entries[0].connected, ['alpha-work']);
});

// --- The index ---------------------------------------------------------------------------------------------------

const item = (name: string, o: { status?: string; isLatest?: boolean; title?: string } = {}) => ({
  server: { name, title: o.title ?? name, description: 'd', version: '1.0.0', remotes: [{ type: 'streamable-http', url: `https://${name.replace('/', '.')}.example.com/mcp` }] },
  _meta: { 'io.modelcontextprotocol.registry/official': { status: o.status ?? 'active', isLatest: o.isLatest ?? true } },
});
const convert = (server: Record<string, unknown>) => ({ id: String(server.name).split('/').pop()!, title: String(server.title), registryName: String(server.name), trust: 'vendor', auth: { kind: 'none' } });

function fakeRegistry(pages: Record<string, { servers: unknown[]; next?: string }>) {
  const asked: URL[] = [];
  let fail = false;
  const f = (async (u: URL | string) => {
    const url = new URL(String(u));
    asked.push(url);
    if (fail) return new Response('down', { status: 503 });
    const p = pages[url.searchParams.get('cursor') ?? ''] ?? { servers: [] };
    return new Response(JSON.stringify({ servers: p.servers, metadata: p.next ? { nextCursor: p.next, count: p.servers.length } : { count: p.servers.length } }), { headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { f, asked, setFail: (v: boolean) => (fail = v) };
}

test('index: a full fetch over pages, saved compact, read back; then only what changed; a failure keeps it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-index-'));
  const file = path.join(dir, 'connector-index.json');
  let now = Date.parse('2026-12-01T00:00:00Z');
  const reg1 = fakeRegistry({ '': { servers: [item('com.a/one'), item('com.a/two')], next: 'c1' }, c1: { servers: [item('com.a/three'), item('com.a/old', { status: 'deprecated' })] } });
  const idx = new ConnectorIndex({ file, fetch: reg1.f, convert, now: () => now });
  assert.equal(idx.ready(), false);
  assert.equal(idx.indexing(), true);
  assert.equal(idx.due(), true);
  await idx.refresh();
  assert.equal(idx.ready(), true);
  assert.deepEqual(
    idx.entries().map((m) => m.registryName),
    ['com.a/one', 'com.a/two', 'com.a/three'],
  );
  assert.equal(idx.get('com.a/two')?.source, 'registry');
  assert.equal(reg1.asked[0].searchParams.get('version'), 'latest');
  assert.equal(reg1.asked[0].searchParams.get('updated_since'), null);
  assert.equal(reg1.asked[1].searchParams.get('cursor'), 'c1');
  const saved = fs.readFileSync(file, 'utf8');
  assert.ok(!saved.includes('\n'), 'compact');
  assert.equal(JSON.parse(saved).entries.length, 3);
  assert.equal(idx.due(), false, 'not again before 6 hours');

  // A new service reads the file, without the network.
  const again = new ConnectorIndex({ file, network: false });
  await again.load();
  assert.equal(again.ready(), true);
  assert.equal(again.entries().length, 3);

  // 6 hours later: only what changed since the last read (a bit before it), one gone, one new, one changed.
  now += 6 * 60 * 60_000;
  const reg2 = fakeRegistry({ '': { servers: [item('com.a/two', { status: 'deleted' }), item('com.a/four'), item('com.a/one', { title: 'One v2' })] } });
  const idx2 = new ConnectorIndex({ file, fetch: reg2.f, convert, now: () => now });
  await idx2.load();
  assert.equal(idx2.due(), true);
  const v = idx2.version;
  await idx2.refresh();
  assert.ok(idx2.version > v);
  const since = reg2.asked[0].searchParams.get('updated_since');
  assert.ok(since && Date.parse(since) <= Date.parse('2026-12-01T00:00:00Z'), `since ${since}`);
  assert.deepEqual(
    idx2
      .entries()
      .map((m) => m.registryName)
      .sort(),
    ['com.a/four', 'com.a/one', 'com.a/three'],
  );
  assert.equal(idx2.get('com.a/one')?.title, 'One v2');

  // The registry is down: the last index stays, and no new try for half an hour.
  now += 6 * 60 * 60_000;
  reg2.setFail(true);
  await assert.rejects(idx2.refresh(), /503/);
  assert.equal(idx2.entries().length, 3);
  assert.equal(idx2.due(), false);
  now += 31 * 60_000;
  assert.equal(idx2.due(), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('index: never reaches the network in a test without an injected fetch, nor with TASKDESK_CONNECTOR_INDEX=off', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-index-'));
  const idx = new ConnectorIndex({ file: path.join(dir, 'x.json') });
  assert.equal(idx.due(), false);
  assert.equal(idx.indexing(), false);
  await idx.refresh();
  assert.equal(idx.ready(), false);
  process.env.TASKDESK_CONNECTOR_INDEX = 'off';
  try {
    const f = fakeRegistry({});
    const off = new ConnectorIndex({ file: path.join(dir, 'y.json'), fetch: f.f, convert });
    await off.refresh();
    assert.equal(f.asked.length, 0);
  } finally {
    delete process.env.TASKDESK_CONNECTOR_INDEX;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

// --- Icons -------------------------------------------------------------------------------------------------------

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
function deps(o: { addr?: string; status?: number; type?: string; body?: Buffer; location?: string; length?: number }): IconDeps & { gets: string[] } {
  const gets: string[] = [];
  return {
    gets,
    resolve: async () => [{ address: o.addr ?? '8.8.8.8', family: 4 }],
    get: async (url): Promise<IconResponse> => {
      gets.push(url.toString());
      const body = o.body ?? PNG;
      return {
        status: o.status ?? 200,
        headers: { 'content-type': o.type ?? 'image/png', ...(o.location ? { location: o.location } : {}), ...(o.length ? { 'content-length': String(o.length) } : {}) },
        body: (async function* () {
          for (let i = 0; i < body.length; i += 64 * 1024) yield body.subarray(i, i + 64 * 1024);
        })(),
        close: () => {},
      };
    },
  };
}

test('private, loopback, link-local and CGNAT addresses are refused, also inside IPv6', () => {
  for (const ip of ['10.1.2.3', '127.0.0.1', '169.254.169.254', '172.16.5.4', '172.31.255.1', '192.168.1.1', '100.64.0.1', '0.0.0.0', '::1', '::', 'fc00::1', 'fd12::1', 'fe80::1', '::ffff:10.0.0.1', '::ffff:7f00:1', '64:ff9b::a00:1', '2002:a00:1::1', 'not-an-ip'])
    assert.equal(privateAddress(ip), true, ip);
  for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) assert.equal(privateAddress(ip), false, ip);
});

test('fetchIcon: private address, http, a redirect to http, too big, not an image, wrong bytes', async () => {
  const url = 'https://cdn.example.com/icon.png';
  const priv = deps({ addr: '10.0.0.7' });
  await assert.rejects(fetchIcon(url, priv), /private/);
  assert.equal(priv.gets.length, 0, 'never connected');
  await assert.rejects(fetchIcon('http://cdn.example.com/icon.png', deps({})), /https/);
  await assert.rejects(fetchIcon(url, deps({ status: 302, location: 'http://cdn.example.com/x.png' })), /https/);
  await assert.rejects(fetchIcon(url, deps({ body: Buffer.concat([PNG, Buffer.alloc(300 * 1024)]) })), /too big/);
  await assert.rejects(fetchIcon(url, deps({ length: 400 * 1024 })), /too big/);
  await assert.rejects(fetchIcon(url, deps({ type: 'text/html', body: Buffer.from('<html>') })), /not an image/);
  await assert.rejects(fetchIcon(url, deps({ type: 'image/png', body: Buffer.from('<svg></svg>') })), /not a png/);
  const ok = await fetchIcon(url, deps({}));
  assert.equal(ok.type, 'image/png');
});

async function get(pathname: string, d: IconDeps) {
  const server = http.createServer((_req, res) => void serveIcon(res, pathname, d));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const r = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/`);
    return { status: r.status, headers: r.headers, body: Buffer.from(await r.arrayBuffer()) };
  } finally {
    server.close();
  }
}

test('icon route: only addresses the catalog named, served from the cache, SVG with its CSP', async () => {
  resetIcons();
  const svgUrl = 'https://cdn.example.com/logo.svg';
  const hash = iconHash(svgUrl);
  const d = deps({ type: 'image/svg+xml', body: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>') });
  // Not named by the catalog: 404, nothing fetched.
  const unknown = await get(`/connector-icons/${hash}.svg`, d);
  assert.equal(unknown.status, 404);
  assert.equal(d.gets.length, 0);
  assert.equal((await get('/connector-icons/../../etc/passwd', d)).status, 404);
  assert.equal(iconPath(svgUrl), `/connector-icons/${hash}.svg`);
  assert.equal(iconPath('http://cdn.example.com/a.png'), null, 'https only');
  const ok = await get(`/connector-icons/${hash}.svg`, d);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('content-type'), 'image/svg+xml');
  assert.equal(ok.headers.get('content-security-policy'), "default-src 'none'; style-src 'unsafe-inline'");
  assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
  // Cached on disk: the second time without a fetch.
  assert.equal((await get(`/connector-icons/${hash}.svg`, d)).status, 200);
  assert.equal(d.gets.length, 1);

  // A refused one answers 502 and is not tried again right away.
  const pngUrl = 'https://cdn.example.com/big.png';
  iconPath(pngUrl);
  const big = deps({ body: Buffer.concat([PNG, Buffer.alloc(300 * 1024)]) });
  assert.equal((await get(`/connector-icons/${iconHash(pngUrl)}.png`, big)).status, 502);
  assert.equal((await get(`/connector-icons/${iconHash(pngUrl)}.png`, big)).status, 502);
  assert.equal(big.gets.length, 1);
  const privUrl = 'https://intranet.example.com/i.png';
  iconPath(privUrl);
  const priv = deps({ addr: '192.168.0.10' });
  assert.equal((await get(`/connector-icons/${iconHash(privUrl)}.png`, priv)).status, 502);
  assert.equal(priv.gets.length, 0);
});
