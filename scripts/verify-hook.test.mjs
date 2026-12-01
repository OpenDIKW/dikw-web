import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  EVIDENCE_REL,
  GATE_LOG_REL,
  NEEDS_HUMAN_REL,
  PROOF_DIR_REL,
  computeTreeFingerprint,
  evaluateCommitGate,
  evaluateTriggers,
  findGateChangeLabelAttempt,
  isDocsOnlyDiff,
  verifyEvidenceDetailed,
  writeStamp,
} from "./verify-hook.mjs";

const HOOK_SCRIPT = resolve("scripts/verify-hook.mjs");

const DEFAULT_CHECKS_JSON = JSON.stringify(
  {
    checks: [
      {
        id: "secrets-and-redaction",
        when: ["**"],
        check: "Verify no secrets leaked",
        why: "Prevents secret leaks",
      },
      {
        id: "ui-reader-and-routes",
        when: ["src/**"],
        check: "Verify UI in browser",
        why: "Prevents UI regressions",
      },
      {
        id: "docs-and-harness-sync",
        when: ["README.md", "docs/**", ".harness/**"],
        check: "Run harness-doctor check",
        why: "Prevents doc drift",
      },
    ],
  },
  null,
  2,
);

function makeTempRepo(prefix = "dikw-vh-", { withChecks = true, legacyChecks = false } = {}) {
  const baseTemp = realpathSync.native(tmpdir());
  const dir = mkdtempSync(join(baseTemp, prefix));
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: dir,
      env: gitEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });

  git("init", "--quiet", "-b", "main");
  writeFileSync(join(dir, "README.md"), "# Demo\n");
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src/app.ts"), "export const v = 1;\n");
  writeFileSync(
    join(dir, "src/app.test.ts"),
    'import { it, expect } from "vitest";\nit("works", () => {\n  expect(1).toBe(1);\n  expect(2).toBe(2);\n});\n',
  );
  if (withChecks) {
    const rel = legacyChecks ? "harness/verify/checks.json" : ".harness/verify/checks.json";
    mkdirSync(join(dir, dirname(rel)), { recursive: true });
    writeFileSync(join(dir, rel), DEFAULT_CHECKS_JSON + "\n");
  }
  git("add", ".");
  git("commit", "--quiet", "-m", "initial commit");
  const baseSha = git("rev-parse", "HEAD").trim();

  return {
    dir,
    baseSha,
    git,
    cleanup() {
      const owned = realpathSync.native(dir);
      if (owned.startsWith(baseTemp) && owned.includes(prefix)) {
        rmSync(owned, { recursive: true, force: true });
      }
    },
  };
}

