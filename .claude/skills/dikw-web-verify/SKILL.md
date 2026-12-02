---
name: dikw-web-verify
description: "The 5-step closed-loop verification workflow (Done means proven) — run scripts/verify-check.mjs, evaluate .harness/verify/checks.json via scripts/verify-hook.mjs triggers, run layered real-system QA (dikw-web-verify-frontend for UI, live HTTP/SSE for server/sidecar, dikw-web-smoke-core for /v1 changes) with raw proof under .verify/proof/<fp12>/, author fingerprint-bound .verify/evidence.md, and validate with scripts/verify-hook.mjs evidence-check before stopping or committing."
---

# Closed-loop verification (`Done means proven`)

This is the 5-step closed-loop verification workflow for `dikw-web`: the edit -> verify -> fix -> verify loop.
A task that modifies repository files is done only when `.verify/evidence.md` records `VERDICT: PASS` with `HEAD-SHA` and `TREE-FINGERPRINT` matching the current working tree, validated by `node scripts/verify-hook.mjs evidence-check`.

- **Routing is deterministic.** `node scripts/verify-hook.mjs triggers` evaluates `.harness/verify/checks.json` (anti-tamper merged with the merge-base branch) against the real diff to decide which domain checks fire.
- **Layered verification.** Deterministic checks run via `node scripts/verify-check.mjs`; real-browser UI verification delegates to `dikw-web-verify-frontend`; live `/v1` contract verification delegates to `dikw-web-smoke-core`.
- **Fix red legs yourself — up to 3 rounds.** Fix the root cause and re-run from Step 1. If the **same** failing check stays red after **3 consecutive fix-and-reverify rounds**, or if you hit a genuine user decision or missing live `dikw-core` / credentials required by a changed contract, stop and escalate via `.verify/NEEDS-HUMAN.md` + `VERDICT: BLOCKED` rather than looping or loosening checks.
- **No reward-hacking or silent skips.** Never weaken assertions, coverage thresholds (`60/45/55/60`), bundle budgets, or e2e failure reporting; never add `.skip`/`.only`/`.todo` workarounds (unless explicitly justified with `// verify: allow-skip - <reason>` and disclosed in `NOT-CHECKED`); never forge `.verify/.verify-stamp.json` or `.verify/sessions/*`, edit locked gate files to force a pass, or self-apply the `gate-change` PR label.

## Checklist

Execute all 5 steps in order. If any code, doc, or harness file changes during fixes, re-run from Step 1 so the stamp, `<fp12>` proof directory, and `.verify/evidence.md` stay bound to the final working tree. On Windows PowerShell, use `npm.cmd` and `npx.cmd` where applicable (`verify-check.mjs` handles platform selection automatically).

### 1. Tiered deterministic floor (`scripts/verify-check.mjs`)

```sh
node scripts/verify-check.mjs
```

- Automatically selects `full` vs `docs` tier from the diff (`--full` forces the full tier; `--allow-gate-change` passes `GATE_HAS_OVERRIDE=true` only to `check:gate` for authorized gate upgrades; `--repo-root <path>` and `--base <ref>` override defaults):
  - **`full` tier** (any code, test, script, config, workflow, or package edit): runs `node scripts/harness-doctor check` -> `npm run verify` (`lint` + `format:check` + `typecheck` + `test:coverage` + `build` + Playwright `test:e2e` + `verify:packages`) -> `npm run check:bundle` -> `npm run check:gate`.
  - **`docs` tier** (diff touches only `*.md`, `docs/**`, `.harness/**`, and generated `.agents/**`/`.claude/**`/`.codex/**` adapters): runs `node scripts/harness-doctor check` -> `npm run lint` -> `npm run format:check` -> `npm run build:packages` -> `npx vitest run scripts/harness-doctor.test.mjs scripts/verify-hook.test.mjs scripts/verify-check.test.mjs scripts/check-gate-integrity.test.mjs` -> `npm run check:gate`.
- `0 failed` is required. `verify-check.mjs` revokes any prior `.verify/.verify-stamp.json` before running, tees stage output to record runtime `skipped_tests` (for example, the 2 `LIVE_WEB_TOOLS`-gated Playwright specs), and atomically writes `.verify/.verify-stamp.json` only after confirming the working-tree fingerprint did not drift mid-run. When `skipped_tests > 0`, `TESTS` in `.verify/evidence.md` must report the actual skip count (never `0 skipped`) and `NOT-CHECKED` must disclose the exact skipped specs and reasons.

