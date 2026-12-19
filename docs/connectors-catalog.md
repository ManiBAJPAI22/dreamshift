# One connector catalog

Status: spec for 0.6.1. It replaces the three catalogs Dreamshift had (`kit/recipes.json`, the hand-written list in
`web/connectorCatalog.ts` and the registry lookups in `kit/lib/catalog.mjs`) with one format, one catalog and one
connect flow per sign-in kind, on the web, the desktop app, the iPhone and Android alike.

## Goals

- Every connector, wherever it comes from, is described by the same **manifest**. No screen, prompt or flow special-cases
  a service by its name.
- The person sees the **whole** catalog (every source, with counts), not a hand-picked 54, and always sees **where an
  entry comes from**. Entries from outside sources say so before they connect.
- A small, maintained set of **featured** connectors stays on top.
- Connecting needs no agent chat when Dreamshift knows what to ask (a key, a value, an OAuth app's id). The agent stays
  as one button, "Do it for me".

## The manifest

A connector manifest is one JSON object (schema: `kit/connector.schema.json`, checked by `kit/test/manifests.test.mjs`).

```jsonc
{
  "id": "linear",                       // lower-case letters, digits, dashes; the connector's default name
  "title": "Linear",
  "about": "Issues, projects and cycles", // one line, shown under the title
  "publisher": { "name": "Linear", "domain": "linear.app" },
  "icon": "linear.svg",                 // a file in web/public/connectors/ (built-in) or an https URL (registry, team)
  "category": "code",                   // work | tasks | code | cloud | sales | money | data | design | web | auto | other
  "featured": 6,                        // optional: rank in "Featured" (1 = first); only built-in manifests set it
  "registryName": "app.linear/linear",  // optional: the MCP Registry entry this replaces (search then shows only this)
  "server": {                           // exactly one of url / package
    "transport": "http",                // http | sse | stdio
    "url": "https://mcp.linear.app/mcp",
    "headers": { "Authorization": "Bearer ${LINEAR_API_KEY}" }
    // stdio: "package": { "type": "npm" | "pypi", "name": "@scope/pkg", "version": "1.2.3" }, "args": [], "env": {}
    // "command": "cua-driver" only for built-ins (thisMachine)
  },
  "auth": {
    "kind": "key",                      // none | oauth | oauth-app | cimd | key | account
    "keys": [{ "name": "LINEAR_API_KEY", "label": "Personal API key", "help": "Linear › Settings › Security & access › Personal API keys", "url": "https://linear.app/settings/account/security", "shared": false }]
    // account: "provider": "google" | "microsoft" | "github"   (the sign-in code lives behind one interface, see below)
  },
  "vars": [                             // values the server needs that are not keys (a tenant, a region)
    { "name": "TENANT", "label": "Workspace", "help": "…", "required": true, "default": null }
  ],
  "accounts": true,                     // several accounts of one service (--account)
  "thisMachine": false,                 // drives this computer itself (its Chrome, its apps): never moves to a gateway
  "requires": ["npx"],
  "note": "…"                           // optional one line shown after connecting
}
```

`${NAME}` in `url`, `args`, `env` and `headers` is a key from the person's vault (`auth.keys`) or a `vars` value.
Package versions are exact (`kit/test/pinned.test.mjs` covers manifests too).

### Sign-in kinds

| `auth.kind` | What Connect does | Where the code is |
| --- | --- | --- |
| `none` | Adds it. | — |
| `oauth` | Adds it, then the browser sign-in (the server registers itself, DCR). | gateway |
| `cimd` | Same as `oauth`; the client id is the server's own client metadata document. | gateway, signinreturn |
| `oauth-app` | A form: the redirect address to copy, the app's client id and secret. Then the sign-in. | gateway |
| `key` | A form with one field per key (label, help, link to the key page). | kit secrets |
| `account` | Account address, then the provider's sign-in. `provider` picks one of three sign-in providers. | `kit/lib/providers/` |

The three account providers keep the code they need (Google's client and scopes, Microsoft's device code, the GitHub
App), but behind one interface (`signIn`, `status`, `signOut`), so the catalog, the Connectors page and the connect flow
never name them. A remote server's kind is read from its OAuth metadata once (`probe.mjs`, also the gateway's only
metadata reader, which fixes #2763).

## Sources and trust

| `source` | What | Badge | Before connecting |
| --- | --- | --- | --- |
| `dreamshift` | Built-in manifests in `kit/connectors/*.json`, tested by us | Tested | — |
| `team` | Manifests of this server or the person's team (below) | Team | — |
| `registry` + `trust: vendor` | MCP Registry entry published by the owner of the domain it runs on | From the publisher (domain) | a note: not tested by Dreamshift |
| `registry` + `trust: community` | MCP Registry entry by anyone else | Community | a warning, level "Asks you" preselected where it exists |
| `registry` + `trust: proxy` | A third party relaying other services through its servers | Relay | the same warning |
| `url` | An address the person pasted | Own address | the same warning |

Anthropic's connector directory (`api.anthropic.com/mcp-registry/v0/servers`) answers an empty list (checked 2026-12-19); it is dropped as a source.

Team manifests: `~/.config/taskdesk/connectors.d/*.json` (the person's own), `<data>/connectors.d/*.json` (the server's,
admins only; every person sees them) and a profile's `connectors/` folder. `taskdesk add <file-or-https-url>` takes one
manifest. A team manifest may not use the id of a built-in one, and may not set `featured` or `thisMachine`.

## The catalog API

The service keeps one index of the MCP Registry for the whole server (`<data>/connector-index.json`): a full fetch
once, then `updated_since` every 6 hours; only `isLatest` and `status: active` entries, converted to manifests
(`kit/lib/manifest.mjs`, `fromRegistry`). Built-in and team manifests come from the kit (`taskdesk catalog --json`).

`GET /api/connectors/catalog?q=&source=&kind=&category=&cursor=` (the person's own; an agent reads it too):

```jsonc
{
  "total": 20418,
  "facets": { "source": { "dreamshift": 9, "team": 3, "vendor": 11258, "community": 8517, "proxy": 225 },
              "kind": { "oauth": 15210, "key": 3100, "none": 900, "oauth-app": 40, "cimd": 3, "account": 3 },
              "category": { "code": 1240 } },
  "featured": [ /* entries, only on the first page without q */ ],
  "entries": [ { "id", "title", "about", "publisher", "icon", "category", "source", "trust", "auth": { "kind", "keys", "provider" },
                 "vars", "accounts", "tools", "connected": ["linear", "linear-work"] } ],
  "next": "cursor or null"
}
```

Order: connected, then featured, tested, team, publisher entries with an icon, the rest; community and relays only
when `source` asks for them or `q` is set, and then after the others. 50 per page.

Icons: a built-in manifest's file is served by the web app (`/connectors/<file>`). A registry or team icon is fetched
once by the service and served from `/connector-icons/<sha256 of the URL>.<png|svg>` (no sign-in needed, like the
built-in files; only URLs that are in the index are fetched, https only, at most 256 KB, image types only, SVG served
with `content-security-policy: default-src 'none'`). The phone apps load the same addresses.

## Connecting

`POST /api/connectors/connect` `{ id, account?, email?, vars?: {NAME: value}, keys?: {NAME: value}, clientId?, clientSecret?, level? }`

1. `taskdesk add <id> --plan --json` (with `--account`) says what it will need: `{ name, keys: [names], vars: [names], kind }`.
2. Missing keys or vars: 400 with that plan, so the app shows the form.
3. Keys go into the vault one by one (`secret set --stdin`), the client secret too; vars and the client id go to `add`
   (`--var NAME=value`, `--client-id`).
4. `taskdesk add` then `apply`. The answer: `{ name, next: "done" | "signin" }`; `signin` comes with the sign-in link
   (the same as `POST /api/logins/login`).

Details of the server (`server/routes/connectorcatalog.ts`):

- Catalog entries also carry `name` (the manifest id, the connector's default name), `registryName`, `featured` (its
  rank) and `note` when set. A registry entry's `id` is its registry name (`com.example/server`), which is what
  Connect and `taskdesk add` take; built-in and team entries keep their manifest id. The answer has `indexing: true`
  while the service has no index of the registry yet, and `warning` when the kit could not list its manifests.
- `source` takes `dreamshift`, `team`, `vendor`, `community`, `proxy` or `url`; `source`, `kind` and `category` take a
  comma list. Each facet counts the entries that match `q` and the two other filters.
- Connect also takes `app` and `redirect` (as `POST /api/logins/login`). Missing values: 400
  `{ error, plan: { name, kind, keys, vars, missing }, missing: { keys, vars, clientId? } }` (`clientId: true` for an
  `oauth-app` without one). Only key and var names of the plan are taken. The client secret is stored as
  `<NAME>_CLIENT_SECRET` and handed to `add` as `--client-secret-key`. `next: "signin"` comes with `url` (and
  `loopback`, `callbackScheme` like the login route), or `device: "microsoft" | "github"` (the app starts that sign-in
  as today), or `error` when the sign-in cannot start (the connector is added either way); on a computer for one
  person with `command`, the kit's sign-in command for a terminal of the app.
- Server team manifests: admins put them into `<data>/connectors.d/` on the server (`TASKDESK_TEAM_CONNECTORS_DIR`
  overrides); there is no route that writes them.

Every app shows the same form from the entry's `auth` and `vars`: one field per key (secure input, the help line, a
link to the key page), one per var, the account name for services with `accounts`, the level (Fills at once / Asks you
/ Never for agents) and two buttons: **Connect** and **Do it for me** (the agent brief, `connectPrompt`, built from the
manifest the same way for every service).

## The Connectors page

One layout on every app (design option 2, "list with filters"):

- **Yours**: the connected connectors with their state (as today).
- **Featured**: a row of tiles with icons.
- **Search** over the whole catalog (`/` focuses it), with the total.
- **Filters**: source, sign-in kind, category, each with its count (a column on wide screens, chips on narrow ones and
  on phones).
- **Results** grouped: connected, tested and from the publisher, then "Outside sources: not from the publisher, not
  tested" with the warning colour. Each row: icon, title, source badge, publisher, sign-in kind, tool count, Connect.
- **Paste an address or a manifest**: adds by URL or manifest file.
- **Detail sheet**: publisher, source, where it runs, sign-in kind, tools; the note or warning of its source.
