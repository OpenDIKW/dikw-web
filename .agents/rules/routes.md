---
trigger: glob
globs: "**/vite.config.ts,**/src/App.tsx,**/src/main.tsx,**/src/Root.tsx,**/src/pages/*.tsx,**/src/components/GraphCanvas.tsx,**/src/utils/graph.ts,**/src/config/branding.ts,**/src/config/telemetry.ts,**/src/config/connection.ts,**/src/config/mbWebUrl.ts,**/src/telemetry/**,**/src/migrations/**,**/public/config.example.json,**/packages/web-server/src/agent/http.ts,**/packages/web-server/src/agent/vitePlugin.ts,**/packages/web-client/src/connection/**,**/docs/graph-view.md,**/docs/core-contract.md,**/docs/mb-data-migration.md"
---

# Workbench shell, routes, connection, and runtime config

Refs: `docs/core-contract.md`, `docs/graph-view.md`, `docs/observability.md`, `docs/mb-data-migration.md`, ADR 0003.

- **Shell & routes (`src/App.tsx`)**:
  - `#chat` is canonical; `#query` redirects to `#chat` (no Query UI or `/v1/query`).
  - `#trace` (`TracePage`) stays hidden (`hiddenViewIds`), pairing SQLite history with ephemeral `/agent/sessions/{id}/traces`.
  - `#base` (`WikiPage`; `#wiki` removed, unknown → `#overview`) reads `/v1/base/pages?active=true` and `/v1/base/pages/{path}` filtered to `source` + `knowledge` (`#wisdom` separate; never `/v1/wiki/pages`).
  - English pages (`isEnglishBody`) with `/web/translate/health` enabled show Read-tab **AI translate** (`BilingualView` via `markdown-runtime.ts`, `tr-` slugs, figure/special lines centered untranslated, previews via `usePreviewTranslation`).
  - `#graph` (`GraphPage`, `GraphCanvas.tsx`, Pixi.js + d3-force) reads `GET /v1/base/graph?active=true`, exposing only `search` + `hide-orphans` (no layer toggles or client edge body reads).
  - `#overview` uses authoritative fields (`health.layer_counts` for wisdom). `#tasks` disables its 4 ops (`ingest`, `synth`, `lint.propose`, `lint.apply` `pick:null`) while `/v1/tasks` sees `running`/`pending`; **Stop** cancels selected row only.
- **Connection & dev proxy (auth-off)**:
  - Default `http://127.0.0.1:8765` proxies `/v1` via Vite (custom URLs dial directly). `agentSidecarPlugin` + `applyDevProxyTarget` mirror `VITE_DIKW_PROXY_TARGET` in dev only for default URL (prod never rewrites).
  - Settings buffers URL/token, commits `localStorage` (`dikw-web.*`) on Save, Clear resets immediately; never show raw tokens in UI.
- **Runtime `public/config.json` (branding & RUM)**:
  - Gitignored (`public/config.example.json` keeps `telemetry.endpoint` empty); missing/malformed falls back to `OpenDIKW`. Only brand text/tab title configurable (`breadcrumbRoot`, `brandSubtitle`, `/opendikw-avatar.png` fixed).
  - Browser RUM (`initBrowserOtel.ts`, `service.name=dikw-web-browser`): default-off, lazy chunk, `traceparent` on same-origin requests (incl. proxied `/v1`; never collector or cross-origin Core), redacts query/ids (`redactBrowserUrl`), omits `zone.js`.
- **Legacy `#mb-web` (`src/Root.tsx`)**:
  - Case-insensitive `#MB-Web`/`#/mb-web` lazily mounts read-only JSON backup (`LegacyMbMigration.tsx`) with zero auth probes/Core calls, never exporting credentials/cache or deleting old data.
  - `mbWebUrl` allows fixed HTTP(S) URLs without credentials/query/fragment; returning runs fail-closed auth probe.
