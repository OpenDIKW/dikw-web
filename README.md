<div align="center">

<img src="public/opendikw-avatar.png" alt="OpenDIKW" width="88" height="88" />

# dikw-web

**A React + Vite knowledge workbench over [`dikw-core`](https://github.com/OpenDIKW/dikw-core)** — chat agent, knowledge graph, bilingual Markdown reader, and document import & ingest in one same-origin bundle.

Import normalizes long filenames, checks indexed source/attachment conflicts and
shows per-package outcomes. It finishes after ingest; whole-base synthesis and
lint are explicit Tasks actions. Empty commits start no follow-up tasks. See the
[import contract](docs/core-contract.md#import) for preflight and concurrency limits.

[![CI](https://github.com/OpenDIKW/dikw-web/actions/workflows/ci.yml/badge.svg)](https://github.com/OpenDIKW/dikw-web/actions/workflows/ci.yml)
[![CodeQL](https://github.com/OpenDIKW/dikw-web/actions/workflows/codeql.yml/badge.svg)](https://github.com/OpenDIKW/dikw-web/actions/workflows/codeql.yml)

![React 19](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)
![Vite](https://img.shields.io/badge/Vite-8-646CFF?logo=vite&logoColor=white)
![Node ≥24](https://img.shields.io/badge/Node-%E2%89%A524-339933?logo=node.js&logoColor=white)
![Google ADK](https://img.shields.io/badge/Agent-Google%20ADK-4285F4?logo=google&logoColor=white)
![OpenTelemetry](https://img.shields.io/badge/OpenTelemetry-instrumented-425CC7?logo=opentelemetry&logoColor=white)

**[Quick start](#quick-start) · [Commands](#commands) · [Architecture](#architecture-in-one-diagram) · [Routes](#routes) · [Branding](#branding-white-label) · [Deployment](#deployment) · [Docs](#where-canonical-docs-live)**

</div>

---

The browser app consumes `dikw-core`'s `/v1` HTTP API; a small Node
sidecar runs alongside the dev server and exposes same-origin `/agent/*`
routes for chat plus `/web/*` routes for browser-side helpers (mineru-backed
PDF / Office conversion for Import, and on-demand LLM markdown translation
for the Base reader).

This repository ships the management workbench and three MIT shared packages.
The paper research and notes application lives in private `dikw-mbweb`, with
its own BFF, authentication and browser storage and exact npm shared-package dependencies.
Both applications use the shared Core base; see the
[application boundary ADR](docs/adr/0007-independent-applications-shared-packages.md).
The shared runtime also supports an opt-in, authenticated request-scoped model
resolver; credentials and current identity stay in the application backend. See
[shared packages](docs/shared-packages.md) for cohort and integration requirements.

Legacy `#MB-Web` links open a migration notice. **导出旧笔记与论文别名** downloads
only old notes and aliases as a local backup, keeping the original browser data.
The private app no longer offers Settings/import/export, so this is a backup,
not an automatic migration. A configured `mbWebUrl` opens the new application
without forwarding old URL state. See [MB local data backup](docs/mb-data-migration.md).

## Quick start

```sh
# install
npm install

# dev server (fixed at http://127.0.0.1:4321)
npm run dev

# point Settings → Server URL at your local dikw-core (default http://127.0.0.1:8765)
```

> **Shell convention:** the examples in this README use plain `npm`, which works on
> **macOS / Linux**. On **Windows PowerShell**, call `npm.cmd` instead (e.g.
> `npm.cmd run dev`) — `AGENTS.md` standardizes on the `.cmd` form for that shell.

When the visible Server URL is the default, browser `/v1` calls go through
the Vite proxy to avoid CORS; any other URL is requested directly.

## Commands

macOS / Linux use `npm`; Windows PowerShell uses `npm.cmd` (see the shell
convention above). Commands themselves are identical across platforms.

The repository uses npm workspaces. Dev, typecheck, test and build commands
explicitly compile the shared packages first because install scripts are disabled.
Direct `npx vitest` commands require `npm run build:packages` after changing a package.

| Command | What it does |
|---|---|
| `npm run dev` | Vite dev server on `127.0.0.1:4321` (`--strictPort`) |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run build:packages` | Compile shared ESM packages and their TypeScript declarations |
| `npm run pack:shared` | Build and pack public packages into `.tmp/shared-packages/` with an integrity manifest |
| `npm run verify:packages` | Install the tarballs in a fresh consumer and check runtime behavior and NodeNext declarations |
| `npm run version:shared -- <version>` | Update the three package versions and exact internal/application dependencies; update the lockfile afterwards |
| `npm run publish:shared -- --tag next` | Publish the verified candidate tarballs from a clean matching source commit |
| `npm run verify:registry` | Download the published cohort, verify integrity and run independent consumers |
| `npm run lint` | ESLint flat config, `--max-warnings 0` (hook deps, unused symbols, no browser `console`) |
| `npm run format` / `format:check` | Prettier across code (`.ts/.tsx/.js/.mjs/.css/.json`; markdown excluded) |
| `npm run test` | Vitest once (unit + component + server) |
| `npm run test:watch` | Vitest watch mode |
| `npm run test:coverage` | Vitest with coverage thresholds (60 / 45 / 55 / 60) |
| `npm run test:e2e` | Playwright (Chromium); auto-starts dev server if needed |
| `npm run build` | `tsc --noEmit` + `vite build` (browser to `dist/`) + `build:server` (esbuild to `dist-server/standalone.mjs`) |
| `npm run verify` | Full gate: lint + format:check + typecheck + coverage + build + e2e + independent package consumers |
| `npm run check:bundle` | gzip bundle budget (entry JS / total JS / CSS) against `dist/`; runs in CI after `verify` |
| `npm run smoke:core` | Live `/v1` contract smoke against a reachable `dikw-core` (not a CI gate; run after a core bump or before a demo) |
| `npm run live:verify` | Live integration: boot a **real `dikw-core`** (GHCR image + Postgres, dynamic ports), seed the write pipeline, then run read smoke + a `live` Playwright project + an agent↔core check against it. Needs Docker + `.env.core` (copy `.env.core.example`). Not part of `verify`. See [`docs/integration-verification.md`](docs/integration-verification.md) |

Single-file iteration:

```sh
npx vitest run packages/web-ui/src/reader/MarkdownView.test.tsx
npx playwright test tests/e2e/wiki.spec.ts
```

If `npm run dev` fails in the Codex sandbox with `Cannot read
directory "../../.."`, fall back to (use `/` paths on macOS / Linux, `\` on Windows):

```sh
# macOS / Linux
node node_modules/vite/bin/vite.js --host 127.0.0.1 --port 4321 --strictPort --configLoader runner

# Windows PowerShell
node node_modules\vite\bin\vite.js --host 127.0.0.1 --port 4321 --strictPort --configLoader runner
```

## Architecture in one diagram

```mermaid
flowchart LR
    subgraph browser["Browser · React 19 · hand-rolled CSS tokens"]
        wb["Workbench<br/>#chat · #base · #graph · …"]
        legacy["Legacy MB notice<br/>local backup only"]
    end

    subgraph sidecar["Node sidecar · Vite middleware (dev) / standalone.mjs (prod)"]
        agent["/agent/*<br/>Google ADK + MiniMaxLlm"]
        web["/web/*<br/>mineru convert · LLM translate"]
    end

    core[("dikw-core · /v1")]
    llm["MiniMax-M3<br/>Anthropic-compatible"]
    webtools["web_search · Tavily<br/>web_fetch · Jina"]
    convsvc["mineru.net<br/>MiniMax translate"]

    browser -->|"/v1/* · Vite proxy (default URL) or direct fetch (custom URL)"| core
    browser -->|"/agent/* · same-origin"| agent
    browser -->|"/web/* · same-origin"| web

    agent --> llm
    agent -->|"retrieval / page / wisdom tools"| core
    agent -.->|"optional"| webtools
    web --> convsvc
```

The `/web/*` family is **job + poll**: `convert` / `translate` `submit`
returns a job id immediately, then the browser polls `…/jobs/<id>` and
fetches `…/jobs/<id>/result` (with `…/cancel` to abort); `…/health`
endpoints drive Import's format degradation and gate the Base reader's
AI 翻译 entry. See `.harness/rules/web-jobs.md` for the full wire shapes.

Two source trees share a single sidecar process (mounted into the Vite
dev server as middleware, and into `dist-server/standalone.mjs` for prod):

1. **Browser app** in `src/` — React 19 + TypeScript, no UI framework.
   Hand-rolled CSS token system in `src/styles.css`.
2. **Sidecar** in `packages/web-server/src/` —
   `/agent/*` mounted by `agentSidecarPlugin()` (Google ADK chat), `/web/*`
   mounted by `webApiPlugin()` (browser helpers: mineru conversion + on-demand
   LLM translation). Both plugins are defined under `packages/web-server/src/*/vitePlugin.ts`
   and composed by the public `/vite` `createApplicationPlugins()` entry in
   `vite.config.ts`. The production `server/agent/standalone.ts` entry calls
   `/runtime` `createWebRuntime({ appId: "dikw-web", profile: "workbench" })`;
   the application owns listening and shutdown, while the factory owns databases
   and jobs. Sessions persist to local SQLite in
   `.agent-sessions/agent.sqlite` (gitignored).

The same MIT runtime also supports the independent MB application through the
`mbweb` profile, with separate BFF configuration, cookies, databases and jobs.
MB retains paper/Q&A/notes workflows and rejects maintenance, proposals, traces
and unknown APIs. Production MB requires OIDC and `DIKW_WEB_CORE_ID`, a stable
public logical identifier for the shared Core knowledge base. See the
[package contract](packages/web-server/README.md) and
[application boundary ADR](docs/adr/0007-independent-applications-shared-packages.md).

## Routes

Hash-based. Settings owns connection state.

- `#chat` — canonical chat. Legacy `#query` redirects here.
- `#trace` — hidden (URL-only, not in the sidebar): per-session
  conversation + an OpenTelemetry span waterfall from
  `/agent/sessions/{id}/traces`. Spans are in-memory and ephemeral.
- `#base` — Base reader (sidebar label "Base", page heading "Base" in en / "知识库" in zh-CN). Shows the `source` + `knowledge` layers; wisdom lives on `#wisdom`. Tree from `/v1/base/pages?active=true`;
  body from `/v1/base/pages/{path}`. Tabs: Read / Info / Outline / Source. English pages gain a fused **AI translate** toggle on the Read tab (when `/web/translate` is configured) that renders a paragraph-aligned Chinese dual column. The legacy `#wiki` hash no longer resolves (falls back to `#overview`).
- `#graph` — read-only knowledge map; consumes
  `/v1/base/graph?active=true`. Pixi.js + d3-force.
- `#overview`, `#wisdom`, `#tasks`, `#retrieve`, `#settings` — see
  `docs/core-contract.md` for endpoint mapping.

## Markdown reader

`packages/web-ui/src/reader/MarkdownView.tsx` renders source- and knowledge-layer
markdown bodies (the shared renderer also backs the bilingual dual column).
Supports:

- Pipe tables, sanitized raw HTML tables (narrow allow-list).
- Attribute-free inline `<sup>`/`<sub>` for scientific citations, exponents and
  chemical formulas; sanitized table formatting preserves their text and
  `i`/`em`/`b`/`strong`. Heading outlines and ids omit accepted tags.
- Safe `<details>/<summary>` blocks.
- KaTeX inline `$...$` and block `$$...$$`.
- Mermaid fenced code (lazy-imported; `securityLevel: "strict"`).
- Standard CommonMark `![alt](path)` and Obsidian-style `![[assets/images/<sha>.jpg]]` image embeds — resolved
  through `PageReadResult.assets[]` and streamed from
  `/v1/assets/{asset_id}`. When a session token is set, images are
  hydrated via authenticated `fetch` + `URL.createObjectURL` so the
  `Authorization` header is honored.
- Chart blocks `<details><summary>bar|line|scatter|heatmap</summary>`
  wrapping a markdown pipe table — rendered with Apache ECharts
  (lazy-imported per-module). Honors dark mode. Falls back to a
  `<details>` table when the chart code fails to load, the spec is
  malformed, or `init` throws — so users never lose the source data.

Arbitrary raw HTML, scripts, event attributes, and inline styles must
not become live DOM.

## Chat sidecar

The agent runs on **Google ADK** (`@google/adk`); the LLM is MiniMax-M3
via its Anthropic-compatible endpoint through a custom `MiniMaxLlm`
adapter (`@anthropic-ai/sdk` transport). The browser only ever calls
same-origin `/agent/*` and the `AgentStreamEvent` NDJSON wire shape is
stable across the runtime. The sidecar:

- Receives the current Settings `Server URL` and optional bearer token
  on each request; rejects requests without a `coreUrl` rather than
  falling back to `.env.local`. (In auth mode it uses the server-configured
  `DIKW_CORE_URL` / `DIKW_SERVER_TOKEN` instead and scopes sessions per user.)
- Calls `dikw-core` retrieval / page / wisdom / health endpoints as
  tools.
- Optionally calls `web_search` (Tavily) and `web_fetch` (Jina) when
  `DIKW_AGENT_TAVILY_API_KEY` / `DIKW_AGENT_JINA_API_KEY` are present
  in `.env.local`. A Brave client is retained in
  `WebToolClient.search` for future provider rotation but is not
  registered as an agent tool.
- Persists sessions to local SQLite (`.agent-sessions/agent.sqlite`) via
  ADK's `DatabaseSessionService`. The stored events must not contain LLM
  keys or browser session-storage values.

Local credentials (LLM keys, optional web tool keys, `DIKW_WEB_MINERU_API_KEY`
for Import PDF / Office conversion) live in `.env.local` (gitignored via
`*.local`). The Base-reader translation feature reuses the chat agent's LLM
credentials (`DIKW_AGENT_API_KEY` / `_BASE_URL` / `_MODEL`); no separate key.
Use `.env.example` as the template.

## Settings & state

- `dikw-web.serverUrl` (localStorage) — selected core base URL. Owned by the
  Settings page, committed on an explicit Save (Clear resets to the default).
- `dikw-web.token` (localStorage) — bearer token, never displayed in chrome.
  Persisted to `localStorage` so the connection is shared across tabs and
  survives a restart (the token is therefore at rest by default). In the opt-in auth
  mode both keys are ignored — `/v1` goes same-origin with no browser token — and
  Settings shows the signed-in account, role and Sign out instead.
- `dikw-web.locale` (localStorage) — `en` or `zh-CN`, defaults to `en`.
- `dikw-web.theme` (localStorage) — `system` / `light` / `dark`,
  defaults to `system`. Applied as `html[data-theme="..."]`. The legacy notice
  follows this workbench preference. Independent MB owns its own theme key;
  appearance is no longer shared across origins.

## Branding (white-label)

The sidebar logo text and browser tab title default to `OpenDIKW`
(`src/config/branding.ts`). To rebrand without rebuilding, drop a
`config.json` into the served static root (`public/` in dev, `dist/` or a
mounted volume in prod) — copy the shape from
[`public/config.example.json`](public/config.example.json):

```json
{ "brand": { "name": { "en": "Acme-DIKW", "zh-CN": "示例知识库" } } }
```

(`Acme-DIKW` / `示例知识库` are placeholders — substitute your own brand.)
The app fetches `/config.json` once at startup; a missing or malformed file
falls back to the `OpenDIKW` defaults. `name` is per-locale (a bare string
applies to all locales) and the tab title follows it. `config.json` is
gitignored so per-deployment branding never lands in the repo. The logo
image and favicon are fixed — only text is configurable. The breadcrumb
root is a fixed `Workbench` / `工作台` label, independent of the brand.

## Testing

TDD for behavior changes: failing test first, smallest change to green,
then refactor. Vitest (jsdom) covers components, utilities, the client
boundary, and the sidecar; Playwright (Chromium) covers routes, i18n
chrome, dark-mode contrast, markdown rendering (including image and
chart fixtures via `tests/e2e/mockApi.ts`), chat layout, and graph
interactions. Coverage thresholds live in `vite.config.ts`; don't
lower them to make a feature pass.

## Deployment

For production, build and run as a single self-contained Node service that
serves the SPA plus the same-origin `/agent/*` sidecar. LLM credentials are
injected via env. With auth off, users still pick the external dikw-core URL in
Settings; the auth mode below keeps it on the server.

For a shared deployment, the opt-in **OIDC auth mode** (`DIKW_WEB_AUTH_MODE=oidc`)
turns that server into a Backend-for-Frontend:
- users sign in through your OpenID Connect provider;
- with provider-issued refresh tokens, activity renews sessions and roles every
  15 minutes, with an 8h idle timeout and a 7-day absolute cap (configurable);
- the dikw-core token stays server-side, and `/v1` is proxied same-origin;
- agent sessions are per user;
- conversion and translation job progress, results and cancellation are per user
  (foreign ids return 404); their 16-live-job cap is shared across the process;
- viewer / editor roles are enforced server-side.

Casdoor deployments can additionally opt into live account and role checks on every
protected request with `DIKW_WEB_CASDOOR_LIVE_AUTH=true`, after verifying account
field visibility. This requires one fresh sign-in for legacy login records; Agent
histories remain available. See the deployment guide for the required IAM contract.

`/healthz` stays open for health checks. The public workbench's standalone host
also serves its built HTML, UI assets and non-secret branding configuration
before authentication, so old `#MB-Web` links can download a local backup without
the IdP. Normal workbench startup still authenticates; Core, Agent and Web APIs
remain behind the shared gate. The private application's hosting policy is unchanged.
See the auth-mode section of
[`docs/deployment.md`](docs/deployment.md) and
[ADR 0006](docs/adr/0006-oidc-auth-bff.md).

```sh
npm run build   # produces dist/ and dist-server/
npm start       # node dist-server/standalone.mjs
```

A Docker image is the recommended deployment form. See
[`docs/deployment.md`](docs/deployment.md) for required env vars, the
`docker run` / `docker compose` recipes, and notes on connecting to an
external dikw-core (host networking + CORS).

Telemetry export is opt-in via standard `OTEL_*` env (traces + metrics + logs,
plus optional browser RUM). A self-contained demo stack —
`docker compose -f docker-compose.observability.yml up` (OTel Collector →
Jaeger + Prometheus + Loki + Grafana) — and the full env reference are in
[`docs/observability.md`](docs/observability.md).

## Filing issues

File a **Bug** for unexpected behavior, a **Feature** for a new capability or improvement, or a **Task** for maintenance or verification. Select one label from each row.

| Field | Choices |
| --- | --- |
| Priority | `p0` urgent and critical · `p1` important in the near term · `p2` can wait |
| Difficulty | `easy` an agent can proceed directly · `medium` an agent should write a plan first · `hard` a person needs to make a decision |

For CLI or API submissions, each missing field defaults independently to `Feature`, `p1`, or `hard`. To revise a choice, set the native type or add the new label. The workflow keeps the latest maintainer choice and removes extra labels from that issue.

The workflow checks open issues and issues created since activation. To enable it in a new repository, create the six labels above and set the Actions repository variable `ISSUE_TRIAGE_ROLLOUT` once to the UTC activation time in ISO 8601 format. Run **Issue triage** manually for the first sweep. It also runs on issue events and daily at 03:17 UTC. The workflow, form fields, reconciler and tests are adapted from [managed-agent-platform](https://github.com/OpenSDLC-Dev/managed-agent-platform/tree/4ef2259fa3a93c30b03125e315e2ff9c4b55ddf2/.github) under the [Apache License 2.0](.github/scripts/LICENSE).

## Where canonical docs live

- [`docs/shared-packages.md`](docs/shared-packages.md) — public exports, verified artifacts, candidate/stable releases and npm trusted publishing.

- `AGENTS.md` — contributor instructions and the new-session compatibility check.
- `.harness/` — canonical delivery skills, path-scoped rules, agent roles, verification checks, and hooks for Claude Code, Codex and Antigravity.
- `docs/deployment.md` — production deploy (Docker, env vars, networking,
  the opt-in OIDC auth mode + reverse-proxy recipe).
- `docs/core-contract.md` — the `dikw-core` HTTP subset this app
  consumes (Settings, Overview, Base Pages, Assets, Graph, Chat, Tasks).
- `docs/ui-system.md` — visual tokens, markdown reader contract,
  graph canvas rules, components.
- `docs/graph-view.md` — Graph View architecture and rendering.
- `docs/agent.md` — ADK agent sidecar (MiniMaxLlm, ADK runner/session
  store, sqlite sessions, OpenTelemetry `#trace`), tool registry.
- `docs/observability.md` — OpenTelemetry export (traces + metrics + logs +
  browser RUM): `OTEL_*` env reference, the `dikw.*` metric catalog, and a
  local demo stack (`docker-compose.observability.yml`).
- `docs/tdd.md` — TDD workflow for this project.
- `docs/integration-verification.md` — `npm run live:verify`: end-to-end
  verification against a real `dikw-core` (GHCR image + Postgres).
- `docs/adr/` — Architecture Decision Records (one decision per file,
  prefixed `NNNN-`).

## Project layout

```
src/
  components/      workbench-specific GraphCanvas, navigation and panels
  pages/           one file per workbench route (Chat, Graph, Wiki/Base, Overview, Tasks, Settings, Trace, …)
  migrations/      lazy legacy MB notice and bounded read-only local backup
  config/          branding + telemetry runtime config, connection keys
  hooks/           workbench-specific resource and preview hooks
  state/           import-pipeline + wisdom-write client state
  telemetry/       browser RUM bootstrap (initBrowserOtel)
  utils/           workbench-specific graph adapters and UI helpers
  styles.css       workbench layout and application styles
packages/
  web-client/      public Core/Agent clients, protocol types and document utilities
  web-ui/          shared controls, readers, hooks, auth Context and theme/CSS layers
  web-server/      shared auth, Agent, web jobs, runtime/profile and optional Vite plugins
server/
  agent/           thin workbench standalone entry (instrumentation/listen/shutdown)
tests/e2e/         Playwright specs + mockApi fixtures
tests/package-consumers/  independently installed tarball consumers
docs/              canonical product/contract notes (see above)
```
