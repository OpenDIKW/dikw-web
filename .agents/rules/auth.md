---
trigger: glob
globs: "**/packages/web-server/src/auth/**,**/packages/web-server/src/web/http.ts,**/packages/web-server/src/agent/http.ts,**/packages/web-server/src/agent/requestRouter.ts,**/packages/web-ui/src/auth/**,**/packages/web-client/src/types/auth.ts,**/server/agent/workbenchHandler.ts,**/server/agent/standalone*.ts,**/server/auth/**,**/src/Root.tsx,**/docs/adr/0006-oidc-auth-bff.md,**/docs/deployment.md"
---

# Auth mode (opt-in OIDC BFF)

Refs: `docs/adr/0006-oidc-auth-bff.md`, `docs/deployment.md`.

- **Activation & routing**:
  - `DIKW_WEB_AUTH_MODE=oidc` enables standalone BFF; `server/agent/standaloneConfig.ts` fails closed unless `DIKW_WEB_AUTH_MODE=oidc` whenever `NODE_ENV=production` or `DIKW_WEB_HOST` is non-loopback.
  - `npm run dev` never authenticates and Vite dev sidecars fail closed on non-loopback `server.host` (unset auth mode keeps loopback dev auth-off).
  - In shared `packages/web-server/src/agent/requestRouter.ts`, only `/healthz` bypasses `gate.ts`; keep `/v1`, `/agent`, `/web`, and new APIs gated.
  - Only the public workbench's `server/agent/workbenchHandler.ts` (`createWorkbenchHandler`) serves its allowlisted static shell/branding before calling the shared runtime (for `#mb-web` backup); never move that bypass into `requestRouter.ts`.
- **Gate, CSRF & caching**:
  - `oidc.ts`: Auth Code + PKCE S256, `state`/`nonce`/`iss`/`aud`/`exp`/`azp`, JWKS (`enableNonRepudiationChecks`).
  - Signed-out loads redirect via CSP-hashed script keeping `pathname + search + hash`; unsafe methods require exact `Origin === DIKW_WEB_PUBLIC_URL`.
  - Admitted responses default `Cache-Control: no-store`; logout without IdP end-session URL lands on `/web/auth/signed-out`, never `/`.
  - `coreProxy.ts` streams `/v1/*` with `DIKW_SERVER_TOKEN`, sets `Cache-Control: private`, `X-Content-Type-Options: nosniff`, sandboxed `Content-Security-Policy` (`default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; sandbox`), and maps Core `401` → `502 core_auth_failed`.
  - `coreProxy.ts` sets `Content-Disposition: attachment` on active document types (SVG, HTML, XML, PDF, etc.) and non-passive-raster `/v1/assets/*` responses (blocking same-origin SVG/HTML XSS while keeping `<img>` embeds working).
- **Sealed & renewable sessions**:
  - `sessionStore.ts` (`auth.sqlite`) stores SHA-256 session-id hashes + AES-256-GCM sealed records; access/refresh tokens and login `iat` stay server-only (ID token appears only as `id_token_hint` on `303` IdP `end_session_endpoint` logout redirects).
  - Renewable sessions extend idle TTL (`sessionTtlSeconds`) capped at original sign-in + `sessionMaxSeconds` (non-renewable sessions keep a fixed TTL).
  - Refresh grants are single-flight per session: enforce `sub`, delete (`401`) on `invalid_grant`, return `503` retaining session on transient faults; late callbacks never revive deleted/expired sessions or overwrite rotated credentials.
  - Optional `validateSession` (e.g. workbench-owned, server-only `server/auth/casdoor.ts`) runs on **every protected request** (even between refreshes) to enforce current role/revocation (`401`/`403`; transient faults → `503` keeping session).
- **Roles & isolation**:
  - `requiredRole()`: safe methods (`GET`/`HEAD`/`OPTIONS`) allow `viewer` outside `/web/mineru/*`; unsafe `/v1/*` outside `/v1/retrieve` & `/v1/doc/search`, all `/web/mineru/*` (any method), and unsafe proposal `confirm` need `editor` (update `roles.ts` + `roles.test.ts` together).
  - Agent routes scope via `AdkSessionStore.forUser("oidc:" + sub)` (`404` foreign/missing; `serverCore` ignores `coreUrl`/`token`; `DIKW_WEB_AUTH_LEGACY_SESSIONS_OWNER` does a read-time merge of `demo` sessions, writing continues/renames/deletes back to the original owner).
  - `/web/*` jobs enforce `<family>` + owner `sub` (`404` otherwise) under the process-wide cap of 16 live (`pending`/`running`) jobs across families/owners (terminal records excluded).
- **Browser fail-closed**:
  - `loadAuth()` (`GET /web/auth/me`, 5s cap) treats `{ enabled: false }`, `404`, and non-JSON HTML fallbacks as auth-off; 5xx, timeout, unreachable, or `enabled: true` with missing/unusable role throws `AuthProbeError` → `StartupError` (fail-closed).
  - Auth-mode SPA uses same-origin empty URL/token, hides viewer-forbidden controls, and redirects same-origin `/v1|/agent|/web` `401` to login once (never cross-origin `401`).
