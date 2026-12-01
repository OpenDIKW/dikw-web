---
paths:
  - "packages/web-server/src/agent/**"
  - "packages/web-server/src/shared/**"
  - "packages/web-server/src/instrumentation/**"
  - "packages/web-server/src/runtime/**"
  - "packages/web-server/src/vite/**"
  - "server/**"
  - "packages/web-client/src/agent/**"
  - "src/pages/ChatPage.tsx"
  - "src/pages/TracePage.tsx"
  - "docs/agent.md"
  - "docs/observability.md"
---

# Sidecar and chat agent

Refs: `docs/agent.md`, `docs/observability.md`, `packages/web-server/README.md`, ADR 0007.

- **Runtime & profiles**:
  - Dev: `@opendikw/web-server/vite` `createApplicationPlugins()`; prod: `/runtime` `createWebRuntime` from `server/agent/standalone.ts` (app owns listen/signals; factory owns SQLite/jobs + idempotent `close()`).
  - Entry-fixed `workbench`/`mbweb` profiles: `mbweb` precedes Vite proxy/sidecars, requires OIDC + public `DIKW_WEB_CORE_ID` in prod, and scopes cookie/ADK app names.
  - `mbweb` denies agent maintenance proposals, traces, task list/cancel, and unlisted management routes while keeping role-gated Core `POST /v1/ingest` and `POST /v1/synth` allowed.
  - Deployment isolation (not profile-enforced): run each application's BFF in a separate process with its own OIDC client, session secret, `DIKW_AGENT_SESSIONS_DIR`, and volume (shared Core KB remains shared).
- **Frozen contracts**:
  - `/agent/*` runs Google ADK (`MiniMaxLlm` Anthropic-compatible default, or server-only `ModelResolver` in OIDC + `validateSession`) on `.agent-sessions/agent.sqlite` (`DatabaseSessionService`, no JSON migration).
  - Freeze `/agent/*` routes, `AgentStreamEvent` NDJSON wire shape, and `AgentSession` DTO.
- **Core connection & local files**:
  - Auth-off `/agent/*` scopes each browser via HttpOnly `dikw_client` cookie (`anon:<id>` minted on `POST /agent/sessions`, never sharing `demo`); `requirePrincipal` keeps server-held provider keys unused (`401 auth_required`) when unauthenticated.
  - Auth-off requires an origin-only HTTP(S) `coreUrl` (`validateAndNormalizeHttpUrl`, no path/query/fragment; `400` if missing/invalid) on `POST /agent/sessions/{id}/messages` and `POST /agent/sessions/{id}/proposals/{pid}/confirm` only (`GET /agent/sessions` needs none).
  - Never fall back to `.env.local` for `coreUrl` or leak `DIKW_AGENT_*` via `VITE_*`, browser, tests, or screenshots.
  - Never commit `.agent-sessions/`, `.tmp/`, `coverage/`, `dist/`, `dist-server/`, `test-results/`, `playwright-report/`.
- **Behavior & UI**:
  - Brand-neutral prompt; prefer core retrieval, falling back to sidecar-only `web_search` (Tavily) / `web_fetch` (Jina) only when core cannot answer.
  - Destructive core maintenance requires proposal + explicit confirmation (never auto-execute).
  - Keep right-rail sources/tool events session-accumulated (not per-turn); filter `CompactedEvent` from history (`projectMessages`).
- **Logging & OTel**:
  - Log via `createLogger(scope)` (`packages/web-server/src/shared/logger.ts`), never `console.*`; redact `key|token|auth|secret|password|credential`; `Error` logs class + allowlisted `safeErrorParts` `code` only (drop unknown `code`, `message`, stack; startup config excepted).
  - `#trace` reads ephemeral `SpanKind.INTERNAL` spans from `SpanStore` (`ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS=false`); `SERVER` + query-redacted `CLIENT` spans (`registerOutboundInstrumentation`, if OTLP trace endpoint set) export via OTLP only.
