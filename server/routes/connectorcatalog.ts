// The one connector catalog and its connect flow (docs/connectors-catalog.md):
//   GET  /api/connectors/catalog?q=&source=&kind=&category=&cursor=   the catalog page (connectorcatalog.ts); the
//        person's own (built-in and team manifests from their kit, `connected` from their connectors), an agent may
//        read it. { total, facets: {source, kind, category}, featured, entries, next, indexing, warning? }
//   POST /api/connectors/connect  { id, account?, email?, vars?, keys?, clientId?, clientSecret?, level?, app?, redirect? }
//        → 200 { name, next: "done" } | { name, next: "signin", url?, loopback?, callbackScheme?, device?, command?, error? }
//        → 400 { error, plan: {name, kind, keys, vars, missing}, missing: {keys, vars, clientId?} } when something is missing
//        The person only, never an agent (403). Keys and the client secret go into the vault on the kit's stdin, one by
//        one, never into argv, a log or an answer; vars and the client id go to `taskdesk add` (`--var`, `--client-id`).
//        A connector that signs in starts its sign-in the same way POST /api/logins/login does (startSignin).
// Team manifests of the server: <data>/connectors.d/*.json (TASKDESK_TEAM_CONNECTORS_DIR overrides), written by an
// admin on the server's file system (no route writes there); the kit reads them through that env name.
// Single-user Dreamshift runs this install's kit as the service's own user (the person); there a connector that
// signs in answers the kit command that signs it in (`command`), for a terminal of the app.
import type http from 'node:http';
import path from 'node:path';
import type { Router } from './router.ts';
import { DEMO, DEMO_CONNECTIONS, json, readBody, route } from './router.ts';
import { byAgent, type Ctx } from '../ctx.ts';
import { actingPerson } from '../authz.ts';
import { isMultiplayer, type Person } from '../people.ts';
import { DATA_DIR } from '../store.ts';
import { GATEWAY_KEY, KEY_NAME, KitError, addInput, gatewayStatus, kitJson, kitText, type KitPerson } from '../kit.ts';
import { connectorIndex, type Manifest } from '../connectorindex.ts';
import { catalogPage, catalogRows, type KitEntry, type MyConnector, type Row } from '../connectorcatalog.ts';
import { forgetPersonServers } from '../mcp.ts';
import { refreshLogins } from '../logins.ts';
import { startSignin } from './logins.ts';
import { setKitAsk } from '../vault.ts';
import { hasDevice } from '../pwstore.ts';
import { NO_DEVICE, sealConnector } from '../connseal.ts';
import { kitCommandLine } from '../kitcmd.ts';

/** Where the server's own team manifests are (admins write them; every person's kit reads them). */
export const teamDir = () => process.env.TASKDESK_TEAM_CONNECTORS_DIR?.trim() || path.join(DATA_DIR, 'connectors.d');
const kitEnv = () => ({ TASKDESK_TEAM_CONNECTORS_DIR: teamDir() });
const SLOW = 120_000;
/** Sign-in kinds: after adding, the connector waits for the person's sign-in. */
const SIGNIN = new Set(['oauth', 'oauth-app', 'cimd', 'account']);

type Who = { key: string; kit: KitPerson | null; person: Person | null };
/** Whose catalog: the person (multiplayer; an agent of theirs too), or this install's own user (single-user). */
function whoOf(ctx: Ctx): Who | null {
  if (!isMultiplayer()) return { key: '', kit: null, person: null };
  const p = actingPerson(ctx);
  return p ? { key: p.id, kit: p, person: p } : null;
}

// --- The kit's part, per person, for a minute -----------------------------------------------------------------

type Inputs = { at: number; kit: KitEntry[]; mine: MyConnector[]; warning?: string; rows?: { version: number; rows: Row[] } };
const CACHE_MS = 60_000;
const inputs = new Map<string, Promise<Inputs>>();

const objects = (v: unknown, key: string): Record<string, unknown>[] => {
  const l = v && typeof v === 'object' ? (v as Record<string, unknown>)[key] : undefined;
  return Array.isArray(l) ? l.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object') : [];
};

