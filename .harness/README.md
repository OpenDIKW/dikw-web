# Agent harness

Edit `manifest.json` for skill metadata, rule scopes, role names, and the session/commit/stop hooks. Rule and role files contain Markdown bodies. Each role's sibling JSON file declares its native capabilities. Each skill directory contains its body in `SKILL.md` and any relative resources. `policies/default.rules` holds Codex command-prefix decisions. `verify/checks.json` defines path-triggered verification checks evaluated by `scripts/verify-hook.mjs`. The shared routing examples are in `tests/routing.json`.

From the current worktree root, use `node scripts/harness-doctor` with one of these arguments:

- `check` (default) compares the checked-out adapters with the canonical sources.
- `sync` regenerates managed files. Review an unexpected file and incorporate or retire it explicitly.
- `rules <path> ...` prints the Codex area documents for each match. Paths are relative to the caller's directory, or absolute within the worktree. Scope patterns use repository-relative forward slashes, `*`, `**`, `?`, and brace alternatives such as `src/{a,b}.ts`.

The cross-platform Node hook bootstrap locates this worktree's root from trusted workspace roots (`CLAUDE_PROJECT_DIR`, `CODEX_PROJECT_DIR`, current/parent directories, hook `workspacePaths`/`cwd`, or Git linked worktree common-dir) without scanning untrusted sibling directories or following symlinks. The doctor delivers a short success or diagnostic message using the client's SessionStart protocol and forwards stdin to `scripts/verify-hook.mjs` to initialize the session baseline under `.verify/sessions/`. Managed `PreToolUse` (`commitHook`) and `Stop` (`stopHook`) hooks enforce the `dikw-web-verify` closed-loop contract across Claude Code, Codex, and Antigravity (`.verify/` is gitignored and worktree-local). Keep local settings and session history outside the managed adapter trees.

The doctor protects unregistered handlers and malformed hook files in all three clients. Review the reported file before syncing. Move private hooks to local configuration or add shared hooks to the manifest and its adapters. The doctor preserves independent fields in Claude's project settings. Keep personal `CLAUDE.local.md` untracked. It and an ancestor's Claude instructions can shadow the repository's `AGENTS.md`, so the Claude startup receipt directs the agent to read it when absent.

Skill attachments retain their Git executable bit. On Windows, use the exact `git add --chmod` command from the doctor to stage that bit for new or changed executable attachments and their adapters, then repeat `check`.

## Rule authoring guidelines

Keep canonical rules under `.harness/rules/` focused on hard invariants, high-risk pitfalls/prohibitions, and pointers to authoritative `docs/` or ADRs:

- Use short, scannable bullet lists — avoid single-line walls of text or narrative prose.
- Do not embed volatile release/cohort version numbers or long incident post-mortems (keep those in `docs/`, `CHANGELOG.md`, or ADRs).
- Keep each rule concise (target `<= 3 KB` and `<= 45` lines) and write canonical rules in English.

## Client upgrade check

Start a fresh session from a clean checkout with each client. Inspect the startup receipt, the root instructions, the available project skills and the `reviewer` role plus `fixer`. Query the scope for `src/Root.tsx` (currently `auth` and `routes`) and open its matching documents. Repeat after changing a generated rule in a scratch checkout; the new session should report its path. Restore with `sync` and repeat `check`.

Use `codex execpolicy check --rules .codex/rules/default.rules -- git push --force origin HEAD` to evaluate the command prefix. Compare with `git push origin HEAD` through the same checker. Record the client versions and actual results when changing the supported baseline.

Codex matches literal command prefixes. The shared prohibition in `AGENTS.md` also covers arbitrary remotes, ref names, and forced refspecs.

### Migration results (2026-11-22)

The `rules` lookup for `src/Root.tsx` returned auth, branding-telemetry, mb-migration and routes. Clean new sessions on Claude Code 2.1.325, Codex 0.160.0 (trusted project hooks) and Antigravity CLI 1.5.12 received the root instructions and a separate `harness-doctor: OK` receipt. All three discovered the four project skills and a reviewer and a fixer. The loader tests used temporary profiles and local model endpoints.

In the network-isolated Antigravity CLI, changing a generated rule in a scratch checkout produced a `harness-doctor: FAIL` receipt naming the file. Reading the representative file with the headless Gemini provider did not inject the glob rule bodies. The CLI then ran the `rules` lookup from `AGENTS.md` and read every returned document. Claude Code loaded the same rules automatically after a file read.