### 2. Dynamic triggers & domain checks (`scripts/verify-hook.mjs triggers`)

```sh
node scripts/verify-hook.mjs triggers
```

- Prints `HEAD-SHA`, `TREE-FINGERPRINT`, `PROOF-DIR` (`.verify/proof/<fp12>/`), `BASE-SHA`, `DOCS-ONLY`, and every check triggered from `.harness/verify/checks.json` (merged with `<merge-base>:.harness/verify/checks.json` so PR edits cannot drop or narrow base checks). Supports `--base <ref>`, `--json`, and `--repo-root <path>`.
- If the diff touches locked gate paths (`AGENTS.md`, `.harness/manifest.json`, `.harness/verify/**`, `.harness/policies/**`, `.harness/skills/dikw-web-verify/**`, `.harness/rules/build-and-gates.md`, `.harness/agents/fixer.{md,json}`, `scripts/harness-doctor`, `scripts/verify-{hook,check}*`, `scripts/check-gate-integrity*`, `tests/e2e/harness.ts`, `eslint.config.js`, `docs/review-rubric.md`, `.github/CODEOWNERS`, `.github/workflows/**`, or generated hook/gate adapters), `triggers` exits `1` by default.
  - Only for an authorized gate upgrade may you pass `--allow-gate-change` (and record a non-`none` `GATE-CHANGE:` explanation plus `gate-machinery: PASS` in `.verify/evidence.md`; never self-apply the `gate-change` PR label — ask a human maintainer).
- Pass every triggered check in the output, and run a repo-wide `git grep` after any path/identifier rename or removal to ensure zero unintended survivors.

### 3. Real-system QA by layer & raw proof (`.verify/proof/<fp12>/`)

Let `<fp12>` be the first 12 hex chars of `TREE-FINGERPRINT` from Step 2. Create `.verify/proof/<fp12>/` and save raw artifacts there (proof under an older `<fp12>` is rejected after edits):

- **Frontend UI (`src/**`, `packages/web-ui/src/**`, `packages/web-ui/styles/**`, `public/**`; excluding `*.md`, `*.d.ts`, `src/test/**`, `packages/*/test/**`, `**/__tests__/**`, and unit-test-only edits)**: reuse or start a real server (`127.0.0.1:4321`) and run **`dikw-web-verify-frontend`** in a real browser, covering the happy path plus **at least 2 failure/edge cases** in both light and dark modes with zero `console.error`/`pageerror`. Save **at least 2 distinct image screenshots** (`.png`/`.jpg`/`.jpeg`/`.webp`, light and dark) and console checks under `.verify/proof/<fp12>/` (`evidence-check` enforces `>= 2` distinct image proof files whenever `ui` runtime files change).
- **BFF / Sidecar / Client SDK (`server/**`, `packages/web-server/**`, `packages/web-client/**`)**: exercise a live Node process with real HTTP/SSE requests (`curl --noproxy "*"` or `fetch`), covering the happy path plus **at least 2 auth, validation, or error-recovery edge cases**. Save raw responses/logs under `.verify/proof/<fp12>/`, describe the real `http`/`sse`/`curl`/`fetch`/`sidecar`/`bff` verification in `E2E` (required even for single-layer `server` diffs), and shut down any temporary server cleanly.
- **Consumed `/v1` Core contract (`packages/web-client/src/core/**`, `packages/web-client/src/types/index.ts`, `packages/web-server/src/agent/{tools,adkTools,http,requestRouter}.ts`, `packages/web-server/src/auth/{coreProxy,roles}.ts`, `packages/web-server/src/runtime/profile.ts`, `packages/web-ui/src/reader/markdown-runtime.ts`, `src/pages/{GraphPage,OverviewPage,WikiPage,WisdomPage}.tsx`, `src/utils/links.ts`, `docs/core-contract.md`, `scripts/smoke-core.mjs`, `scripts/live-core/**`, `tests/e2e/{fixtures.ts,mockApi.ts,fixtures/**}`, `tests/fixtures/**`)**: run **`dikw-web-smoke-core`** (`npm run smoke:core` or `npm run live:verify`) against a live `dikw-core`, save raw output under `.verify/proof/<fp12>/`, and record the `smoke:core`/`live:verify`/`dikw-core`/`/v1` verification in `E2E` (required even for single-layer `core` diffs). Mocked Playwright E2E cannot substitute for a live contract check; if no live `dikw-core` or credentials are available when `/v1` shapes changed, escalate via `VERDICT: BLOCKED` + `.verify/NEEDS-HUMAN.md`.
- **Multi-layer changes**: when `>= 2` runtime layers (`ui`, `server`, `core`) are modified in one diff, cite distinct proof files per layer or explicit layer markers/mentions (`ui`/`browser`, `server`/`http`/`sse`, `core`/`smoke:core`/`live:verify`) in `E2E` for every touched runtime layer.
- **Non-runtime changes (docs, `.harness/`, scripts, unit tests)**: save raw checker, black-box CLI verification, and test outputs under `.verify/proof/<fp12>/`.

