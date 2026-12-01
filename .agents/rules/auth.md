---
trigger: glob
globs: "**/packages/web-server/src/auth/**,**/packages/web-server/src/web/http.ts,**/packages/web-server/src/agent/http.ts,**/packages/web-server/src/agent/requestRouter.ts,**/packages/web-ui/src/auth/**,**/packages/web-client/src/types/auth.ts,**/src/Root.tsx,**/docs/adr/0006-oidc-auth-bff.md,**/docs/deployment.md"
---

# Auth mode (opt-in OIDC BFF)

Refs: `docs/adr/0006-oidc-auth-bff.md`, `docs/deployment.md`.

- **Activation & routing**:
  - `DIKW_WEB_AUTH_MODE=oidc` enables standalone BFF (`npm run dev` never authenticates; unset keeps auth-off).
  - In `packages/web-server/src/agent/requestRouter.ts`, only `/healthz` (and workbench static shell for legacy backup) bypasses `gate.ts`; keep `/v1`, `/agent`, `/web`, and new APIs gated.
- **Gate, CSRF & caching**:
  - `oidc.ts`: Auth Code + PKCE S256, `state`/`nonce`/`iss`/`aud`/`exp`/`azp`, JWKS (`enableNonRepudiationChecks`).
  - Signed-out loads redirect via CSP-hashed script keeping `pathname + search + hash`; unsafe methods require exact `Origin === DIKW_WEB_PUBLIC_URL`.
  - Admitted responses default `Cache-Control: no-store`; `coreProxy.ts` streams `/v1/*` with `DIKW_SERVER_TOKEN`, sets `Cache-Control: private`, maps Core `401` → `502 core_auth_failed`. Logout without IdP end-session URL lands on `/web/auth/signed-out`, never `/`.
- **Sealed & renewable sessions**:
  - `sessionStore.ts` (`auth.sqlite`) stores SHA-256 session-id hashes + AES-256-GCM sealed records; tokens and login `iat` stay server-only.
  - Sliding idle/max/refresh is single-flight per session: enforce `sub`, delete (`401`) on `invalid_grant`, return `503` retaining session on transient faults; late callbacks never revive deleted/expired sessions or overwrite rotated credentials.
  - Keep `server/auth/casdoor.ts` (`validateSession`) server-only and workbench-owned.
- **Roles & isolation**:
  - Viewer writes allowlist in `requiredRole()`: `POST /v1/retrieve`, `POST /v1/doc/search`; other non-GET `/v1/*`, `/web/mineru/*`, and proposal `confirm` require `editor` (update `roles.ts` + `roles.test.ts` together).
  - Agent routes scope via `AdkSessionStore.forUser("oidc:" + sub)` (`404` foreign/missing; `serverCore` ignores `coreUrl`/`token`; `DIKW_WEB_AUTH_LEGACY_SESSIONS_OWNER` merges `demo` read-only).
  - `/web/*` jobs enforce `<family>` + owner `sub` (`404` otherwise) under the 16-job cap.
- **Browser fail-closed**:
  - `loadAuth()` (`GET /web/auth/me`, 5s cap) fails closed: 5xx/timeout/unreachable or missing role throws `AuthProbeError` → `StartupError`, never guessing auth-off.
  - Auth-mode SPA uses same-origin empty URL/token, hides viewer-forbidden controls, redirects `/v1|/agent|/web` `401` to login once.