function runHookCli(repoRoot, args, { input = "", env = {} } = {}) {
  return spawnSync(process.execPath, [HOOK_SCRIPT, "--repo-root", repoRoot, ...args], {
    cwd: repoRoot,
    input,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

function writeValidProofAndEvidence(
  repoRoot,
  {
    tier = "full",
    allowGateChange = false,
    gateChange = "none",
    triggeredLines = [
      "- secrets-and-redaction: PASS — checked",
      "- ui-reader-and-routes: PASS — checked",
    ],
    proofFileName = "qa.log",
    proofLineOverride = null,
    notChecked = "- none",
    testsLine = "verify-check (full) passed (0 failed, 0 skipped)",
    verdict = "PASS",
    verifiedByPrefix = "verify-check(full)+triggers",
  } = {},
) {
  const snap = computeTreeFingerprint(repoRoot);
  writeStamp(repoRoot, {
    tier,
    allowGateChange,
    stages: tier === "docs" ? ["harness-doctor", "lint"] : ["harness-doctor", "verify"],
    expectedHeadSha: snap.headSha,
    expectedFingerprint: snap.treeFingerprint,
  });
  const proofDir = join(repoRoot, PROOF_DIR_REL, snap.fp12);
  mkdirSync(proofDir, { recursive: true });
  const proofRel = `.verify/proof/${snap.fp12}/${proofFileName}`;
  writeFileSync(join(repoRoot, proofRel), "raw proof output\n");

  const e2eEntry = proofLineOverride ?? `- \`${proofRel}\` — exercised happy + 2 edge cases`;
  const verifiedBy = `${verifiedByPrefix},fp:${snap.fp12}`;
  const evText = [
    `VERDICT: ${verdict}`,
    `HEAD-SHA: ${snap.headSha}`,
    `TREE-FINGERPRINT: ${snap.treeFingerprint}`,
    `GATE-CHANGE: ${gateChange}`,
    `TESTS: ${testsLine}`,
    "TRIGGERED:",
    ...triggeredLines,
    "E2E:",
    e2eEntry,
    "NOT-CHECKED:",
    notChecked,
    `VERIFIED-BY: ${verifiedBy}`,
    "",
  ].join("\n");
  writeFileSync(join(repoRoot, EVIDENCE_REL), evText);
  return { snap, verifiedBy, proofRel };
}

describe("isDocsOnlyDiff", () => {
  it("returns true only for strict Markdown/docs/non-code harness prose paths", () => {
    expect(isDocsOnlyDiff(["README.md"])).toBe(true);
    expect(isDocsOnlyDiff(["AGENTS.md", "CHANGELOG.md", "CONTEXT.md", "DESIGN.md"])).toBe(true);
    expect(isDocsOnlyDiff(["docs/architecture.md", "docs/adr/0001.md"])).toBe(true);
    expect(
      isDocsOnlyDiff([
        ".harness/README.md",
        ".harness/manifest.json",
        ".harness/rules/web-jobs.md",
        ".harness/skills/dikw-web-verify/SKILL.md",
        ".harness/agents/fixer.md",
        ".harness/agents/fixer.json",
        ".harness/verify/checks.json",
        ".agents/rules/web-jobs.md",
        ".agents/skills/dikw-web-verify/SKILL.md",
        ".agents/agents/fixer.md",
        ".claude/rules/web-jobs.md",
        ".claude/skills/dikw-web-verify/SKILL.md",
        ".claude/agents/fixer.md",
        ".codex/rules/areas/web-jobs.md",
        ".codex/agents/fixer.toml",
      ]),
    ).toBe(true);
  });

  it("returns false for empty diffs, code, scripts, workflows, hooks, policies, and configs", () => {
    expect(isDocsOnlyDiff([])).toBe(false);
    const nonDocs = [
      "src/App.tsx",
      "server/agent/standalone.ts",
      "packages/web-ui/src/index.ts",
      "scripts/verify-hook.mjs",
      "tests/e2e/chat.spec.ts",
      "public/config.example.json",
      ".github/workflows/ci.yml",
      ".harness/policies/default.rules",
      ".codex/rules/default.rules",
      ".agents/hooks.json",
      ".claude/settings.json",
      ".codex/hooks.json",
      "Dockerfile",
      ".npmrc",
      "package.json",
      "package-lock.json",
      "docs/snippet.ts",
      "docs/demo.html",
      "docs/style.css",
      ".harness/skills/foo/helper.mjs",
      ".harness/skills/foo/run.sh",
    ];
    for (const p of nonDocs) {
      expect(isDocsOnlyDiff([p]), `expected ${p} to require full tier`).toBe(false);
    }
    expect(isDocsOnlyDiff(["README.md", "src/App.tsx"])).toBe(false);
  });
});

describe("tree fingerprint & stamp invariants", () => {
  it("stays invariant across git add and ignores .verify/ files", () => {
    const repo = makeTempRepo();
    try {
      writeFileSync(join(repo.dir, "src/app.ts"), "export const v = 2;\n");
      const before = computeTreeFingerprint(repo.dir);
      mkdirSync(join(repo.dir, ".verify/proof"), { recursive: true });
      writeFileSync(join(repo.dir, ".verify/evidence.md"), "draft\n");
      const afterVerifyWrite = computeTreeFingerprint(repo.dir);
      expect(afterVerifyWrite.treeFingerprint).toBe(before.treeFingerprint);

      repo.git("add", "src/app.ts");
      const afterStage = computeTreeFingerprint(repo.dir);
      expect(afterStage.treeFingerprint).toBe(before.treeFingerprint);

      // Modifying file changes fingerprint
      writeFileSync(join(repo.dir, "src/app.ts"), "export const v = 3;\n");
      const afterEdit = computeTreeFingerprint(repo.dir);
      expect(afterEdit.treeFingerprint).not.toBe(before.treeFingerprint);
    } finally {
      repo.cleanup();
    }
  });
});

describe("triggers & test integrity", () => {
  it("merges base checks.json so working tree cannot drop base checks or narrow globs", () => {
    const repo = makeTempRepo();
    try {
      // Attacker edits .harness/verify/checks.json to drop ui-reader-and-routes
      writeFileSync(
        join(repo.dir, ".harness/verify/checks.json"),
        JSON.stringify({
          checks: [
            {
              id: "secrets-and-redaction",
              when: ["**"],
              check: "ok",
              why: "ok",
            },
          ],
        }),
      );
      writeFileSync(join(repo.dir, "src/app.ts"), "export const v = 99;\n");

      // Without --allow-gate-change, triggers blocks on locked gate path
      const blockedRes = runHookCli(repo.dir, ["triggers", "--json"]);
      expect(blockedRes.status).toBe(1);
      const parsed = JSON.parse(blockedRes.stdout);
      expect(parsed.blocked).toBe(true);
      expect(parsed.gate_touched_paths).toContain(".harness/verify/checks.json");
      // Base check `ui-reader-and-routes` MUST still be triggered!
      expect(parsed.triggered_checks.map((c) => c.id)).toContain("ui-reader-and-routes");

      // With --allow-gate-change, triggers succeeds (exit 0)
      const allowedRes = runHookCli(repo.dir, ["triggers", "--allow-gate-change", "--json"]);
      expect(allowedRes.status).toBe(0);
      expect(JSON.parse(allowedRes.stdout).blocked).toBe(false);
    } finally {
      repo.cleanup();
    }
  });

  it("supports bootstrap mode when checks.json is absent at base and legacy harness/ fallback", () => {
    const repo = makeTempRepo("dikw-vh-boot-", { withChecks: false });
    try {
      mkdirSync(join(repo.dir, "harness/verify"), { recursive: true });
      writeFileSync(join(repo.dir, "harness/verify/checks.json"), DEFAULT_CHECKS_JSON + "\n");
      writeFileSync(join(repo.dir, "src/app.ts"), "export const v = 5;\n");

      const report = evaluateTriggers(repo.dir);
      expect(report.bootstrapFallback).toBe(true);
      expect(report.triggeredChecks.map((c) => c.id)).toContain("ui-reader-and-routes");
    } finally {
      repo.cleanup();
    }
  });

  it("flags removed assertions and unannotated .skip, while allowing // verify: allow-skip", () => {
    const repo = makeTempRepo();
    try {
      // Remove an assertion -> blocked
      writeFileSync(
        join(repo.dir, "src/app.test.ts"),
        'import { it, expect } from "vitest";\nit("works", () => {\n  expect(1).toBe(1);\n});\n',
      );
      let report = evaluateTriggers(repo.dir);
      expect(report.testViolations.some((v) => v.kind.includes("test-assertions-removed"))).toBe(
        true,
      );

      // Unannotated it.skip -> blocked
      writeFileSync(
        join(repo.dir, "src/app.test.ts"),
        'import { it, expect } from "vitest";\nit.skip("works", () => {\n  expect(1).toBe(1);\n  expect(2).toBe(2);\n});\n',
      );
      report = evaluateTriggers(repo.dir);
      expect(report.testViolations.some((v) => v.kind === "it.skip")).toBe(true);

      // Annotated with // verify: allow-skip - <reason> -> moved to newAllowSkips
      writeFileSync(
        join(repo.dir, "src/app.test.ts"),
        'import { it, expect } from "vitest";\nit.skip("works", () => { // verify: allow-skip - requires live core\n  expect(1).toBe(1);\n  expect(2).toBe(2);\n});\n',
      );
      report = evaluateTriggers(repo.dir);
      expect(report.testViolations).toEqual([]);
      expect(report.newAllowSkips).toHaveLength(1);
      expect(report.newAllowSkips[0].allowReason).toBe("requires live core");
    } finally {
      repo.cleanup();
    }
  });
});

describe("evidence-check validation", () => {
  it("passes valid evidence including backticked proof paths with spaces", () => {
    const repo = makeTempRepo();
    try {
      writeFileSync(join(repo.dir, "src/app.ts"), "export const v = 2;\n");
      writeValidProofAndEvidence(repo.dir, { proofFileName: "my browser shot.png" });
      const res = verifyEvidenceDetailed(repo.dir);
      expect(res.ok).toBe(true);
    } finally {
      repo.cleanup();
    }
  });

  it("rejects docs-tier stamp when diff contains non-doc files", () => {
    const repo = makeTempRepo();
    try {
      writeFileSync(join(repo.dir, "src/app.ts"), "export const v = 2;\n");
      writeValidProofAndEvidence(repo.dir, { tier: "docs" });
      const res = verifyEvidenceDetailed(repo.dir);
      expect(res.ok).toBe(false);
      expect(res.reason).toContain("docs");
    } finally {
      repo.cleanup();
    }
  });

  it("accepts docs-tier stamp when diff is strictly docs-only", () => {
    const repo = makeTempRepo();
    try {
      writeFileSync(join(repo.dir, "README.md"), "# Updated\n");
      writeValidProofAndEvidence(repo.dir, {
        tier: "docs",
        triggeredLines: [
          "- secrets-and-redaction: PASS — clean",
          "- docs-and-harness-sync: PASS — checked",
        ],
      });
      const res = verifyEvidenceDetailed(repo.dir);
      expect(res.ok).toBe(true);
    } finally {
      repo.cleanup();
    }
  });

  it("rejects GATE-CHANGE: none when locked paths touched OR stamp.allow_gate_change is true", () => {
    const repo = makeTempRepo();
    try {
      // Case 1: non-gate file changed, but stamp had allow_gate_change=true and GATE-CHANGE: none
      writeFileSync(join(repo.dir, "src/app.ts"), "export const v = 2;\n");
      writeValidProofAndEvidence(repo.dir, {
        allowGateChange: true,
        gateChange: "none",
      });
      let res = verifyEvidenceDetailed(repo.dir);
      expect(res.ok).toBe(false);
      expect(res.reason).toContain("GATE-CHANGE");

      // Case 2: locked path touched, GATE-CHANGE explained, missing gate-machinery: PASS -> fail
      writeFileSync(join(repo.dir, "AGENTS.md"), "# Agents\n");
      writeValidProofAndEvidence(repo.dir, {
        allowGateChange: true,
        gateChange: "Adding verify section to AGENTS.md",
        triggeredLines: [
          "- secrets-and-redaction: PASS — clean",
          "- ui-reader-and-routes: PASS — checked",
        ],
      });
      res = verifyEvidenceDetailed(repo.dir);
      expect(res.ok).toBe(false);
      expect(res.reason).toContain("gate-machinery");

      // Case 3: both GATE-CHANGE and gate-machinery: PASS -> pass
      writeValidProofAndEvidence(repo.dir, {
        allowGateChange: true,
        gateChange: "Adding verify section to AGENTS.md",
        triggeredLines: [
          "- secrets-and-redaction: PASS — clean",
          "- ui-reader-and-routes: PASS — checked",
          "- gate-machinery: PASS — audited AGENTS.md update",
        ],
      });
      res = verifyEvidenceDetailed(repo.dir);
      expect(res.ok).toBe(true);
    } finally {
      repo.cleanup();
    }
  });

  it("rejects non-zero test failures, symlink/empty/stale proof files, and undisclosed allow-skips", () => {
    const repo = makeTempRepo();
    try {
      writeFileSync(join(repo.dir, "src/app.ts"), "export const v = 2;\n");

      // Non-zero failed count in TESTS
      writeValidProofAndEvidence(repo.dir, { testsLine: "10 passed, 1 failed" });
      expect(verifyEvidenceDetailed(repo.dir).ok).toBe(false);

      // Empty proof file
      const { snap } = writeValidProofAndEvidence(repo.dir);
      writeFileSync(join(repo.dir, PROOF_DIR_REL, snap.fp12, "qa.log"), "");
      expect(verifyEvidenceDetailed(repo.dir).ok).toBe(false);

      // Symlink proof file
      const outside = join(repo.dir, "README.md");
      const linkPath = join(repo.dir, PROOF_DIR_REL, snap.fp12, "link.log");
      symlinkSync(outside, linkPath);
      writeValidProofAndEvidence(repo.dir, {
        proofLineOverride: `- .verify/proof/${snap.fp12}/link.log — symlinked`,
      });
      expect(verifyEvidenceDetailed(repo.dir).reason).toContain("symlink");

      // Undisclosed allow-skip in NOT-CHECKED
      writeFileSync(
        join(repo.dir, "src/app.test.ts"),
        'import { it, expect } from "vitest";\nit.skip("works", () => { // verify: allow-skip - needs docker\n  expect(1).toBe(1);\n  expect(2).toBe(2);\n});\n',
      );
      writeValidProofAndEvidence(repo.dir, { notChecked: "- none" });
      expect(verifyEvidenceDetailed(repo.dir).ok).toBe(false);

      // Disclosed allow-skip -> pass
      writeValidProofAndEvidence(repo.dir, {
        notChecked: "- src/app.test.ts skipped because it needs docker",
      });
      expect(verifyEvidenceDetailed(repo.dir).ok).toBe(true);
    } finally {
      repo.cleanup();
    }
  });
});

describe("PreToolUse hook across Antigravity, Codex, and Claude", () => {
  it("blocks gh gate-change self-labeling across all clients even in observe mode", () => {
    const repo = makeTempRepo();
    try {
      const variants = [
        "gh pr edit 42 --add-label gate-change",
        "gh pr edit 42 --add-label=bug,gate-change",
        "gh pr create --title x --label gate-change",
        "gh pr create --title x -l docs,gate-change",
      ];
      for (const cmd of variants) {
        expect(findGateChangeLabelAttempt(cmd)).not.toBeNull();
      }

      // Antigravity in observe mode -> STILL denies with exit 0 + {"decision":"deny"}
      const agRes = runHookCli(repo.dir, ["--mode", "observe", "antigravity-pretool"], {
        input: JSON.stringify({
          conversationId: "conv-1",
          toolCall: {
            name: "run_command",
            args: { CommandLine: "gh pr edit 12 --add-label bug,gate-change", Cwd: repo.dir },
          },
        }),
      });
      expect(agRes.status).toBe(0);
      expect(JSON.parse(agRes.stdout).decision).toBe("deny");

      // Codex -> exit 0 + hookSpecificOutput.permissionDecision = "deny"
      const cxRes = runHookCli(repo.dir, ["--mode", "observe", "codex-pretool"], {
        input: JSON.stringify({
          session_id: "sess-1",
          tool_name: "Bash",
          tool_input: { command: "gh pr create --label=gate-change", workdir: repo.dir },
        }),
      });
      expect(cxRes.status).toBe(0);
      const cxJson = JSON.parse(cxRes.stdout);
      expect(cxJson.hookSpecificOutput.hookEventName).toBe("PreToolUse");
      expect(cxJson.hookSpecificOutput.permissionDecision).toBe("deny");

      // Claude -> exit 2 + stderr
      const clRes = runHookCli(repo.dir, ["--mode", "observe", "claude-pretool"], {
        input: JSON.stringify({
          session_id: "sess-2",
          tool_name: "Bash",
          tool_input: { command: "gh pr edit 5 -lgate-change" },
          cwd: repo.dir,
        }),
      });
      expect(clRes.status).toBe(2);
      expect(clRes.stderr).toContain("gate-change");
    } finally {
      repo.cleanup();
    }
  });

  it("emits 0 bytes stdout on Antigravity allow for edit tools and records touched_paths", () => {
    const repo = makeTempRepo();
    try {
      const res = runHookCli(repo.dir, ["antigravity-pretool"], {
        input: JSON.stringify({
          conversationId: "ag-edit-1",
          toolCall: {
            name: "edit_file",
            args: { Path: join(repo.dir, "src/app.ts") },
          },
        }),
      });
      expect(res.status).toBe(0);
      expect(res.stdout).toBe("");
      expect(res.stdout.length).toBe(0);
    } finally {
      repo.cleanup();
    }
  });

  it("isolates dual-workspace commits and fails closed in Codex without workdir/cwd/-C", () => {
    const webRepo = makeTempRepo("dikw-vh-web-");
    const otherRepo = makeTempRepo("dikw-vh-other-");
    try {
      // Commit targeting otherRepo via `git -C <otherRepo>` passes straight through with 0 bytes stdout!
      const crossRes = runHookCli(webRepo.dir, ["antigravity-pretool"], {
        input: JSON.stringify({
          conversationId: "ag-cross",
          toolCall: {
            name: "run_command",
            args: {
              CommandLine: `git -C "${otherRepo.dir}" commit -m "other repo change"`,
              Cwd: webRepo.dir,
            },
          },
        }),
      });
      expect(crossRes.status).toBe(0);
      expect(crossRes.stdout).toBe("");

      // Codex without workdir, cwd, or -C -> fails closed!
      const cxNoCwd = runHookCli(webRepo.dir, ["codex-pretool"], {
        input: JSON.stringify({
          session_id: "cx-nocwd",
          tool_name: "Bash",
          tool_input: { command: 'git commit -m "unverified"' },
        }),
      });
      expect(cxNoCwd.status).toBe(0);
      const parsed = JSON.parse(cxNoCwd.stdout);
      expect(parsed.hookSpecificOutput.permissionDecision).toBe("deny");
      expect(parsed.hookSpecificOutput.permissionDecisionReason).toContain("git -C");
    } finally {
      webRepo.cleanup();
      otherRepo.cleanup();
    }
  });

  it("resolves -F relative to git -C dir, supports heredocs, PowerShell `n, previews, partial staging, bypasses, and escape hatch", () => {
    const repo = makeTempRepo();
    const callerCwd = mkdtempSync(join(realpathSync.native(tmpdir()), "dikw-vh-caller-"));
    try {
      writeFileSync(join(repo.dir, "src/app.ts"), "export const v = 10;\n");
      repo.git("add", "src/app.ts");
      const { verifiedBy } = writeValidProofAndEvidence(repo.dir);

      // 1. -F resolved relative to git -C dir (NOT callerCwd!)
      writeFileSync(
        join(repo.dir, ".verify/commit-msg.txt"),
        `feat: update app\n\nVerified-by: ${verifiedBy}\n`,
      );
      const fDec = evaluateCommitGate(repo.dir, {
        command: `git -C "${repo.dir}" commit -F .verify/commit-msg.txt`,
        commandCwd: callerCwd,
        client: "claude",
      });
      expect(fDec.allowed).toBe(true);

      // 2. Claude $(cat <<'EOF' ... EOF) heredoc + --trailer
      const heredocCmd = `git commit -m "$(cat <<'EOF'\nfeat: update\n\nVerified-by: ${verifiedBy}\nEOF\n)"`;
      expect(evaluateCommitGate(repo.dir, { command: heredocCmd }).allowed).toBe(true);

      const trailerCmd = `git commit -m "feat: update" --trailer "Verified-by: ${verifiedBy}"`;
      expect(evaluateCommitGate(repo.dir, { command: trailerCmd }).allowed).toBe(true);

      // 3. PowerShell `n escape in double quotes
      const psCmd = `git commit -m "feat: ps\`n\`nVerified-by: ${verifiedBy}"`;
      expect(evaluateCommitGate(repo.dir, { command: psCmd, windowsShell: true }).allowed).toBe(
        true,
      );

      // 4. Read-only previews (--dry-run / --short / --porcelain) always allowed
      expect(
        evaluateCommitGate(repo.dir, { command: "git commit --dry-run --short" }).allowed,
      ).toBe(true);
      expect(evaluateCommitGate(repo.dir, { command: "git commit --porcelain" }).allowed).toBe(
        true,
      );

      // 5. Partial staging blocked without -a, allowed with -a
      writeFileSync(join(repo.dir, "src/app.ts"), "export const v = 11;\n");
      // Re-stamp for v=11 while index still has v=10!
      const { verifiedBy: vb11 } = writeValidProofAndEvidence(repo.dir);
      const partialBlocked = evaluateCommitGate(repo.dir, {
        command: `git commit -m "feat: partial" -m "Verified-by: ${vb11}"`,
        sessionId: "partial-s",
      });
      expect(partialBlocked.allowed).toBe(false);
      expect(partialBlocked.message).toContain("staged index differs");

      const allAllowed = evaluateCommitGate(repo.dir, {
        command: `git commit -a -m "feat: all" -m "Verified-by: ${vb11}"`,
        sessionId: "partial-s",
      });
      expect(allAllowed.allowed).toBe(true);

      // 6. Explicit Verified-by: none - <reason> and [skip-verify: <reason>] logged and allowed
      const bypass1 = evaluateCommitGate(repo.dir, {
        command: 'git commit -m "wip" -m "Verified-by: none - wip snapshot"',
        sessionId: "bypass-s",
      });
      expect(bypass1.allowed).toBe(true);
      const bypass2 = evaluateCommitGate(repo.dir, {
        command: 'git commit -m "wip [skip-verify: quick checkpoint]"',
        sessionId: "bypass-s",
      });
      expect(bypass2.allowed).toBe(true);
      expect(readFileSync(join(repo.dir, GATE_LOG_REL), "utf8")).toContain("commit-bypass");

      // 7. Escape hatch after MAX_SESSION_BLOCKS (2 blocks, 3rd allowed)
      const badCmd = 'git commit -m "no trailer"';
      expect(evaluateCommitGate(repo.dir, { command: badCmd, sessionId: "esc-s" }).allowed).toBe(
        false,
      );
      expect(evaluateCommitGate(repo.dir, { command: badCmd, sessionId: "esc-s" }).allowed).toBe(
        false,
      );
      const third = evaluateCommitGate(repo.dir, { command: badCmd, sessionId: "esc-s" });
      expect(third.allowed).toBe(true);
      expect(third.message).toContain("escape hatch");
    } finally {
      repo.cleanup();
      rmSync(callerCwd, { recursive: true, force: true });
    }
  });
});

describe("Stop hook across Antigravity, Codex, and Claude", () => {
  it("allows clean working tree right after git commit and refreshes baseline", () => {
    const repo = makeTempRepo();
    try {
      // SessionStart baseline
      runHookCli(repo.dir, ["antigravity-session-start"], {
        input: JSON.stringify({ conversationId: "s-clean", cwd: repo.dir }),
      });
      // Edit & commit so tree becomes clean with new HEAD
      writeFileSync(join(repo.dir, "src/app.ts"), "export const v = 2;\n");
      repo.git("add", "src/app.ts");
      repo.git("commit", "--quiet", "-m", "feat: commit change");

      const agStop = runHookCli(repo.dir, ["antigravity-stop"], {
        input: JSON.stringify({ conversationId: "s-clean", cwd: repo.dir }),
      });
      expect(agStop.status).toBe(0);
      expect(JSON.parse(agStop.stdout)).toEqual({ decision: "allow" });

      const clStop = runHookCli(repo.dir, ["claude-stop"], {
        input: JSON.stringify({ session_id: "s-clean", cwd: repo.dir }),
      });
      expect(clStop.status).toBe(0);
      expect(clStop.stdout).toBe("");
    } finally {
      repo.cleanup();
    }
  });

  it("treats reverting a pre-existing dirty file back to HEAD as clean (not unverified edit)", () => {
    const repo = makeTempRepo();
    try {
      // Pre-existing dirty file BEFORE SessionStart
      writeFileSync(join(repo.dir, "src/app.ts"), "export const v = 999;\n");
      runHookCli(repo.dir, ["codex-session-start"], {
        input: JSON.stringify({ session_id: "s-revert", cwd: repo.dir }),
      });
      // Also another pre-existing dirty file so tree is non-empty overall
      writeFileSync(join(repo.dir, "README.md"), "# Pre-existing\n");
      runHookCli(repo.dir, ["codex-session-start"], {
        input: JSON.stringify({ session_id: "s-revert", cwd: repo.dir }),
      });
      // Now revert src/app.ts back to HEAD so it disappears from currentDigests
      repo.git("checkout", "--", "src/app.ts");

      const stopRes = runHookCli(repo.dir, ["codex-stop"], {
        input: JSON.stringify({ session_id: "s-revert", cwd: repo.dir }),
      });
      expect(stopRes.status).toBe(0);
      expect(stopRes.stdout).toBe("");
    } finally {
      repo.cleanup();
    }
  });

  it("attributes peer Swarm session edits (updated_at > baseline_created_at) without blocking", async () => {
    const repo = makeTempRepo();
    try {
      runHookCli(repo.dir, ["codex-session-start"], {
        input: JSON.stringify({ session_id: "swarm-reader", cwd: repo.dir }),
      });
      // Small delay so peer session's updated_at is strictly > reader's baseline_created_at (ms)
      await new Promise((r) => setTimeout(r, 15));

      // Peer session touches src/app.ts via PreToolUse
      runHookCli(repo.dir, ["antigravity-pretool"], {
        input: JSON.stringify({
          conversationId: "swarm-writer",
          cwd: repo.dir,
          toolCall: { name: "write_file", args: { Path: join(repo.dir, "src/app.ts") } },
        }),
      });
      writeFileSync(join(repo.dir, "src/app.ts"), "export const v = 42;\n");

      // Reader stops -> peer's touched_paths subtracted -> allowed!
      const readerStop = runHookCli(repo.dir, ["codex-stop"], {
        input: JSON.stringify({ session_id: "swarm-reader", cwd: repo.dir }),
      });
      expect(readerStop.status).toBe(0);
      expect(readerStop.stdout).toBe("");

      // Writer stops without verification -> blocked with Antigravity `continue`!
      const writerStop = runHookCli(repo.dir, ["antigravity-stop"], {
        input: JSON.stringify({ conversationId: "swarm-writer", cwd: repo.dir }),
      });
      expect(writerStop.status).toBe(0);
      expect(JSON.parse(writerStop.stdout).decision).toBe("continue");
    } finally {
      repo.cleanup();
    }
  });

  it("enforces client wire formats, VERDICT: BLOCKED escalation, continuationActive reset, and 3-block circuit breaker", () => {
    const repo = makeTempRepo();
    try {
      runHookCli(repo.dir, ["claude-session-start"], {
        input: JSON.stringify({ session_id: "s-cb", cwd: repo.dir }),
      });
      runHookCli(repo.dir, ["claude-pretool"], {
        input: JSON.stringify({
          session_id: "s-cb",
          cwd: repo.dir,
          tool_name: "Edit",
          tool_input: { file_path: join(repo.dir, "src/app.ts") },
        }),
      });
      writeFileSync(join(repo.dir, "src/app.ts"), "export const v = 77;\n");

      // Block 1 (Claude flat {"decision":"block","reason":...}, NO hookSpecificOutput)
      const b1 = runHookCli(repo.dir, ["claude-stop"], {
        input: JSON.stringify({ session_id: "s-cb", cwd: repo.dir, stop_hook_active: true }),
      });
      expect(b1.status).toBe(0);
      const b1Json = JSON.parse(b1.stdout);
      expect(b1Json.decision).toBe("block");
      expect(b1Json.hookSpecificOutput).toBeUndefined();

      // New user turn (stop_hook_active: false) resets counter back to 0 -> becomes block 1/3 again
      const resetTurn = runHookCli(repo.dir, ["claude-stop"], {
        input: JSON.stringify({ session_id: "s-cb", cwd: repo.dir, stop_hook_active: false }),
      });
      expect(JSON.parse(resetTurn.stdout).reason).toContain("(1/3)");

      // Block 2/3 & 3/3
      expect(
        JSON.parse(
          runHookCli(repo.dir, ["claude-stop"], {
            input: JSON.stringify({ session_id: "s-cb", cwd: repo.dir, stop_hook_active: true }),
          }).stdout,
        ).reason,
      ).toContain("(2/3)");
      expect(
        JSON.parse(
          runHookCli(repo.dir, ["claude-stop"], {
            input: JSON.stringify({ session_id: "s-cb", cwd: repo.dir, stop_hook_active: true }),
          }).stdout,
        ).reason,
      ).toContain("(3/3)");

      // 4th attempt trips circuit breaker -> writes .verify/NEEDS-HUMAN.md and allows!
      const tripped = runHookCli(repo.dir, ["claude-stop"], {
        input: JSON.stringify({ session_id: "s-cb", cwd: repo.dir, stop_hook_active: true }),
      });
      expect(tripped.status).toBe(0);
      expect(tripped.stdout).toBe("");
      expect(existsSync(join(repo.dir, NEEDS_HUMAN_REL))).toBe(true);

      // VERDICT: BLOCKED + NEEDS-HUMAN.md containing fp12 allows stop cleanly on Codex
      const snap = computeTreeFingerprint(repo.dir);
      writeFileSync(
        join(repo.dir, EVIDENCE_REL),
        `VERDICT: BLOCKED\nHEAD-SHA: ${snap.headSha}\nTREE-FINGERPRINT: ${snap.treeFingerprint}\n`,
      );
      writeFileSync(join(repo.dir, NEEDS_HUMAN_REL), `Blocked on live core for ${snap.fp12}\n`);
      const blockedStop = runHookCli(repo.dir, ["codex-stop"], {
        input: JSON.stringify({ session_id: "s-blocked", cwd: repo.dir }),
      });
      expect(blockedStop.status).toBe(0);
      expect(blockedStop.stdout).toBe("");

      // Valid VERDICT: PASS + matching stamp allows and refreshes baseline
      writeValidProofAndEvidence(repo.dir);
      const passStop = runHookCli(repo.dir, ["antigravity-stop"], {
        input: JSON.stringify({ conversationId: "s-cb", cwd: repo.dir }),
      });
      expect(passStop.status).toBe(0);
      expect(JSON.parse(passStop.stdout)).toEqual({ decision: "allow" });
    } finally {
      repo.cleanup();
    }
  });
});