### 4. Author `.verify/evidence.md` and validate (`evidence-check`)

Write `.verify/evidence.md` bound to the current `HEAD-SHA` and `TREE-FINGERPRINT`:

```markdown
VERDICT: PASS
HEAD-SHA: <40-char sha>
TREE-FINGERPRINT: <64-char fp>
GATE-CHANGE: none
TESTS: verify-check (full) passed (0 failed, 2 skipped; <N> unit, <M> e2e, bundle & gate green)
TRIGGERED:
- secrets-and-redaction: PASS — <brief factual evidence>
- <each triggered check id>: PASS — <brief factual evidence>
E2E:
- .verify/proof/<fp12>/<file> — <what was exercised in real browser/server/CLI, happy + >=2 edge cases>
NOT-CHECKED:
- 2 skipped Playwright specs (`tests/e2e/webTools.live.spec.ts`, gated by `LIVE_WEB_TOOLS=1`) and any other environment-gated items with counts and reasons (use `none` only when `skipped_tests == 0`)
VERIFIED-BY: verify-check(full)+triggers+<legs>,fp:<fp12>
```

Validate it before committing or stopping:

```sh
node scripts/verify-hook.mjs evidence-check
```

- `evidence-check` must exit `0`. For authorized gate changes, replace `GATE-CHANGE: none` with a concise explanation and include `- gate-machinery: PASS — ...` under `TRIGGERED`.

### 5. Report, commit with `Verified-by:`, or escalate cleanly

- Print a compact per-leg summary (**leg · status · detail**) where status is `PASS`, `FAIL`, or `SKIPPED` (never report a skip as green).
- **Ready to commit (`VERDICT: PASS`)**: attach the exact `Verified-by: ...,fp:<fp12>` trailer from `.verify/evidence.md` using multi-`-m` or `--trailer` (in Codex, always use `git -C "<absolute worktree path>" commit`), and mirror `- **Verified-by:** ...` into the PR's `## Delivery receipt`. An explicit exemption requires a real Git trailer `Verified-by: none - <reason>` (prose markers are never accepted). `PreToolUse` validates the stamp, complete committed-tree parity, `.verify/evidence.md`, and the commit's `Verified-by:` trailer against the pre-commit snapshot; once the commit advances `HEAD` with a clean working tree, `Stop` refreshes the session baseline automatically (re-run `dikw-web-verify` only if you edit files again after committing).
- **Honest block (`VERDICT: BLOCKED`)**: if blocked by a genuine user decision, missing live `dikw-core`/credentials for a changed `/v1` contract, or 3 consecutive failed fix rounds on the same check:
  1. Write `.verify/NEEDS-HUMAN.md` containing the current `TREE-FINGERPRINT`, exact failing command/reproduction, observed error, and decision/unblock action needed.
  2. Set `VERDICT: BLOCKED` in `.verify/evidence.md` with matching `HEAD-SHA` and `TREE-FINGERPRINT`.
  3. Surface the blocker explicitly in your final reply (`Stop` allows stopping cleanly to report; `PreToolUse` keeps commits blocked until `VERDICT: PASS`).

## Notes

- **Gate mode**: controlled only by `--mode` or `DIKW_VERIFY_GATE_MODE` (`off` / `observe` / `enforce` [default]). There is no local override file under `.verify/`.
- **PR `gate-change` label**: both `PreToolUse` and `.harness/policies/default.rules` block agents from running `gh pr edit` / `gh pr create` with `--add-label`/`--label` `gate-change`. Ask a human maintainer to review and attach the label on GitHub.
