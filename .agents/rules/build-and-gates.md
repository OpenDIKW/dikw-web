---
trigger: glob
globs: "**/AGENTS.md,**/package.json,**/packages/*/package.json,**/vite.config.ts,**/playwright.config.ts,**/eslint.config.js,**/.npmrc,**/scripts/check-bundle*,**/scripts/check-gate-integrity*,**/scripts/loop-log*,**/scripts/install-scripts*,**/scripts/verify-hook*,**/scripts/verify-check*,**/scripts/*shared*.mjs,**/scripts/*package*.mjs,**/scripts/*registry*.mjs,**/scripts/harness-doctor,**/scripts/live-core/**,**/.harness/**,**/.claude/agents/fixer.md,**/.agents/agents/fixer.md,**/.codex/agents/fixer.toml,**/tests/**,**/src/test/**,**/docs/review-rubric.md,**/docs/shared-packages.md,**/docs/tdd.md,**/docs/ui-checklist.md,**/.github/CODEOWNERS,**/.github/workflows/**"
---

# Build, testing, shared packages, and verification gates

Refs: `README.md`, `docs/tdd.md`, `docs/ui-checklist.md`, `docs/shared-packages.md`, `docs/integration-verification.md`, ADR 0005.

- **Install & build**:
  - `.npmrc` sets `ignore-scripts=true` (no Python/C++ toolchain; review new dep scripts in `scripts/install-scripts.test.mjs`; never delete `.npmrc`; `pre*`/`post*` hooks don't fire).
  - `npm run build`: `build:packages` → `tsc --noEmit` → `vite build` (`dist/`) → esbuild `build:server` (`dist-server/standalone.mjs`, `--packages=external`). PowerShell: `npm.cmd`/`npx.cmd`.
- **Lint, TDD & tests**:
  - TDD default (failing boundary test first; Vitest `jsdom`, `src/test/setup.ts`). Prettier formats code only (`.prettierignore` skips Markdown).
  - `eslint.config.js` (`--max-warnings 0`): classic `react-hooks`, unused symbols, no browser `console`, `.js` on `server/**` relative imports, `react-refresh/only-export-components` on `src/main.tsx` (no double root).
  - Playwright specs import `test`/`expect` from `tests/e2e/harness.ts` (`console.error`/`pageerror` gate; use `consoleGuard: false` only for specs deliberately exercising an error path; `DIKW_E2E=1` disables Vite watcher on `4321`; `perf.spec.ts` CLS `≤ 0.1`).
- **Reward-hacking & release gates**:
  - Run `dikw-web-verify` (`node scripts/verify-check.mjs`, `scripts/verify-hook.mjs triggers` + `evidence-check`) before stopping or committing.
  - Commits require matching `.verify/evidence.md` (`VERDICT: PASS`) and a `Verified-by: ...,fp:<fp12>` trailer; log CI-watch via `scripts/loop-log.mjs`.
  - `scripts/check-gate-integrity.mjs` (`gate-integrity` CI job from base ref) blocks lowering coverage (`60/45/55/60`), shrinking `coverage.include`, widening `coverage.exclude`, or altering `scripts.verify`'s existing prefix/sub-scripts.
  - Also blocks raising `check-bundle.mjs` budgets or Playwright CI `retries`, deleting/skipping tests or `expect()`, weakening `.harness/verify/checks.json`, missing `Verified-by:` trailers, or editing any path matched by `isMachineryPath` without human `gate-change` label.
- **Live Core & UI**:
  - Run `smoke:core` (`dikw-web-smoke-core`) after `dikw-core` bumps, `live:verify` (Docker GHCR core + Postgres + `.env.core`) for integration, and `dikw-web-verify-frontend` (`docs/ui-checklist.md`, light + dark) for UI edits.
- **Shared packages**:
  - Align `@opendikw/web-{client,ui,server}` via `version:shared -- <ver>` + lockfile; `verify:packages` tests tarballs in an independent consumer.
  - `publish:shared`/`verify:registry` (`.github/workflows/publish-packages.yml`) ship clean-commit artifacts keeping root test/coverage discovery.
- **Codex Vite fallback** (`Cannot read directory "../../.."`):
  - `node node_modules/vite/bin/vite.js --host 127.0.0.1 --port 4321 --strictPort --configLoader runner` (`\` on Windows).