async function readInputs(w: Who): Promise<Inputs> {
  const [cat, list] = await Promise.allSettled([kitJson(w.kit, ['catalog'], { env: kitEnv(), timeoutMs: SLOW }), kitJson(w.kit, ['list'])]);
  const kit = cat.status === 'fulfilled' ? (objects(cat.value, 'entries').filter((e) => typeof e.id === 'string') as KitEntry[]) : [];
  const mine =
    list.status === 'fulfilled'
      ? objects(list.value, 'connectors')
          .filter((c) => typeof c.name === 'string')
          .map((c) => ({ name: c.name as string, ...(typeof c.registryName === 'string' ? { registryName: c.registryName } : {}) }))
      : [];
  const warning = cat.status === 'rejected' ? `The built-in and team connectors could not be read: ${(cat.reason as Error).message}` : undefined;
  return { at: Date.now(), kit, mine, ...(warning ? { warning } : {}) };
}

function inputsOf(w: Who): Promise<Inputs> {
  const have = inputs.get(w.key);
  if (have) return have;
  const run = readInputs(w);
  inputs.set(w.key, run);
  // Kept for a minute (a failed read only until it is done, so the next request tries again).
  void run.then(
    (r) => setTimeout(() => inputs.get(w.key) === run && inputs.delete(w.key), r.warning ? 0 : CACHE_MS).unref(),
    () => inputs.delete(w.key),
  );
  return run;
}
/** The person's connectors changed: the catalog reads their kit again. */
export const forgetCatalog = (key: string) => void inputs.delete(key);

// --- Demo (TASKDESK_DEMO=1): made-up entries ---------------------------------------------------------------------

const demoKit: KitEntry[] = [
  { id: 'linear', title: 'Linear', about: 'Issues, projects and cycles', publisher: { name: 'Linear', domain: 'linear.app' }, icon: 'linear.svg', category: 'tasks', featured: 1, auth: { kind: 'oauth' }, source: 'dreamshift', trust: 'tested' },
  { id: 'notion', title: 'Notion', about: 'Pages and databases', publisher: { name: 'Notion', domain: 'notion.so' }, icon: 'notion.svg', category: 'work', featured: 2, auth: { kind: 'oauth' }, source: 'dreamshift', trust: 'tested' },
  { id: 'github', title: 'GitHub', about: 'Repositories, issues and pull requests', publisher: { name: 'GitHub', domain: 'github.com' }, icon: 'github.svg', category: 'code', featured: 3, auth: { kind: 'account', provider: 'github' }, source: 'dreamshift', trust: 'tested' },
  { id: 'sentry', title: 'Sentry', about: 'Errors and performance', publisher: { name: 'Sentry', domain: 'sentry.io' }, icon: 'sentry.svg', category: 'code', auth: { kind: 'oauth' }, source: 'dreamshift', trust: 'tested' },
  { id: 'slack', title: 'Slack', about: 'Channels and messages', publisher: { name: 'Slack', domain: 'slack.com' }, icon: 'slack.svg', category: 'work', featured: 4, auth: { kind: 'oauth' }, source: 'dreamshift', trust: 'tested' },
  { id: 'crm', title: 'Example CRM', about: 'The team’s customer records', publisher: { name: 'Example Inc.', domain: 'example.com' }, category: 'sales', auth: { kind: 'key', keys: [{ name: 'CRM_API_KEY', label: 'API key' }] }, source: 'team' },
].map((e) => ({ ...e, connected: DEMO_CONNECTIONS.includes(e.id) ? [e.id] : [] }));
const demoRegistry: Manifest[] = [
  { id: 'weather', title: 'Weather', about: 'Forecasts for any place', publisher: { name: 'Example Weather', domain: 'weather.example.com' }, category: 'data', auth: { kind: 'none' }, registryName: 'com.example.weather/weather', trust: 'vendor' },
  { id: 'maps', title: 'Maps', about: 'Places and routes', publisher: { name: 'Example Maps', domain: 'maps.example.com' }, category: 'data', auth: { kind: 'key', keys: [{ name: 'MAPS_KEY', label: 'API key' }] }, registryName: 'com.example.maps/maps', trust: 'vendor' },
  { id: 'notes', title: 'Notes relay', about: 'Notes from many apps', publisher: { name: 'someone' }, category: 'work', auth: { kind: 'oauth' }, registryName: 'io.github.someone/notes', trust: 'community' },
];
let demoRows: Row[] | null = null;

