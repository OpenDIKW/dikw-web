# dikw-web contributor instructions

## Start each new session

The SessionStart hook runs the repository's compatibility check. If this session has no `harness-doctor: OK` receipt, run the following command from the current worktree root before working.

```sh
node scripts/harness-doctor check
```

If the check reports drift, inspect the named paths. Preserve intentional edits in `.harness/`, run the same command with `sync`, then repeat `check`. Reconcile unregistered files by hand. The check is read-only. A missing runtime or an untrusted hook needs a new check before claiming success.

Before designing or editing a file, run `node scripts/harness-doctor rules <path> [<path> ...]` from the root and read **every** returned file. Use this lookup for planned files and when the client omits automatic path rules. Edit the canonical bodies, scope patterns, agent definitions and hooks under `.harness/`. Regenerate and check the adapters in the same change.

## Working agreement

- Write plans and reports in the user's language. Repository documentation, code and identifiers are English. Use `CONTEXT.md` for product terminology and `DESIGN.md` for UI decisions.
- Preserve the frozen `/agent/*` and `AgentStreamEvent` contracts. Core maintenance requires the user's confirmation. Keep provider credentials server-side. Settings may store the user's core token in token mode. Mask it in the UI and keep token values out of logs and screenshots.
- Keep chat at `#chat`, settings in charge of the core connection, and user content in its original language. Consume shared packages (`@opendikw/web-*`) only through their public subpath exports — never import package `src/` paths directly (except unpublished test-only fixtures like `auth/fakeIdp` in E2E) or restore copies under `src/`. After package source edits, run `npm run build:packages` before direct Vitest runs, preserve root test/coverage discovery, and verify independent tarball consumers via `npm run verify:packages` (see `docs/shared-packages.md`).
- TDD is the default. Before diagnosing a data-shape problem, inspect the live contract. The e2e suite mocks `/v1`; verify a changed contract against a real core. Visually verify UI changes in a real browser in light and dark modes.
- On Windows use `npm.cmd` and `npx.cmd` from PowerShell. Run `npm.cmd run verify`, `check:bundle` and `check:gate` before delivering behavior changes. Keep assertions, coverage, budgets and e2e failure reporting intact.
- Use `dikw-web-delivery-workflow` and its review tiers. Use a fresh reviewer for high-risk changes and the `fixer` when the same check fails twice. Stop after five failed attempts. A deliberate gate-machinery change follows the maintainer's `gate-change` process.
- State material assumptions. Keep the change scoped, verify evidence from this run, and continue until the requested completion condition. Ask when a decision blocks progress.
- The delivery workflow covers commit, push, PR, reviewed squash merge and branch cleanup. Never force-push. Watch CI and review comments before the explicit squash merge. Record the result in the loop log.
- Close reports with decisions needed, changes and findings.

## Done means proven (Verify)

- A task that modifies repository files is done only when `.verify/evidence.md` records `VERDICT: PASS` with `HEAD-SHA` and `TREE-FINGERPRINT` matching the current working tree — never when a change merely looks done.
- Before committing and before declaring any edit finished (including doc-only or `.harness/` edits), run the `dikw-web-verify` skill end-to-end:
  1. Run `node scripts/verify-check.mjs` (`0 failed` required; runs full `verify` + `check:bundle` + `check:gate` for code/test/config/package edits, or fast deterministic checks for doc/`.harness`-only edits, and writes `.verify/.verify-stamp.json`). Any skipped test must be disclosed with counts and reasons in `evidence.md`, and unapproved skips are forbidden.
  2. Run `node scripts/verify-hook.mjs triggers` and pass every check the diff triggers.
  3. Exercise the real system by layer and save raw proof under `.verify/proof/<fp12>/`: real-browser happy + >=2 edge/error flows in light & dark modes for UI edits (`dikw-web-verify-frontend`), real HTTP/SSE requests (`curl --noproxy "*"` / `fetch`) covering happy + >=2 auth/validation/error cases for server/sidecar/client edits (shutting down temporary servers cleanly), live `dikw-core` verification (`dikw-web-smoke-core` / `live:verify`) when consumed `/v1` contracts change, or checker/test outputs for non-runtime edits.
  4. Author `.verify/evidence.md` and validate it with `node scripts/verify-hook.mjs evidence-check`.
- Never weaken assertions, coverage thresholds, bundle budgets, or e2e failure reporting, add `.skip`/`.only`/`.todo` workarounds, forge `.verify/.verify-stamp.json` / `.verify/sessions/*`, edit `.harness/verify/`, `scripts/verify-*.mjs`, `scripts/check-gate-integrity.mjs`, `scripts/harness-doctor`, or hook/CI configs to force a pass, or attach the `gate-change` PR label yourself (authorized gate upgrades require `triggers --allow-gate-change`, a `GATE-CHANGE:` explanation in `evidence.md`, and asking the human maintainer to apply the `gate-change` label).
- If blocked by a genuine user decision, missing live `dikw-core` / external credentials required by the changed contract, or 3 consecutive failed fix rounds on the same check, record the reproduction and decision needed in `.verify/NEEDS-HUMAN.md`, set `VERDICT: BLOCKED` in `.verify/evidence.md`, and surface it in your reply (commits remain blocked until `VERDICT: PASS`).
- Every `git commit` (use `git -C "<absolute worktree path>" commit` in Codex, and multi-`-m` or `--trailer` across shells) must carry the matching `Verified-by: ...,fp:<fp12>` trailer from `.verify/evidence.md` (or `Verified-by: none - <reason>` when explicitly exempted), mirrored into the PR's `## Delivery receipt`.