// --- Connect -----------------------------------------------------------------------------------------------------

const PRINTABLE_BAD = /[\p{Cc}\p{Cs}\u2028\u2029]/u;
const ACCOUNT = /^[a-z0-9][a-z0-9-]{0,39}$/;
const EMAIL = /^[^\s@]{1,100}@[^\s@]{1,100}\.[^\s@]{1,50}$/;
const VAR_NAME = /^[A-Z][A-Z0-9_]{0,99}$/;
const LEVELS = new Set(['free', 'approval', 'never']);

class Bad extends Error {}

/** A JSON object of NAME → text, or nothing. */
function nameMap(v: unknown, what: string): Record<string, string> {
  if (v === undefined || v === null) return {};
  if (typeof v !== 'object' || Array.isArray(v)) throw new Bad(`${what} must be an object of names and values.`);
  const out: Record<string, string> = {};
  const entries = Object.entries(v as Record<string, unknown>);
  if (entries.length > 20) throw new Bad(`Too many ${what}.`);
  for (const [k, val] of entries) {
    if (typeof val !== 'string') throw new Bad(`${k}: the value must be text.`);
    out[k] = val;
  }
  return out;
}

/** A key's value, checked like setKey (kit.ts): not empty, at most 64 KB, no NUL. Never in an error message. */
function checkKeyValue(name: string, value: string) {
  if (!KEY_NAME.test(name)) throw new Bad('A key name has upper-case letters, digits and underscores only.');
  if (name === GATEWAY_KEY) throw new Bad(`${GATEWAY_KEY} is your gateway key; Connect never changes it.`);
  if (!value.trim()) throw new Bad(`${name} is empty.`);
  if (value.length > 64 * 1024 || value.includes('\0')) throw new Bad(`${name} is not a key.`);
}

type Plan = { name: string; kind: string; keys: string[]; vars: string[]; missing: { keys: string[]; vars: string[] } };
const names = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
function planOf(j: unknown): Plan {
  const o = (j && typeof j === 'object' ? j : {}) as Record<string, unknown>;
  const m = (o.missing && typeof o.missing === 'object' ? o.missing : {}) as Record<string, unknown>;
  const name = typeof o.name === 'string' ? o.name : '';
  if (!/^[a-z0-9][a-z0-9._-]{0,79}$/i.test(name)) throw new KitError('taskdesk did not say which connector it would add.', null);
  return { name, kind: typeof o.kind === 'string' ? o.kind : 'none', keys: names(o.keys), vars: names(o.vars), missing: { keys: names(m.keys), vars: names(m.vars) } };
}

/** The vault name of an OAuth app's client secret for a connector (`--client-secret-key`). */
export function clientSecretKey(connector: string): string {
  const base = connector.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  return `${/^[A-Z]/.test(base) ? '' : 'MCP_'}${base}_CLIENT_SECRET`.slice(0, 100);
}

/** What `taskdesk add` gets for a catalog id: a registry entry's name, an https address, or the manifest id. */
function addTarget(id: string): string | null {
  if (connectorIndex().get(id)) return id;
  return addInput(id);
}

async function connect(ctx: Ctx, req: http.IncomingMessage, w: Who, body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  const id = typeof body.id === 'string' ? body.id.trim() : '';
  if (!id || id.length > 500) throw new Bad('Which connector? `id` is missing.');
  const account = body.account === undefined || body.account === null || body.account === '' ? undefined : String(body.account);
  if (account !== undefined && !ACCOUNT.test(account)) throw new Bad('An account name has lower-case letters, digits and dashes (up to 40).');
  const email = body.email === undefined || body.email === null || body.email === '' ? undefined : String(body.email);
  if (email !== undefined && !EMAIL.test(email)) throw new Bad('That is not an email address.');
  const vars = nameMap(body.vars, 'values');
  for (const [k, v] of Object.entries(vars)) {
    if (!VAR_NAME.test(k)) throw new Bad(`${k.slice(0, 100)} is not a value name.`);
    if (v.length > 500 || PRINTABLE_BAD.test(v)) throw new Bad(`${k}: at most 500 printable characters.`);
  }
  const keys = nameMap(body.keys, 'keys');
  for (const [k, v] of Object.entries(keys)) checkKeyValue(k, v);
  const clientId = typeof body.clientId === 'string' && body.clientId.trim() ? body.clientId.trim() : undefined;
  if (clientId !== undefined && (clientId.length > 500 || PRINTABLE_BAD.test(clientId) || /\s/.test(clientId))) throw new Bad('That is not a client id.');
  const clientSecret = typeof body.clientSecret === 'string' && body.clientSecret ? body.clientSecret : undefined;
  if (clientSecret !== undefined && (!clientSecret.trim() || clientSecret.length > 64 * 1024 || clientSecret.includes('\0'))) throw new Bad('That is not a client secret.');
  const level = body.level === undefined || body.level === null || body.level === '' ? undefined : String(body.level);
  if (level !== undefined && !LEVELS.has(level)) throw new Bad('A level is free, approval or never.');
  // "Asks you" seals the sign-in to the person's devices (connseal.ts): only on a shared server, and not without one.
  if (level === 'approval' && !w.person) throw new Bad('“Asks you” needs Dreamshift on a shared server.');
  if (level === 'approval' && w.person && !hasDevice(w.person.id)) return { status: 400, body: { error: NO_DEVICE, devices: true } };

  if (DEMO) return { status: 200, body: { name: id.replace(/^.*\//, ''), next: 'done' } };

  const target = addTarget(id);
  if (!target) throw new Bad('Pick a connector of the catalog, or give an https address of an MCP server.');
  const who = [...(account ? ['--account', account] : []), ...(email ? ['--email', email] : [])];
  const plan = planOf(await kitJson(w.kit, ['add', target, ...who, '--plan'], { env: kitEnv(), timeoutMs: SLOW }));
  // Only the keys and values this connector has: Connect never stores a key under another name.
  for (const k of Object.keys(keys)) if (!plan.keys.includes(k)) throw new Bad(`${k} is not a key of ${plan.name}.`);
  for (const k of Object.keys(vars)) if (!plan.vars.includes(k)) throw new Bad(`${k} is not a value of ${plan.name}.`);
  const missing = {
    keys: plan.missing.keys.filter((k) => !keys[k]),
    vars: plan.missing.vars.filter((v) => !vars[v]),
    ...(plan.kind === 'oauth-app' && !clientId ? { clientId: true } : {}),
  };
  if (missing.keys.length || missing.vars.length || missing.clientId) {
    const what = [...missing.keys, ...missing.vars, ...(missing.clientId ? ['the client id'] : [])].join(', ');
    return { status: 400, body: { error: `${plan.name} needs ${what}.`, plan, missing } };
  }

  // The keys into the vault, one by one, on stdin (never argv: command lines are readable by every user).
  for (const [k, v] of Object.entries(keys)) await kitText(w.kit, ['secret', 'set', k, '--stdin'], { stdin: v });
  const secretName = clientSecret ? clientSecretKey(plan.name) : undefined;
  if (clientSecret && secretName) await kitText(w.kit, ['secret', 'set', secretName, '--stdin'], { stdin: clientSecret });
  const added = (await kitJson(
    w.kit,
    [
      'add',
      target,
      ...who,
      ...Object.entries(vars).flatMap(([k, v]) => ['--var', `${k}=${v}`]),
      ...(clientId ? ['--client-id', clientId] : []),
      ...(secretName ? ['--client-secret-key', secretName] : []),
    ],
    { env: kitEnv(), timeoutMs: SLOW },
  )) as Record<string, unknown>;
  const name = typeof added?.name === 'string' && /^[a-z0-9][a-z0-9._-]{0,79}$/i.test(added.name) ? added.name : plan.name;
  const kind = typeof added?.kind === 'string' ? added.kind : plan.kind;
  if (level && level !== 'free') {
    await kitText(w.kit, ['level', name, level]);
    if (w.person) {
      setKitAsk(w.person.id, name, level === 'approval');
      if (level === 'approval') await sealConnector(w.person, name).catch((e) => console.log(`[connseal] ${w.person!.id}: ${name} not sealed: ${(e as Error).message}`));
    }
  }
  await kitText(w.kit, ['apply']).catch(() => '');
  forgetCatalog(w.key);
  if (w.person) forgetPersonServers(w.person.id);
  if (!SIGNIN.has(kind)) return { status: 200, body: { name, next: 'done' } };

  // A connector that signs in: the sign-in now, unless it is signed in already (connected again).
  if (!w.person) return { status: 200, body: { name, next: 'signin', command: kitCommandLine(`login ${name}`) } };
  const p = w.person;
  const status = await gatewayStatus(p).catch(() => null);
  if (status?.connectors.find((c) => c.name === name)?.signedIn) return { status: 200, body: { name, next: 'done' } };
  const row = (await refreshLogins(p, { notify: false }).catch(() => null))?.connectors.find((c) => c.name === name);
  // A Microsoft account signs in with a code (POST /api/logins/device), GitHub with its own device sign-in.
  if (row?.codeLogin) return { status: 200, body: { name, next: 'signin', device: 'microsoft' } };
  const provider = (await inputsOf(w).catch(() => null))?.kit.find((e) => e.id === id)?.auth?.provider;
  if (provider === 'github') return { status: 200, body: { name, next: 'signin', device: 'github' } };
  const s = await startSignin(ctx, req, p, { name, ...(body.app === true ? { app: true } : {}), ...(typeof body.redirect === 'string' ? { redirect: body.redirect } : {}) });
  // Added either way: a sign-in that cannot start says why, and the row's "Sign in" starts it later.
  if (s.status !== 200) return { status: 200, body: { name, next: 'signin', error: String(s.body.error ?? 'The sign-in could not start.') } };
  return { status: 200, body: { name, next: 'signin', ...s.body } };
}

// --- Routes ------------------------------------------------------------------------------------------------------

export function register(router: Router) {
  router.add(async (ctx, req, res, url) => {
    const { parts, method } = route(req, url);
    if (parts[0] !== 'api' || parts[1] !== 'connectors' || parts.length !== 3 || (parts[2] !== 'catalog' && parts[2] !== 'connect')) return false;
    const w = whoOf(ctx);
    if (!w) return json(res, 403, { error: 'Forbidden' });
    if (parts[2] === 'catalog') {
      if (method !== 'GET') return false;
      const sp = url.searchParams;
      const query = { q: sp.get('q') ?? '', source: sp.get('source') ?? '', kind: sp.get('kind') ?? '', category: sp.get('category') ?? '', cursor: sp.get('cursor') ?? '' };
      if (DEMO) {
        demoRows ??= catalogRows(demoKit, demoRegistry, []);
        return json(res, 200, catalogPage(demoRows, query, false));
      }
      const index = connectorIndex();
      // Never waits for the registry: the first fetch runs in the background (`indexing` until it is there).
      index.ensure();
      await index.load();
      const inp = await inputsOf(w);
      if (!inp.rows || inp.rows.version !== index.version) inp.rows = { version: index.version, rows: catalogRows(inp.kit, index.entries(), inp.mine) };
      res.setHeader('cache-control', 'no-store');
      return json(res, 200, { ...catalogPage(inp.rows.rows, query, index.indexing()), ...(inp.warning ? { warning: inp.warning } : {}) });
    }
    if (method !== 'POST') return false;
    // Adding a connector and storing its keys is the person's own click: an agent uses `taskdesk add` in its shell.
    if (byAgent(ctx)) return json(res, 403, { error: 'Only the person connects a service here, in Settings › Connectors.' });
    try {
      const r = await connect(ctx, req, w, await readBody(req, 1024 * 1024));
      return json(res, r.status, r.body);
    } catch (e) {
      if (e instanceof Bad) return json(res, 400, { error: e.message });
      return json(res, e instanceof KitError && e.code === null ? 400 : 502, { error: e instanceof Error ? e.message : String(e) });
    }
  });
}
