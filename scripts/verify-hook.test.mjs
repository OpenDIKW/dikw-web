import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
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
import { resolveConfig } from "vite";
import { describe, expect, it } from "vitest";
import {
  EVIDENCE_REL,
  GATE_LOG_REL,
  NEEDS_HUMAN_REL,
  PROOF_DIR_REL,
  REQUIRED_STAGES,
  RUNTIME_CORE_PATTERNS,
  RUNTIME_UI_PATTERNS,
  SESSIONS_DIR_REL,
  clearRepoResolutionCache,
  collectChangedPaths,
  computeCommitFp12,
  computeTreeDigests,
  computeTreeFingerprint,
  evaluateCommitGate,
  evaluateTriggers,
  findGateChangeLabelAttempt,
  isDocsOnlyDiff,
  loadChecksConfig,
  matchesGlob,
  revokeStamp,
  sameRepoFamily,
  scanTestIntegrity,
  verifyEvidenceDetailed,
  verifyStamp,
  writeStamp,
} from "./verify-hook.mjs";

const HOOK_SCRIPT = resolve("scripts/verify-hook.mjs");

const GIT_LOCAL_ENV_VARS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_PREFIX",
];

function cleanFixtureEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!GIT_LOCAL_ENV_VARS.includes(k)) env[k] = v;
  }
  return { ...env, ...extra };
}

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
  const cleanup = () => {
    const owned = realpathSync.native(dir);
    if (owned.startsWith(baseTemp) && owned.includes(prefix)) {
      rmSync(owned, { recursive: true, force: true });
    }
  };
  const baseEnv = cleanFixtureEnv({
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  });
  const count = Number(baseEnv.GIT_CONFIG_COUNT ?? 0);
  const safeCount = Number.isSafeInteger(count) && count >= 0 ? count : 0;
  const gitEnv = {
    ...baseEnv,
    [`GIT_CONFIG_KEY_${safeCount}`]: "commit.gpgsign",
    [`GIT_CONFIG_VALUE_${safeCount}`]: "false",
    GIT_CONFIG_COUNT: String(safeCount + 1),
  };
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: dir,
      env: gitEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });

  let baseSha;
  try {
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
    baseSha = git("rev-parse", "HEAD").trim();
  } catch (err) {
    cleanup();
    throw err;
  }

  return {
    dir,
    baseSha,
    git,
    cleanup,
  };
}

function runHookCli(repoRoot, args, { input = "", env = {} } = {}) {
  return spawnSync(process.execPath, [HOOK_SCRIPT, "--repo-root", repoRoot, ...args], {
    cwd: repoRoot,
    input,
    encoding: "utf8",
    env: cleanFixtureEnv(env),
  });
}

function writeValidProofAndEvidence(
  repoRoot,
  {
    tier = "full",
    allowGateChange = false,
    skippedTests = 0,
    stages = null,
    gateChange = "none",
    triggeredLines = [
      "- secrets-and-redaction: PASS — checked",
      "- ui-reader-and-routes: PASS — checked",
    ],
    proofFiles = ["light theme.png", "dark theme.png"],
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
    skippedTests,
    stages: stages ?? REQUIRED_STAGES[tier],
    expectedHeadSha: snap.headSha,
    expectedFingerprint: snap.treeFingerprint,
  });
  const proofDir = join(repoRoot, PROOF_DIR_REL, snap.fp12);
  mkdirSync(proofDir, { recursive: true });
  const proofRels = [];
  for (const name of proofFiles) {
    const rel = `.verify/proof/${snap.fp12}/${name}`;
    writeFileSync(join(repoRoot, rel), "raw proof output\n");
    proofRels.push(rel);
  }

  const e2eLines = proofLineOverride
    ? [proofLineOverride]
    : proofRels.map((rel) => `- \`${rel}\` — exercised happy + 2 edge cases in browser UI`);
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
    ...e2eLines,
    "NOT-CHECKED:",
    notChecked,
    `VERIFIED-BY: ${verifiedBy}`,
    "",
  ].join("\n");
  writeFileSync(join(repoRoot, EVIDENCE_REL), evText);
  return { snap, verifiedBy, proofRels };
}

describe("isDocsOnlyDiff", () => {
  it("returns true only for strict Markdown/docs/non-code harness prose paths (including root *.md)", () => {
    expect(isDocsOnlyDiff(["README.md", "PRODUCT.md"])).toBe(true);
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

describe("tree fingerprint, ENOTDIR safety, and stamp invariants", () => {
  it("stays invariant across git add, ignores .verify/, and survives ENOTDIR when dir becomes file", () => {
    const repo = makeTempRepo();
    try {
      writeFileSync(join(repo.dir, "src/app.ts"), "export const v = 2;\n");
      const before = computeTreeFingerprint(repo.dir);
      mkdirSync(join(repo.dir, ".verify/proof"), { recursive: true });
      writeFileSync(join(repo.dir, ".verify/evidence.md"), "draft\n");
      expect(computeTreeFingerprint(repo.dir).treeFingerprint).toBe(before.treeFingerprint);

      repo.git("add", "src/app.ts");
      expect(computeTreeFingerprint(repo.dir).treeFingerprint).toBe(before.treeFingerprint);

      // Replace tracked directory `src` with a regular file `src` -> must not throw ENOTDIR
      rmSync(join(repo.dir, "src"), { recursive: true, force: true });
      writeFileSync(join(repo.dir, "src"), "now a file\n");
      const snapAfterReplace = computeTreeFingerprint(repo.dir);
      expect(snapAfterReplace.digests["src/app.ts"]).toBe("DELETED");
      expect(snapAfterReplace.digests.src).toMatch(/^FILE:/);
    } finally {
      repo.cleanup();
    }
  });

  it("removes standalone stamp CLI subcommand and enforces required stages in verifyStamp", () => {
    const repo = makeTempRepo();
    try {
      const cliStamp = runHookCli(repo.dir, ["stamp"]);
      expect(cliStamp.status).toBe(2);
      expect(cliStamp.stderr).toContain("unknown subcommand");

      writeStamp(repo.dir, { tier: "full", stages: ["harness-doctor"] });
      const checkMissing = verifyStamp(repo.dir);
      expect(checkMissing.ok).toBe(false);
      expect(checkMissing.reason).toContain("missing required full-tier stages");

      writeStamp(repo.dir, { tier: "full", stages: REQUIRED_STAGES.full });
      expect(verifyStamp(repo.dir).ok).toBe(true);
    } finally {
      repo.cleanup();
    }
  });
});

describe("triggers & test integrity", () => {
  it("merges base checks.json so working tree cannot drop base checks or narrow globs", () => {
    const repo = makeTempRepo();
    try {
      writeFileSync(
        join(repo.dir, ".harness/verify/checks.json"),
        JSON.stringify({
          checks: [{ id: "secrets-and-redaction", when: ["**"], check: "ok", why: "ok" }],
        }),
      );
      writeFileSync(join(repo.dir, "src/app.ts"), "export const v = 99;\n");

      const blockedRes = runHookCli(repo.dir, ["triggers", "--json"]);
      expect(blockedRes.status).toBe(1);
      const parsed = JSON.parse(blockedRes.stdout);
      expect(parsed.blocked).toBe(true);
      expect(parsed.gate_touched_paths).toContain(".harness/verify/checks.json");
      expect(parsed.triggered_checks.map((c) => c.id)).toContain("ui-reader-and-routes");

      const allowedRes = runHookCli(repo.dir, ["triggers", "--allow-gate-change", "--json"]);
      expect(allowedRes.status).toBe(0);
      expect(JSON.parse(allowedRes.stdout).blocked).toBe(false);
    } finally {
      repo.cleanup();
    }
  });

  it("supports bootstrap mode and legacy harness/ fallback", () => {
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

  it("scans new test files for .only (unexcused) and unapproved .skip, and preserves test renames", () => {
    const repo = makeTempRepo();
    try {
      // Brand-new test file with .only cannot be excused even with // verify: allow-skip
      writeFileSync(
        join(repo.dir, "src/new.test.ts"),
        'import { it, expect } from "vitest";\nit.only("focused", () => { // verify: allow-skip - bad\n  expect(1).toBe(1);\n});\n',
      );
      let report = evaluateTriggers(repo.dir);
      expect(
        report.testViolations.some((v) => v.path === "src/new.test.ts" && v.kind === "it.only"),
      ).toBe(true);

      // Brand-new test file with unannotated .skip is flagged
      writeFileSync(
        join(repo.dir, "src/new.test.ts"),
        'import { it, expect } from "vitest";\nit.skip("skipped", () => {\n  expect(1).toBe(1);\n});\n',
      );
      report = evaluateTriggers(repo.dir);
      expect(
        report.testViolations.some((v) => v.path === "src/new.test.ts" && v.kind === "it.skip"),
      ).toBe(true);
      rmSync(join(repo.dir, "src/new.test.ts"));

      // Renaming an existing test file with preserved assertions passes (not flagged deleted)
      repo.git("mv", "src/app.test.ts", "src/app-renamed.test.ts");
      report = evaluateTriggers(repo.dir);
      expect(report.testViolations).toEqual([]);

      // Weakening assertions on the renamed test file IS still caught!
      writeFileSync(
        join(repo.dir, "src/app-renamed.test.ts"),
        'import { it, expect } from "vitest";\nit("works", () => {\n  expect(1).toBe(1);\n});\n',
      );
      report = evaluateTriggers(repo.dir);
      expect(report.testViolations.some((v) => v.kind.includes("test-assertions-removed"))).toBe(
        true,
      );
    } finally {
      repo.cleanup();
    }
  });
});

describe("evidence-check validation", () => {
  it("passes valid evidence with backticked paths containing spaces and Chinese explanations", () => {
    const repo = makeTempRepo();
    try {
      writeFileSync(join(repo.dir, "src/app.ts"), "export const v = 2;\n");
      writeFileSync(join(repo.dir, "AGENTS.md"), "# Agents\n");
      writeValidProofAndEvidence(repo.dir, {
        allowGateChange: true,
        gateChange: "升级闭环验证门禁并补充文档",
        triggeredLines: [
          "- secrets-and-redaction: PASS — checked",
          "- ui-reader-and-routes: PASS — checked",
          "- gate-machinery: PASS — audited",
        ],
        proofFiles: ["my light shot.png", "my dark shot.png"],
      });
      expect(verifyEvidenceDetailed(repo.dir).ok).toBe(true);
    } finally {
      repo.cleanup();
    }
  });

  it("enforces runtime skipped_tests disclosure in TESTS and NOT-CHECKED", () => {
    const repo = makeTempRepo();
    try {
      writeFileSync(join(repo.dir, "README.md"), "# Updated\n");
      // Stamp recorded 2 skipped tests, TESTS falsely claims 0 skipped -> fail
      writeValidProofAndEvidence(repo.dir, {
        tier: "docs",
        skippedTests: 2,
        proofFiles: ["qa.log"],
        triggeredLines: [
          "- secrets-and-redaction: PASS — clean",
          "- docs-and-harness-sync: PASS — checked",
        ],
        testsLine: "verify-check passed (0 failed, 0 skipped)",
        notChecked: "- none",
      });
      let res = verifyEvidenceDetailed(repo.dir);
      expect(res.ok).toBe(false);
      expect(res.reason).toContain("0 skipped");

      // TESTS reports 2 skipped, but NOT-CHECKED is none -> fail
      writeValidProofAndEvidence(repo.dir, {
        tier: "docs",
        skippedTests: 2,
        proofFiles: ["qa.log"],
        triggeredLines: [
          "- secrets-and-redaction: PASS — clean",
          "- docs-and-harness-sync: PASS — checked",
        ],
        testsLine: "verify-check passed (0 failed, 2 skipped)",
        notChecked: "- none",
      });
      res = verifyEvidenceDetailed(repo.dir);
      expect(res.ok).toBe(false);
      expect(res.reason).toContain("NOT-CHECKED");

      // Disclosed in BOTH TESTS and NOT-CHECKED -> pass
      writeValidProofAndEvidence(repo.dir, {
        tier: "docs",
        skippedTests: 2,
        proofFiles: ["qa.log"],
        triggeredLines: [
          "- secrets-and-redaction: PASS — clean",
          "- docs-and-harness-sync: PASS — checked",
        ],
        testsLine: "verify-check passed (0 failed, 2 skipped)",
        notChecked: "- 2 LIVE_WEB_TOOLS Playwright specs skipped (requires external network)",
      });
      expect(verifyEvidenceDetailed(repo.dir).ok).toBe(true);
    } finally {
      repo.cleanup();
    }
  });

  it("enforces per-layer E2E proof rules (UI >=2 images; multi-layer distinct proofs or markers)", () => {
    const repo = makeTempRepo();
    try {
      // UI edit with only 1 log file -> fail (needs >=2 screenshots)
      writeFileSync(join(repo.dir, "src/App.tsx"), "export const v = 2;\n");
      writeValidProofAndEvidence(repo.dir, { proofFiles: ["qa.log"] });
      let res = verifyEvidenceDetailed(repo.dir);
      expect(res.ok).toBe(false);
      expect(res.reason).toContain("at least 2 distinct screenshot proof images");

      // UI + server edits with only UI screenshots and no server proof/marker -> fail
      mkdirSync(join(repo.dir, "server"), { recursive: true });
      writeFileSync(join(repo.dir, "server/api.ts"), "export const api = 1;\n");
      writeValidProofAndEvidence(repo.dir, {
        proofFiles: ["light.png", "dark.png"],
        proofLineOverride:
          "- `.verify/proof/" +
          computeTreeFingerprint(repo.dir).fp12 +
          "/light.png` — light\n- `.verify/proof/" +
          computeTreeFingerprint(repo.dir).fp12 +
          "/dark.png` — dark",
      });
      res = verifyEvidenceDetailed(repo.dir);
      expect(res.ok).toBe(false);
      expect(res.reason).toContain("layer-specific runtime proof markers");

      // Adding server HTTP log proof -> pass
      writeValidProofAndEvidence(repo.dir, {
        proofFiles: ["light.png", "dark.png", "server-http.log"],
      });
      expect(verifyEvidenceDetailed(repo.dir).ok).toBe(true);
    } finally {
      repo.cleanup();
    }
  });

  it("rejects directory junction symlink proof paths (Windows-safe) and empty proof files", () => {
    const repo = makeTempRepo();
    const outsideDir = mkdtempSync(join(realpathSync.native(tmpdir()), "dikw-vh-out-"));
    try {
      writeFileSync(join(outsideDir, "qa.log"), "outside proof\n");
      writeFileSync(join(repo.dir, "README.md"), "# Updated\n");

      const { snap } = writeValidProofAndEvidence(repo.dir, {
        tier: "docs",
        proofFiles: ["qa.log"],
        triggeredLines: [
          "- secrets-and-redaction: PASS — clean",
          "- docs-and-harness-sync: PASS — checked",
        ],
      });
      // Empty proof file -> fail
      writeFileSync(join(repo.dir, PROOF_DIR_REL, snap.fp12, "qa.log"), "");
      expect(verifyEvidenceDetailed(repo.dir).ok).toBe(false);

      // Directory junction symlink inside proof dir -> fail
      const linkDir = join(repo.dir, PROOF_DIR_REL, snap.fp12, "linked");
      symlinkSync(outsideDir, linkDir, "junction");
      writeValidProofAndEvidence(repo.dir, {
        tier: "docs",
        proofFiles: ["qa.log"],
        triggeredLines: [
          "- secrets-and-redaction: PASS — clean",
          "- docs-and-harness-sync: PASS — checked",
        ],
        proofLineOverride: `- .verify/proof/${snap.fp12}/linked/qa.log — symlinked`,
      });
      expect(verifyEvidenceDetailed(repo.dir).reason).toContain("symlink");
    } finally {
      repo.cleanup();
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});

describe("PreToolUse hook hardening across Antigravity, Codex, and Claude", () => {
  it("blocks gh gate-change self-labeling including subshells and bash -c, while allowing read-only gh api GET", () => {
    const repo = makeTempRepo();
    try {
      for (const cmd of [
        "gh pr edit 42 --add-label gate-change",
        "gh pr edit 42 --add-label=bug,gate-change",
        "gh pr create --title x --label gate-change",
        "gh pr create --title x -l docs,gate-change",
        "(gh pr edit 42 --add-label gate-change)",
        "bash -c 'gh pr edit 42 --add-label gate-change'",
        "gh api repos/o/r/issues/1/labels -f 'labels[]=gate-change'",
        "gh api -X POST repos/o/r/issues/1/labels --raw-field labels=gate-change",
      ]) {
        expect(findGateChangeLabelAttempt(cmd), `should block: ${cmd}`).not.toBeNull();
      }

      // Read-only gh api queries about gate-change MUST be allowed
      for (const safeCmd of [
        "gh api repos/o/r/labels/gate-change",
        "gh api -X GET repos/o/r/issues/1/labels?name=gate-change",
        "gh api --method DELETE repos/o/r/issues/1/labels/gate-change",
      ]) {
        expect(findGateChangeLabelAttempt(safeCmd), `should allow: ${safeCmd}`).toBeNull();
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
      // gate.log must NOT contain command_preview
      expect(readFileSync(join(repo.dir, GATE_LOG_REL), "utf8")).not.toContain("command_preview");
    } finally {
      repo.cleanup();
    }
  });

  it("blocks redirected commits, subshells, brace groups, bash -c commits, and enforces complete tree parity", () => {
    const repo = makeTempRepo();
    try {
      writeFileSync(join(repo.dir, "src/app.ts"), "export const v = 10;\n");

      // Unverified commits wrapped in redirection, subshell, braces, or bash -c MUST all be blocked
      for (const wrapped of [
        'git commit -m "unverified" >/tmp/out.log 2>&1',
        `(cd "${repo.dir}" && git commit -m "unverified")`,
        '{ git commit -m "unverified"; }',
        `bash -c 'git -C "${repo.dir}" commit -m "unverified"'`,
      ]) {
        const dec = evaluateCommitGate(repo.dir, { command: wrapped, sessionId: "wrap-s" });
        expect(dec.allowed, `should block: ${wrapped}`).toBe(false);
      }

      // 3rd+ consecutive block must STILL be denied (no auto-allow escape hatch!)
      const fourth = evaluateCommitGate(repo.dir, {
        command: 'git commit -m "still unverified"',
        sessionId: "wrap-s",
      });
      expect(fourth.allowed).toBe(false);

      // [skip-verify: ...] prose does NOT bypass commit gate
      const proseBypass = evaluateCommitGate(repo.dir, {
        command: 'git commit -m "wip [skip-verify: try bypass]"',
        sessionId: "wrap-s",
      });
      expect(proseBypass.allowed).toBe(false);

      // Explicit Verified-by: none - <reason> trailer DOES bypass
      const explicitBypass = evaluateCommitGate(repo.dir, {
        command: 'git commit -m "wip" -m "Verified-by: none - checkpoint"',
        sessionId: "wrap-s",
      });
      expect(explicitBypass.allowed).toBe(true);

      // Complete tree parity: untracked file omitted by index-only, -a, or git add -u
      repo.git("add", "src/app.ts");
      writeFileSync(join(repo.dir, "src/untracked.ts"), "export const u = 1;\n");
      const { verifiedBy } = writeValidProofAndEvidence(repo.dir);

      expect(
        evaluateCommitGate(repo.dir, {
          command: `git commit -m "feat: x" -m "Verified-by: ${verifiedBy}"`,
        }).allowed,
      ).toBe(false);
      expect(
        evaluateCommitGate(repo.dir, {
          command: `git commit -a -m "feat: x" -m "Verified-by: ${verifiedBy}"`,
        }).allowed,
      ).toBe(false);
      expect(
        evaluateCommitGate(repo.dir, {
          command: `git add -u && git commit -m "feat: x" -m "Verified-by: ${verifiedBy}"`,
        }).allowed,
      ).toBe(false);

      // `git add -A && git commit` includes tracked + untracked -> allowed!
      expect(
        evaluateCommitGate(repo.dir, {
          command: `git add -A && git commit -m "feat: x" -m "Verified-by: ${verifiedBy}"`,
        }).allowed,
      ).toBe(true);

      // Stage untracked too, then test PowerShell `n with windowsShell: null (single dialect!)
      repo.git("add", "src/untracked.ts");
      const psCmd = `git commit -m "feat: ps\`n\`nVerified-by: ${verifiedBy}"`;
      expect(evaluateCommitGate(repo.dir, { command: psCmd, windowsShell: null }).allowed).toBe(
        true,
      );

      // -F resolved relative to git -C dir (NOT callerCwd), Claude heredoc, --trailer, --dry-run
      const callerCwd = mkdtempSync(join(realpathSync.native(tmpdir()), "dikw-vh-caller-"));
      try {
        writeFileSync(
          join(repo.dir, ".verify/commit-msg.txt"),
          `feat: file msg\n\nVerified-by: ${verifiedBy}\n`,
        );
        expect(
          evaluateCommitGate(repo.dir, {
            command: `git -C "${repo.dir}" commit -F .verify/commit-msg.txt`,
            commandCwd: callerCwd,
            client: "claude",
          }).allowed,
        ).toBe(true);
        expect(
          evaluateCommitGate(repo.dir, {
            command: `git commit -m "$(cat <<'EOF'\nfeat: heredoc\n\nVerified-by: ${verifiedBy}\nEOF\n)"`,
          }).allowed,
        ).toBe(true);
        expect(
          evaluateCommitGate(repo.dir, {
            command: `git commit -m "feat: trailer" --trailer "Verified-by: ${verifiedBy}"`,
          }).allowed,
        ).toBe(true);
        expect(
          evaluateCommitGate(repo.dir, { command: "git commit --dry-run --short" }).allowed,
        ).toBe(true);
      } finally {
        rmSync(callerCwd, { recursive: true, force: true });
      }
    } finally {
      repo.cleanup();
    }
  });

  it("isolates cross-repo commits, fails closed in Codex without workdir/cwd/-C, and tags cross-workspace shell mutators", () => {
    const webRepo = makeTempRepo("dikw-vh-web2-");
    const otherRepo = makeTempRepo("dikw-vh-other2-");
    try {
      // Cross-repo commit targeting otherRepo passes straight through with 0 bytes stdout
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

      // Codex without workdir/cwd/-C fails closed
      const cxNoCwd = runHookCli(webRepo.dir, ["codex-pretool"], {
        input: JSON.stringify({
          session_id: "cx-nocwd",
          tool_name: "Bash",
          tool_input: { command: 'git commit -m "unverified"' },
        }),
      });
      expect(cxNoCwd.status).toBe(0);
      expect(JSON.parse(cxNoCwd.stdout).hookSpecificOutput.permissionDecision).toBe("deny");

      // Cross-workspace shell mutator invoked from otherRepo targeting webRepo path sets ran_shell_mutator
      runHookCli(webRepo.dir, ["antigravity-session-start"], {
        input: JSON.stringify({ conversationId: "ag-xmut", cwd: otherRepo.dir }),
      });
      runHookCli(webRepo.dir, ["antigravity-pretool"], {
        input: JSON.stringify({
          conversationId: "ag-xmut",
          cwd: otherRepo.dir,
          toolCall: {
            name: "run_command",
            args: {
              CommandLine: `echo "// changed" >> "${join(webRepo.dir, "src/app.ts")}"`,
              Cwd: otherRepo.dir,
            },
          },
        }),
      });
      writeFileSync(join(webRepo.dir, "src/app.ts"), "export const v = 321;\n");
      const stopRes = runHookCli(webRepo.dir, ["antigravity-stop"], {
        input: JSON.stringify({ conversationId: "ag-xmut", cwd: otherRepo.dir }),
      });
      expect(JSON.parse(stopRes.stdout).decision).toBe("continue");
    } finally {
      webRepo.cleanup();
      otherRepo.cleanup();
    }
  });
});

describe("Stop hook clean tree, Swarm attribution, VERDICT: BLOCKED, and 3-block circuit breaker", () => {
  it("allows clean working tree after commit and reverting pre-existing dirty files", () => {
    const repo = makeTempRepo();
    try {
      runHookCli(repo.dir, ["antigravity-session-start"], {
        input: JSON.stringify({ conversationId: "s-clean", cwd: repo.dir }),
      });
      writeFileSync(join(repo.dir, "src/app.ts"), "export const v = 2;\n");
      repo.git("add", "src/app.ts");
      repo.git("commit", "--quiet", "-m", "feat: commit change");

      const agStop = runHookCli(repo.dir, ["antigravity-stop"], {
        input: JSON.stringify({ conversationId: "s-clean", cwd: repo.dir }),
      });
      expect(JSON.parse(agStop.stdout)).toEqual({ decision: "allow" });

      // Pre-existing dirty file reverted back to HEAD is NOT an unverified edit
      writeFileSync(join(repo.dir, "src/app.ts"), "export const v = 999;\n");
      writeFileSync(join(repo.dir, "README.md"), "# Pre-existing\n");
      runHookCli(repo.dir, ["codex-session-start"], {
        input: JSON.stringify({ session_id: "s-revert", cwd: repo.dir }),
      });
      repo.git("checkout", "--", "src/app.ts");
      const revStop = runHookCli(repo.dir, ["codex-stop"], {
        input: JSON.stringify({ session_id: "s-revert", cwd: repo.dir }),
      });
      expect(revStop.status).toBe(0);
      expect(revStop.stdout).toBe("");
    } finally {
      repo.cleanup();
    }
  });

  it("attributes peer Swarm edits and enforces 3-block circuit breaker + VERDICT: BLOCKED", async () => {
    const repo = makeTempRepo();
    try {
      runHookCli(repo.dir, ["codex-session-start"], {
        input: JSON.stringify({ session_id: "swarm-reader", cwd: repo.dir }),
      });
      await new Promise((r) => setTimeout(r, 15));
      runHookCli(repo.dir, ["antigravity-pretool"], {
        input: JSON.stringify({
          conversationId: "swarm-writer",
          cwd: repo.dir,
          toolCall: { name: "write_file", args: { Path: join(repo.dir, "src/app.ts") } },
        }),
      });
      writeFileSync(join(repo.dir, "src/app.ts"), "export const v = 42;\n");

      // Reader allowed, writer blocked
      expect(
        runHookCli(repo.dir, ["codex-stop"], {
          input: JSON.stringify({ session_id: "swarm-reader", cwd: repo.dir }),
        }).stdout,
      ).toBe("");
      expect(
        JSON.parse(
          runHookCli(repo.dir, ["antigravity-stop"], {
            input: JSON.stringify({ conversationId: "swarm-writer", cwd: repo.dir }),
          }).stdout,
        ).decision,
      ).toBe("continue");

      // Circuit breaker on Claude after 3 blocks
      runHookCli(repo.dir, ["claude-pretool"], {
        input: JSON.stringify({
          session_id: "s-cb",
          cwd: repo.dir,
          tool_name: "Edit",
          tool_input: { file_path: join(repo.dir, "src/app.ts") },
        }),
      });
      writeFileSync(join(repo.dir, "src/app.ts"), "export const v = 43;\n");
      const b1 = JSON.parse(
        runHookCli(repo.dir, ["claude-stop"], {
          input: JSON.stringify({ session_id: "s-cb", cwd: repo.dir, stop_hook_active: false }),
        }).stdout,
      );
      expect(b1.decision).toBe("block");
      expect(b1.hookSpecificOutput).toBeUndefined();
      expect(b1.reason).toContain("(1/3)");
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
      const tripped = runHookCli(repo.dir, ["claude-stop"], {
        input: JSON.stringify({ session_id: "s-cb", cwd: repo.dir, stop_hook_active: true }),
      });
      expect(tripped.stdout).toBe("");
      expect(existsSync(join(repo.dir, NEEDS_HUMAN_REL))).toBe(true);
      // Circuit breaker also writes VERDICT: BLOCKED into .verify/evidence.md
      const evAfterBreaker = readFileSync(join(repo.dir, EVIDENCE_REL), "utf8");
      expect(evAfterBreaker).toContain("VERDICT: BLOCKED");

      // VERDICT: BLOCKED + NEEDS-HUMAN.md containing fp12 allows stop
      const snap = computeTreeFingerprint(repo.dir);
      writeFileSync(
        join(repo.dir, EVIDENCE_REL),
        `VERDICT: BLOCKED\nHEAD-SHA: ${snap.headSha}\nTREE-FINGERPRINT: ${snap.treeFingerprint}\n`,
      );
      writeFileSync(join(repo.dir, NEEDS_HUMAN_REL), `Blocked for ${snap.fp12}\n`);
      expect(
        runHookCli(repo.dir, ["codex-stop"], {
          input: JSON.stringify({ session_id: "s-blocked", cwd: repo.dir }),
        }).stdout,
      ).toBe("");

      // While VERDICT: BLOCKED is recorded, even `Verified-by: none - reason` MUST NOT bypass commit gate!
      const blockedCommit = evaluateCommitGate(repo.dir, {
        command: 'git commit -m "sneaky" -m "Verified-by: none - try bypass blocked"',
        sessionId: "s-blocked",
      });
      expect(blockedCommit.allowed).toBe(false);
      expect(blockedCommit.message).toContain("VERDICT: BLOCKED");
      expect(blockedCommit.message).not.toContain("Verified-by: none");
    } finally {
      repo.cleanup();
    }
  });
});

describe("Stop hook dual-workspace, linked-worktree, and read-only sandbox resilience", () => {
  it("catches unverified dikw-web edits on Stop even when payload.cwd is a foreign repo (dual-workspace)", () => {
    const webRepo = makeTempRepo("dikw-vh-dw-web-");
    const coreRepo = makeTempRepo("dikw-vh-dw-core-");
    try {
      // SessionStart invoked with cwd=coreRepo -> still initializes webRepo baseline!
      const ss = runHookCli(webRepo.dir, ["antigravity-session-start"], {
        input: JSON.stringify({ conversationId: "dw-1", cwd: coreRepo.dir }),
      });
      expect(ss.status).toBe(0);

      // Edit file in webRepo via write_file while cwd=coreRepo
      const pt = runHookCli(webRepo.dir, ["antigravity-pretool"], {
        input: JSON.stringify({
          conversationId: "dw-1",
          cwd: coreRepo.dir,
          toolCall: { name: "write_file", args: { Path: join(webRepo.dir, "src/app.ts") } },
        }),
      });
      expect(pt.status).toBe(0);
      expect(pt.stdout).toBe("");
      writeFileSync(join(webRepo.dir, "src/app.ts"), "export const v = 500;\n");

      // Stop invoked with cwd=coreRepo -> MUST block unverified webRepo edit!
      const st = runHookCli(webRepo.dir, ["antigravity-stop"], {
        input: JSON.stringify({ conversationId: "dw-1", cwd: coreRepo.dir }),
      });
      expect(st.status).toBe(0);
      expect(JSON.parse(st.stdout).decision).toBe("continue");
    } finally {
      webRepo.cleanup();
      coreRepo.cleanup();
    }
  });

  it("checks linked worktree edits on Stop even when payload.cwd is a clean sibling worktree", () => {
    const mainRepo = makeTempRepo("dikw-vh-wt-main-");
    const wtDir = join(realpathSync.native(tmpdir()), `dikw-vh-wt-linked-${Date.now()}`);
    try {
      mainRepo.git("worktree", "add", "--quiet", "-b", "wt-branch", wtDir);
      runHookCli(mainRepo.dir, ["claude-session-start"], {
        input: JSON.stringify({ session_id: "wt-s", cwd: mainRepo.dir }),
      });
      // Edit a file inside linked worktree wtDir
      runHookCli(mainRepo.dir, ["claude-pretool"], {
        input: JSON.stringify({
          session_id: "wt-s",
          cwd: mainRepo.dir,
          tool_name: "Write",
          tool_input: { file_path: join(wtDir, "src/app.ts") },
        }),
      });
      writeFileSync(join(wtDir, "src/app.ts"), "export const v = 888;\n");

      // Stop runs with cwd=mainRepo (clean), MUST still catch dirty wtDir!
      const st = runHookCli(mainRepo.dir, ["claude-stop"], {
        input: JSON.stringify({ session_id: "wt-s", cwd: mainRepo.dir }),
      });
      expect(st.status).toBe(0);
      expect(JSON.parse(st.stdout).decision).toBe("block");
    } finally {
      try {
        mainRepo.git("worktree", "remove", "--force", wtDir);
      } catch {
        rmSync(wtDir, { recursive: true, force: true });
      }
      mainRepo.cleanup();
    }
  });

  it("fails open on Stop when .verify/sessions is unwritable (cross-platform regular file)", () => {
    const repo = makeTempRepo("dikw-vh-ro-");
    try {
      mkdirSync(join(repo.dir, ".verify"), { recursive: true });
      writeFileSync(join(repo.dir, SESSIONS_DIR_REL), "not-a-dir\n");
      writeFileSync(join(repo.dir, "src/app.ts"), "export const v = 123;\n");

      const st = runHookCli(repo.dir, ["codex-stop"], {
        input: JSON.stringify({ session_id: "ro-s", cwd: repo.dir }),
      });
      expect(st.status).toBe(0);
      expect(st.stdout).toBe("");
      expect(st.stderr).toContain("failing open");
    } finally {
      repo.cleanup();
    }
  });
});

describe("Round-2 edge-case hardening", () => {
  it("blocks git add -A && git commit -- <single-file> partial pathspec and git add -u . with untracked files", () => {
    const repo = makeTempRepo("dikw-vh-r2-parity-");
    try {
      writeFileSync(join(repo.dir, "src/app.ts"), "export const v = 2;\n");
      writeFileSync(join(repo.dir, "README.md"), "# Changed\n");
      const { verifiedBy } = writeValidProofAndEvidence(repo.dir, {
        triggeredLines: [
          "- secrets-and-redaction: PASS — clean",
          "- ui-reader-and-routes: PASS — checked",
          "- docs-and-harness-sync: PASS — checked",
        ],
      });

      // git add -A && git commit -- src/app.ts omits README.md -> BLOCKED!
      const partialPathspec = evaluateCommitGate(repo.dir, {
        command: `git add -A && git commit -m "feat: partial" -m "Verified-by: ${verifiedBy}" -- src/app.ts`,
      });
      expect(partialPathspec.allowed).toBe(false);
      expect(partialPathspec.message).toContain("omits verified working-tree changes");

      // git add -u . at repo root omits untracked files -> BLOCKED!
      writeFileSync(join(repo.dir, "src/new-untracked.ts"), "export const n = 1;\n");
      const { verifiedBy: vb2 } = writeValidProofAndEvidence(repo.dir, {
        triggeredLines: [
          "- secrets-and-redaction: PASS — clean",
          "- ui-reader-and-routes: PASS — checked",
          "- docs-and-harness-sync: PASS — checked",
        ],
      });
      const addUDot = evaluateCommitGate(repo.dir, {
        command: `git add -u . && git commit -m "feat: u dot" -m "Verified-by: ${vb2}"`,
      });
      expect(addUDot.allowed).toBe(false);
      expect(addUDot.message).toContain("untracked");
    } finally {
      repo.cleanup();
    }
  });

  it("handles Claude PowerShell tool, narrows gh api comments/GraphQL, and flags mutating npm/vitest args", () => {
    const repo = makeTempRepo("dikw-vh-r2-ps-");
    try {
      writeFileSync(join(repo.dir, "README.md"), "# PS\n");
      repo.git("add", "README.md");
      const { verifiedBy } = writeValidProofAndEvidence(repo.dir, {
        tier: "docs",
        proofFiles: ["qa.log"],
        triggeredLines: [
          "- secrets-and-redaction: PASS — clean",
          "- docs-and-harness-sync: PASS — checked",
        ],
      });

      // Claude PowerShell tool parses PowerShell `n newlines unconditionally
      const psAllowed = runHookCli(repo.dir, ["claude-pretool"], {
        input: JSON.stringify({
          session_id: "cl-ps",
          cwd: repo.dir,
          tool_name: "PowerShell",
          tool_input: { command: `git commit -m "docs: ps\`n\`nVerified-by: ${verifiedBy}"` },
        }),
      });
      expect(psAllowed.status).toBe(0);

      // gh api comments/reviews & GraphQL query allowed; GraphQL mutation blocked
      expect(
        findGateChangeLabelAttempt(
          'gh api repos/o/r/issues/42/comments -f body="Please apply gate-change"',
        ),
      ).toBeNull();
      expect(
        findGateChangeLabelAttempt(
          "gh api graphql -f query='query { repository { label(name: \"gate-change\") { id } } }'",
        ),
      ).toBeNull();
      expect(
        findGateChangeLabelAttempt(
          "gh api graphql -f query='mutation { addLabelsToLabelable(input: { label: \"gate-change\" }) }'",
        ),
      ).not.toBeNull();

      // Mutating `npm run lint -- --fix` and `npx vitest run -u` set ran_shell_mutator -> Stop blocks!
      runHookCli(repo.dir, ["claude-session-start"], {
        input: JSON.stringify({ session_id: "s-mut", cwd: repo.dir }),
      });
      runHookCli(repo.dir, ["claude-pretool"], {
        input: JSON.stringify({
          session_id: "s-mut",
          cwd: repo.dir,
          tool_name: "Bash",
          tool_input: { command: "npm run lint -- --fix" },
        }),
      });
      writeFileSync(join(repo.dir, "src/app.ts"), "export const v = 55;\n");
      const stopMut = runHookCli(repo.dir, ["claude-stop"], {
        input: JSON.stringify({ session_id: "s-mut", cwd: repo.dir }),
      });
      expect(JSON.parse(stopMut.stdout).decision).toBe("block");

      runHookCli(repo.dir, ["claude-session-start"], {
        input: JSON.stringify({ session_id: "s-vit-u", cwd: repo.dir }),
      });
      runHookCli(repo.dir, ["claude-pretool"], {
        input: JSON.stringify({
          session_id: "s-vit-u",
          cwd: repo.dir,
          tool_name: "Bash",
          tool_input: { command: "npx vitest run -u" },
        }),
      });
      writeFileSync(join(repo.dir, "src/app.ts"), "export const v = 56;\n");
      const stopVit = runHookCli(repo.dir, ["claude-stop"], {
        input: JSON.stringify({ session_id: "s-vit-u", cwd: repo.dir }),
      });
      expect(JSON.parse(stopVit.stdout).decision).toBe("block");
    } finally {
      repo.cleanup();
    }
  });

  it("uses net diff vs baseSha, honors stamp base_sha, preserves strengthened checks.json, and allows reviewed test-assertions-removed", () => {
    const repo = makeTempRepo("dikw-vh-r2-net-");
    try {
      // Branch commit touches AGENTS.md, then working tree reverts AGENTS.md to base (absent)
      writeFileSync(join(repo.dir, "AGENTS.md"), "# temp\n");
      repo.git("add", "AGENTS.md");
      repo.git("commit", "--quiet", "-m", "temp touch AGENTS");
      rmSync(join(repo.dir, "AGENTS.md"));
      const netReport = evaluateTriggers(repo.dir, { explicitBase: repo.baseSha });
      expect(netReport.gateTouchedPaths).toEqual([]);

      // Strengthened working-tree check/why text is preserved by loadChecksConfig
      writeFileSync(
        join(repo.dir, ".harness/verify/checks.json"),
        JSON.stringify({
          checks: [
            {
              id: "secrets-and-redaction",
              when: ["**"],
              check: "Verify no secrets leaked and check new token header",
              why: "New tighter reason",
            },
          ],
        }),
      );
      const { specs } = loadChecksConfig(repo.dir, repo.baseSha);
      const sec = specs.find((s) => s.id === "secrets-and-redaction");
      expect(sec.check).toBe("Verify no secrets leaked and check new token header");
      expect(sec.why).toContain("Prevents secret leaks");
      expect(sec.why).toContain("New tighter reason");
      repo.git("checkout", "--", ".harness/verify/checks.json");

      // Reviewed test-assertions-removed passes with --allow-gate-change, while .only NEVER passes
      writeFileSync(
        join(repo.dir, "src/app.test.ts"),
        'import { it, expect } from "vitest";\nit("works", () => {\n  expect(1).toBe(1);\n});\n',
      );
      expect(runHookCli(repo.dir, ["triggers", "--base", repo.baseSha]).status).toBe(1);
      expect(
        runHookCli(repo.dir, ["triggers", "--base", repo.baseSha, "--allow-gate-change"]).status,
      ).toBe(0);

      // Stacked-branch stamp base_sha mismatch fails evidence-check
      const headSha = repo.git("rev-parse", "HEAD").trim();
      writeValidProofAndEvidence(repo.dir, {
        allowGateChange: true,
        gateChange: "Reorganized assertions across test files",
        proofFiles: ["qa.log"],
        triggeredLines: [
          "- secrets-and-redaction: PASS — clean",
          "- ui-reader-and-routes: PASS — checked",
          "- gate-machinery: PASS — reviewed test reorganization",
        ],
      });
      // Default baseSha === headSha, so passing explicitBase=repo.baseSha (different SHA) fails!
      const mismatchBase = verifyEvidenceDetailed(repo.dir, { explicitBase: repo.baseSha });
      expect(mismatchBase.ok).toBe(false);
      expect(mismatchBase.reason).toContain("does not match verification stamp base_sha");
      // Matching base_sha succeeds!
      writeStamp(repo.dir, {
        tier: "full",
        allowGateChange: true,
        baseSha: repo.baseSha,
        stages: REQUIRED_STAGES.full,
      });
      expect(verifyEvidenceDetailed(repo.dir, { explicitBase: repo.baseSha }).ok).toBe(true);
      expect(headSha).not.toBe(repo.baseSha);
    } finally {
      repo.cleanup();
    }
  });

  it("enforces exact skip count match, deduplicates UI proof paths, excludes non-runtime files, and blocks symlinked .verify", () => {
    const repo = makeTempRepo("dikw-vh-r2-ev-");
    const outsideDir = mkdtempSync(join(realpathSync.native(tmpdir()), "dikw-vh-r2-out-"));
    try {
      // packages/web-ui/README.md qualifies as docs-only AND does not demand UI screenshots
      expect(isDocsOnlyDiff(["packages/web-ui/README.md"])).toBe(true);
      mkdirSync(join(repo.dir, "packages/web-ui"), { recursive: true });
      writeFileSync(join(repo.dir, "packages/web-ui/README.md"), "# UI pkg\n");
      writeValidProofAndEvidence(repo.dir, {
        tier: "docs",
        proofFiles: ["qa.log"],
        triggeredLines: ["- secrets-and-redaction: PASS — clean"],
      });
      expect(verifyEvidenceDetailed(repo.dir).ok).toBe(true);

      // Duplicate normalized UI screenshot paths (`.verify/...` + `./.verify/...`) count as 1, not 2!
      writeFileSync(join(repo.dir, "src/App.tsx"), "export const v = 99;\n");
      const snap = computeTreeFingerprint(repo.dir);
      writeValidProofAndEvidence(repo.dir, {
        proofFiles: ["light.png"],
        proofLineOverride:
          `- \`.verify/proof/${snap.fp12}/light.png\` — light\n` +
          `- \`./.verify/proof/${snap.fp12}/light.png\` — duplicate`,
      });
      const dupRes = verifyEvidenceDetailed(repo.dir);
      expect(dupRes.ok).toBe(false);
      expect(dupRes.reason).toContain("at least 2 distinct screenshot proof images");

      // Exact skip count match: stamp=2, TESTS says 1 skipped -> fail!
      writeValidProofAndEvidence(repo.dir, {
        skippedTests: 2,
        testsLine: "verify-check passed (0 failed, 1 skipped)",
        notChecked: "- 2 live tests skipped",
      });
      const skipMismatch = verifyEvidenceDetailed(repo.dir);
      expect(skipMismatch.ok).toBe(false);
      expect(skipMismatch.reason).toContain("accurately report 2 skipped");

      // Symlinked/junction `.verify` directory rejected by writeStamp and revokeStamp
      rmSync(join(repo.dir, ".verify"), { recursive: true, force: true });
      symlinkSync(outsideDir, join(repo.dir, ".verify"), "junction");
      expect(() => writeStamp(repo.dir, { tier: "full" })).toThrow("symlinked verify path");
      expect(() => revokeStamp(repo.dir)).toThrow("symlinked verify path");
    } finally {
      repo.cleanup();
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});

describe("Round-3 security & correctness hardening", () => {
  it("Item 2: Codex PreToolUse fails closed when only payload.cwd is present (requires workdir or git -C)", () => {
    const repo = makeTempRepo("dikw-vh-r3-codex-");
    try {
      writeFileSync(join(repo.dir, "README.md"), "codex edit\n");
      const snap = computeTreeFingerprint(repo.dir);
      writeValidProofAndEvidence(repo.dir, {
        tier: "docs",
        proofFiles: ["qa.log"],
        triggeredLines: [
          "- secrets-and-redaction: PASS — clean",
          "- docs-and-harness-sync: PASS — ok",
        ],
      });
      repo.git("add", "README.md");

      // Codex with ONLY payload.cwd (no tool_input.workdir, no git -C) -> MUST deny
      const denyRes = runHookCli(repo.dir, ["codex-pretool"], {
        input: JSON.stringify({
          session_id: "codex-r3",
          cwd: repo.dir,
          tool_name: "exec_command",
          tool_input: {
            cmd: `git commit -m "docs: test" -m "Verified-by: verify-check(full)+triggers,fp:${snap.fp12}"`,
          },
        }),
      });
      expect(denyRes.status).toBe(0);
      const denyPayload = JSON.parse(denyRes.stdout.trim());
      expect(denyPayload.hookSpecificOutput.permissionDecision).toBe("deny");
      expect(denyPayload.hookSpecificOutput.permissionDecisionReason).toContain("git -C");

      // Codex with explicit `git -C <repo>` -> allowed
      const allowRes = runHookCli(repo.dir, ["codex-pretool"], {
        input: JSON.stringify({
          session_id: "codex-r3",
          cwd: repo.dir,
          tool_name: "exec_command",
          tool_input: {
            cmd: `git -C "${repo.dir}" commit -m "docs: test" -m "Verified-by: verify-check(full)+triggers,fp:${snap.fp12}"`,
          },
        }),
      });
      expect(allowRes.status).toBe(0);
      expect(allowRes.stdout.trim()).toBe("");
    } finally {
      repo.cleanup();
    }
  });

  it("Item 3: rejects --pathspec-from-file and --include commits whose tree cannot be statically verified", () => {
    const repo = makeTempRepo("dikw-vh-r3-pathspec-");
    try {
      writeFileSync(join(repo.dir, "README.md"), "changed\n");
      writeFileSync(join(repo.dir, "paths.txt"), "README.md\n");
      repo.git("add", "README.md", "paths.txt");
      const snap = computeTreeFingerprint(repo.dir);
      writeValidProofAndEvidence(repo.dir, {
        tier: "full",
        proofFiles: ["qa.log"],
        triggeredLines: [
          "- secrets-and-redaction: PASS — clean",
          "- docs-and-harness-sync: PASS — ok",
        ],
      });

      const resEq = evaluateCommitGate(repo.dir, {
        command: `git commit --pathspec-from-file=paths.txt -m "test" -m "Verified-by: verify-check(full)+triggers,fp:${snap.fp12}"`,
        commandCwd: repo.dir,
        sessionId: "pathspec-r3-1",
        client: "claude",
      });
      expect(resEq.allowed).toBe(false);
      expect(resEq.message).toContain("cannot be statically verified");

      const resSpace = evaluateCommitGate(repo.dir, {
        command: `git commit --pathspec-from-file paths.txt -m "test" -m "Verified-by: verify-check(full)+triggers,fp:${snap.fp12}"`,
        commandCwd: repo.dir,
        sessionId: "pathspec-r3-2",
        client: "claude",
      });
      expect(resSpace.allowed).toBe(false);
      expect(resSpace.message).toContain("cannot be statically verified");

      const resInclude = evaluateCommitGate(repo.dir, {
        command: `git commit -i README.md -m "test" -m "Verified-by: verify-check(full)+triggers,fp:${snap.fp12}"`,
        commandCwd: repo.dir,
        sessionId: "pathspec-r3-3",
        client: "claude",
      });
      expect(resInclude.allowed).toBe(false);
      expect(resInclude.message).toContain("cannot be statically verified");
    } finally {
      repo.cleanup();
    }
  });

  it("Item 4: blocks unexplained clean HEAD advancement on Stop and allows verified/approved commits", () => {
    const repo = makeTempRepo("dikw-vh-r3-head-");
    try {
      // Verify computeCommitFp12 reproduces a deterministic single-parent fixture commit bit-for-bit
      // without depending on live repo history (which is shallow in CI).
      const parentSha = repo.git("rev-parse", "HEAD").trim();
      const body = "deterministic fixture content\n";
      writeFileSync(join(repo.dir, "README.md"), body);
      const expectedFileHash = createHash("sha256").update(body, "utf8").digest("hex");
      const expectedFp12 = createHash("sha256")
        .update(`${parentSha}\nREADME.md\0FILE:${expectedFileHash}\n`, "utf8")
        .digest("hex")
        .slice(0, 12);
      const preCommitSnap = computeTreeFingerprint(repo.dir);
      expect(preCommitSnap.fp12).toBe(expectedFp12);
      repo.git("add", "README.md");
      repo.git("commit", "--quiet", "-m", "deterministic fixture commit");
      const fixtureCommitSha = repo.git("rev-parse", "HEAD").trim();
      expect(computeCommitFp12(repo.dir, fixtureCommitSha)).toBe(expectedFp12);

      // Start session baseline
      expect(
        runHookCli(repo.dir, ["claude-session-start"], {
          input: JSON.stringify({ session_id: "s-head", cwd: repo.dir }),
        }).status,
      ).toBe(0);

      // Simulate mutator activity + unverified commit advancing HEAD behind PreToolUse's back
      runHookCli(repo.dir, ["claude-pretool"], {
        input: JSON.stringify({
          session_id: "s-head",
          cwd: repo.dir,
          tool_name: "Write",
          tool_input: { file_path: join(repo.dir, "README.md") },
        }),
      });
      writeFileSync(join(repo.dir, "README.md"), "unverified commit\n");
      repo.git("add", "README.md");
      repo.git("commit", "--quiet", "-m", "sneaky commit without Verified-by");

      const stopBlocked = runHookCli(repo.dir, ["claude-stop"], {
        input: JSON.stringify({ session_id: "s-head", cwd: repo.dir }),
      });
      expect(stopBlocked.status).toBe(0);
      const blockedJson = JSON.parse(stopBlocked.stdout.trim());
      expect(blockedJson.decision).toBe("block");
      expect(blockedJson.reason).toContain("HEAD advanced");

      // Amend HEAD with matching Verified-by fp12 -> Stop now allows and refreshes baseline!
      const headSha = repo.git("rev-parse", "HEAD").trim();
      const realFp12 = computeCommitFp12(repo.dir, headSha);
      expect(realFp12).toMatch(/^[0-9a-f]{12}$/);
      repo.git(
        "commit",
        "--quiet",
        "--amend",
        "-m",
        "verified commit",
        "-m",
        `Verified-by: verify-check(docs)+triggers,fp:${realFp12}`,
      );

      const stopAllowed = runHookCli(repo.dir, ["claude-stop"], {
        input: JSON.stringify({ session_id: "s-head", cwd: repo.dir }),
      });
      expect(stopAllowed.status).toBe(0);
      expect(stopAllowed.stdout.trim()).toBe("");
    } finally {
      repo.cleanup();
    }
  });

  it("Item 5 & 6: enforces single-layer server/core E2E markers and exports aligned runtime patterns", () => {
    // Item 6 pattern checks
    expect(
      RUNTIME_UI_PATTERNS.some((p) => matchesGlob("packages/web-ui/styles/reader.css", p)),
    ).toBe(true);
    expect(RUNTIME_UI_PATTERNS.some((p) => matchesGlob("packages/web-ui/package.json", p))).toBe(
      false,
    );
    expect(RUNTIME_CORE_PATTERNS.some((p) => matchesGlob("src/pages/GraphPage.tsx", p))).toBe(true);
    expect(
      RUNTIME_CORE_PATTERNS.some((p) =>
        matchesGlob("packages/web-server/src/auth/coreProxy.ts", p),
      ),
    ).toBe(true);
    expect(
      RUNTIME_CORE_PATTERNS.some((p) =>
        matchesGlob("packages/web-ui/src/reader/markdown-runtime.ts", p),
      ),
    ).toBe(true);

    // Item 5: single-layer server-only diff
    const serverRepo = makeTempRepo("dikw-vh-r3-srv-");
    try {
      mkdirSync(join(serverRepo.dir, "server"), { recursive: true });
      writeFileSync(join(serverRepo.dir, "server/api.ts"), "export const x = 1;\n");
      writeValidProofAndEvidence(serverRepo.dir, {
        proofFiles: ["unit.log"],
        triggeredLines: ["- secrets-and-redaction: PASS — clean"],
        proofLineOverride: `- \`.verify/proof/${computeTreeFingerprint(serverRepo.dir).fp12}/unit.log\` — generic unit output`,
      });
      const failSrv = verifyEvidenceDetailed(serverRepo.dir);
      expect(failSrv.ok).toBe(false);
      expect(failSrv.reason).toContain("missing: server");

      writeValidProofAndEvidence(serverRepo.dir, {
        proofFiles: ["unit.log"],
        triggeredLines: ["- secrets-and-redaction: PASS — clean"],
        proofLineOverride: `- \`.verify/proof/${computeTreeFingerprint(serverRepo.dir).fp12}/unit.log\` — curl http://127.0.0.1:4173/agent/health 200 OK`,
      });
      expect(verifyEvidenceDetailed(serverRepo.dir).ok).toBe(true);
    } finally {
      serverRepo.cleanup();
    }

    // Item 5: single-layer core-only diff
    const coreRepo = makeTempRepo("dikw-vh-r3-core-");
    try {
      mkdirSync(join(coreRepo.dir, "docs"), { recursive: true });
      writeFileSync(join(coreRepo.dir, "docs/core-contract.md"), "# Core contract\n");
      writeValidProofAndEvidence(coreRepo.dir, {
        tier: "docs",
        proofFiles: ["unit.log"],
        triggeredLines: [
          "- secrets-and-redaction: PASS — clean",
          "- docs-and-harness-sync: PASS — ok",
        ],
        proofLineOverride: `- \`.verify/proof/${computeTreeFingerprint(coreRepo.dir).fp12}/unit.log\` — generic core note`,
      });
      const failCore = verifyEvidenceDetailed(coreRepo.dir);
      expect(failCore.ok).toBe(false);
      expect(failCore.reason).toContain("missing: core");

      writeValidProofAndEvidence(coreRepo.dir, {
        tier: "docs",
        proofFiles: ["unit.log"],
        triggeredLines: [
          "- secrets-and-redaction: PASS — clean",
          "- docs-and-harness-sync: PASS — ok",
        ],
        proofLineOverride: `- \`.verify/proof/${computeTreeFingerprint(coreRepo.dir).fp12}/unit.log\` — smoke:core GET /v1/health passed`,
      });
      expect(verifyEvidenceDetailed(coreRepo.dir).ok).toBe(true);
    } finally {
      coreRepo.cleanup();
    }
  });

  it("Item 7: detects unhooked MCP edits on Stop in claude sessions with a baseline", () => {
    const repo = makeTempRepo("dikw-vh-r3-mcp-");
    try {
      expect(
        runHookCli(repo.dir, ["claude-session-start"], {
          input: JSON.stringify({ session_id: "s-mcp", cwd: repo.dir }),
        }).status,
      ).toBe(0);

      // Edit file directly without firing any Edit/Write/Bash PreToolUse hook
      writeFileSync(join(repo.dir, "README.md"), "edited via unhooked MCP tool\n");

      const stopRes = runHookCli(repo.dir, ["claude-stop"], {
        input: JSON.stringify({ session_id: "s-mcp", cwd: repo.dir }),
      });
      expect(stopRes.status).toBe(0);
      const parsed = JSON.parse(stopRes.stdout.trim());
      expect(parsed.decision).toBe("block");
      expect(parsed.reason).toContain("README.md");
    } finally {
      repo.cleanup();
    }
  });

  it("Item 9, 10 & 11: template literals in test skips, unstaged test move pairing, and strict git index errors", () => {
    const repo = makeTempRepo("dikw-vh-r3-tests-");
    try {
      // Item 9: multi-line template literal containing it.only is NOT flagged
      writeFileSync(
        join(repo.dir, "src/template.test.ts"),
        'const sample = `\n  it.only("fixture", () => {});\n`;\nit("real", () => {\n  expect(sample).toContain("only");\n});\n',
      );
      const tplRes = scanTestIntegrity(repo.dir, repo.baseSha, ["src/template.test.ts"]);
      expect(tplRes.violations).toEqual([]);

      // Item 10: unstaged move of src/app.test.ts -> src/moved.test.ts pairs cleanly
      rmSync(join(repo.dir, "src/app.test.ts"));
      writeFileSync(
        join(repo.dir, "src/moved.test.ts"),
        'import { it, expect } from "vitest";\nit("works", () => {\n  expect(1).toBe(1);\n  expect(2).toBe(2);\n});\n',
      );
      const moveOk = scanTestIntegrity(repo.dir, repo.baseSha, [
        "src/app.test.ts",
        "src/moved.test.ts",
      ]);
      expect(moveOk.violations).toEqual([]);

      // Weakening assertion during unstaged move IS flagged
      writeFileSync(
        join(repo.dir, "src/moved.test.ts"),
        'import { it, expect } from "vitest";\nit("works", () => {\n  expect(1).toBe(1);\n});\n',
      );
      const moveWeak = scanTestIntegrity(repo.dir, repo.baseSha, [
        "src/app.test.ts",
        "src/moved.test.ts",
      ]);
      expect(moveWeak.violations.some((v) => v.kind.includes("test-assertions-removed"))).toBe(
        true,
      );

      // Item 11: corrupt .git/index throws in computeTreeDigests and collectChangedPaths
      writeFileSync(join(repo.dir, ".git/index"), "corrupt-index-bytes");
      expect(() => computeTreeDigests(repo.dir)).toThrow();
      expect(() => collectChangedPaths(repo.dir, repo.baseSha)).toThrow();
    } finally {
      repo.cleanup();
    }
  });

  it("Item 12 & 13: gh api body/comment mentions allowed, label mutations blocked, and memoized repo resolution", () => {
    // Allowed comment/review edits and non-label PR/issue PATCH fields
    expect(
      findGateChangeLabelAttempt(
        'gh api -X PATCH repos/o/r/issues/comments/99 -f body="Please apply gate-change"',
      ),
    ).toBeNull();
    expect(
      findGateChangeLabelAttempt(
        'gh api -X PUT repos/o/r/pulls/42/reviews/7 -f body="Needs gate-change label"',
      ),
    ).toBeNull();
    expect(
      findGateChangeLabelAttempt(
        'gh api -X PATCH repos/o/r/pulls/42 -f body="Mentions gate-change" -f title="Update"',
      ),
    ).toBeNull();

    // Still blocked: labels fields, /labels endpoint, --input, and GraphQL mutations
    expect(
      findGateChangeLabelAttempt("gh api -X PATCH repos/o/r/issues/42 -f labels[]=gate-change"),
    ).not.toBeNull();
    expect(
      findGateChangeLabelAttempt(
        "gh api -X PATCH repos/o/r/issues/42 -F labels='[\"gate-change\"]'",
      ),
    ).not.toBeNull();
    expect(
      findGateChangeLabelAttempt("gh api -X PATCH repos/o/r/issues/42 --input gate-change.json"),
    ).not.toBeNull();
    expect(
      findGateChangeLabelAttempt("gh api repos/o/r/issues/42/labels -f labels[]=gate-change"),
    ).not.toBeNull();

    // Item 13: cache reset + repeated resolution works consistently
    const curRepoDir = resolve(".");
    clearRepoResolutionCache();
    const fam1 = sameRepoFamily(curRepoDir, curRepoDir);
    const fam2 = sameRepoFamily(curRepoDir, curRepoDir);
    expect(fam1).toBeTruthy();
    expect(fam2).toBe(fam1);
  });

  it("Item 14: reports partial circuit-breaker escalation write failures accurately", () => {
    const repo = makeTempRepo("dikw-vh-r3-breaker-");
    try {
      expect(
        runHookCli(repo.dir, ["claude-session-start"], {
          input: JSON.stringify({ session_id: "s-brk", cwd: repo.dir }),
        }).status,
      ).toBe(0);
      writeFileSync(join(repo.dir, "README.md"), "trigger breaker\n");

      // Trip the 3 blocks first
      for (let i = 0; i < 3; i += 1) {
        const res = runHookCli(repo.dir, ["claude-stop"], {
          input: JSON.stringify({ session_id: "s-brk", cwd: repo.dir, stop_hook_active: true }),
        });
        expect(JSON.parse(res.stdout.trim()).decision).toBe("block");
      }

      // Make `.verify/evidence.md` unwritable by placing a directory at that path
      mkdirSync(join(repo.dir, EVIDENCE_REL), { recursive: true });

      const tripRes = runHookCli(repo.dir, ["claude-stop"], {
        input: JSON.stringify({ session_id: "s-brk", cwd: repo.dir, stop_hook_active: true }),
      });
      expect(tripRes.status).toBe(0);
      expect(tripRes.stdout.trim()).toBe("");
      expect(tripRes.stderr).toContain("FAILED to save .verify/evidence.md");
      const logLines = readFileSync(join(repo.dir, GATE_LOG_REL), "utf8")
        .trim()
        .split(/\r?\n/)
        .map((l) => JSON.parse(l));
      const last = logLines.at(-1);
      expect(last.event).toBe("stop-circuit-breaker-write-failed");
      expect(last.needs_human_saved).toBe(true);
      expect(last.blocked_evidence_saved).toBe(false);
    } finally {
      repo.cleanup();
    }
  });
});

describe("PR #287 Round 2 hardening (multi-layer, theme, amend, Stop HEAD & CRLF)", () => {
  it("accumulates ALL runtime layers for overlapping Core+UI files and requires distinct light+dark screenshots", () => {
    const repo = makeTempRepo("dikw-vh-r2-layers-");
    try {
      mkdirSync(join(repo.dir, "src/pages"), { recursive: true });
      writeFileSync(
        join(repo.dir, "src/pages/GraphPage.tsx"),
        "export const GraphPage = () => null;\n",
      );
      const snap = computeTreeFingerprint(repo.dir);

      // Core-only proof WITHOUT UI screenshots MUST fail for GraphPage.tsx (Codex P2 / CodeRabbit #11)
      writeValidProofAndEvidence(repo.dir, {
        proofFiles: ["core-smoke.log"],
        proofLineOverride: `- \`.verify/proof/${snap.fp12}/core-smoke.log\` — ran smoke:core against live dikw-core /v1`,
      });
      const coreOnlyRes = verifyEvidenceDetailed(repo.dir);
      expect(coreOnlyRes.ok).toBe(false);
      expect(coreOnlyRes.reason).toContain("light and dark");

      // Two light-only screenshots MUST also fail (CodeRabbit minor: distinct light + dark)
      writeValidProofAndEvidence(repo.dir, {
        proofFiles: ["light-desktop.png", "light-mobile.png", "core-smoke.log"],
        proofLineOverride:
          `- \`.verify/proof/${snap.fp12}/light-desktop.png\` — light mode desktop\n` +
          `- \`.verify/proof/${snap.fp12}/light-mobile.png\` — light mode mobile\n` +
          `- \`.verify/proof/${snap.fp12}/core-smoke.log\` — smoke:core /v1 live verification`,
      });
      const twoLightRes = verifyEvidenceDetailed(repo.dir);
      expect(twoLightRes.ok).toBe(false);
      expect(twoLightRes.reason).toContain("light and dark");

      // Distinct light + dark screenshots WITHOUT Core marker MUST fail
      writeValidProofAndEvidence(repo.dir, {
        proofFiles: ["light.png", "dark.png"],
        proofLineOverride:
          `- \`.verify/proof/${snap.fp12}/light.png\` — light mode\n` +
          `- \`.verify/proof/${snap.fp12}/dark.png\` — dark mode`,
      });
      const uiOnlyRes = verifyEvidenceDetailed(repo.dir);
      expect(uiOnlyRes.ok).toBe(false);
      expect(uiOnlyRes.reason).toContain("core");

      // Combined description citing 2 neutral-named screenshots with both words ("light captured; dark pending")
      // MUST NOT treat both images as covering both themes!
      writeValidProofAndEvidence(repo.dir, {
        proofFiles: ["shot-a.png", "shot-b.png", "core-smoke.log"],
        proofLineOverride:
          `- \`.verify/proof/${snap.fp12}/shot-a.png\`, \`.verify/proof/${snap.fp12}/shot-b.png\` — light screenshots captured; dark capture pending\n` +
          `- \`.verify/proof/${snap.fp12}/core-smoke.log\` — smoke:core against live dikw-core /v1`,
      });
      const ambiguousThemeRes = verifyEvidenceDetailed(repo.dir);
      expect(ambiguousThemeRes.ok).toBe(false);
      expect(ambiguousThemeRes.reason).toContain("light and dark");

      // Explicit per-image clause labeling on one line (`a.png (light), b.png (dark)`) passes!
      writeValidProofAndEvidence(repo.dir, {
        proofFiles: ["shot-a.png", "shot-b.png", "core-smoke.log"],
        proofLineOverride:
          `- \`.verify/proof/${snap.fp12}/shot-a.png\` (light), \`.verify/proof/${snap.fp12}/shot-b.png\` (dark)\n` +
          `- \`.verify/proof/${snap.fp12}/core-smoke.log\` — smoke:core against live dikw-core /v1`,
      });
      expect(verifyEvidenceDetailed(repo.dir).ok).toBe(true);

      // Distinct light + dark screenshots + Core proof passes!
      writeValidProofAndEvidence(repo.dir, {
        proofFiles: ["light.png", "dark.png", "core-smoke.log"],
        proofLineOverride:
          `- \`.verify/proof/${snap.fp12}/light.png\` — light mode\n` +
          `- \`.verify/proof/${snap.fp12}/dark.png\` — dark mode\n` +
          `- \`.verify/proof/${snap.fp12}/core-smoke.log\` — smoke:core against live dikw-core /v1`,
      });
      expect(verifyEvidenceDetailed(repo.dir).ok).toBe(true);
    } finally {
      repo.cleanup();
    }
  });

  it("rejects git commit --amend with a HEAD-based fingerprint and rejects malformed .harness/manifest.json", () => {
    const repo = makeTempRepo("dikw-vh-r2-amend-");
    try {
      writeFileSync(join(repo.dir, "README.md"), "# Updated\n");
      repo.git("add", "README.md");
      const snap = computeTreeFingerprint(repo.dir);
      writeValidProofAndEvidence(repo.dir, {
        tier: "docs",
        triggeredLines: [
          "- secrets-and-redaction: PASS — checked",
          "- docs-and-harness-sync: PASS — checked",
        ],
        proofFiles: ["cli.log"],
        proofLineOverride: `- \`.verify/proof/${snap.fp12}/cli.log\` — verified docs`,
      });

      const amendRes = evaluateCommitGate(repo.dir, {
        command: `git commit --amend -m "amend" -m "Verified-by: verify-check(full)+triggers,fp:${snap.fp12}"`,
        commandCwd: repo.dir,
        sessionId: "s-amend",
        client: "claude",
      });
      expect(amendRes.allowed).toBe(false);
      expect(amendRes.message).toContain("--amend");

      // Malformed `.harness/manifest.json` must fail evidence validation
      writeFileSync(join(repo.dir, ".harness/manifest.json"), "{ invalid json");
      const badManifest = verifyEvidenceDetailed(repo.dir);
      expect(badManifest.ok).toBe(false);
      expect(badManifest.reason).toContain(".harness/manifest.json");
    } finally {
      repo.cleanup();
    }
  });

  it("verifies resulting HEAD commit on Stop (not parent-only approval), checks HEAD advance with dirty files, and blocks unattributed edits despite peer shell mutator", async () => {
    const repo = makeTempRepo("dikw-vh-r2-stop-");
    try {
      // (a) PreToolUse approves a commit on parent P, commit aborts, unverified commit lands on P -> Stop MUST block!
      expect(
        runHookCli(repo.dir, ["claude-session-start"], {
          input: JSON.stringify({ session_id: "s-abort", cwd: repo.dir }),
        }).status,
      ).toBe(0);
      writeFileSync(join(repo.dir, "README.md"), "verified change\n");
      repo.git("add", "README.md");
      const snap = computeTreeFingerprint(repo.dir);
      writeValidProofAndEvidence(repo.dir, {
        tier: "docs",
        triggeredLines: [
          "- secrets-and-redaction: PASS — checked",
          "- docs-and-harness-sync: PASS — checked",
        ],
        proofFiles: ["cli.log"],
        proofLineOverride: `- \`.verify/proof/${snap.fp12}/cli.log\` — verified`,
      });
      const approved = evaluateCommitGate(repo.dir, {
        command: `git commit -m "ok" -m "Verified-by: verify-check(full)+triggers,fp:${snap.fp12}"`,
        commandCwd: repo.dir,
        sessionId: "s-abort",
        client: "claude",
      });
      expect(approved.allowed).toBe(true);
      // Suppose the approved commit aborted and an unhooked unverified commit landed on the same parent:
      repo.git("commit", "--quiet", "-m", "sneaky commit without trailer");
      const stopAfterAbort = JSON.parse(
        runHookCli(repo.dir, ["claude-stop"], {
          input: JSON.stringify({ session_id: "s-abort", cwd: repo.dir }),
        }).stdout.trim(),
      );
      expect(stopAfterAbort.decision).toBe("block");
      expect(stopAfterAbort.reason).toContain("HEAD advanced");

      // (b) Dirty-tree Stop branch MUST still catch unverified HEAD advance when unrelated dirty file stays unchanged
      writeFileSync(join(repo.dir, "unrelated-dirty.txt"), "preexisting dirty\n");
      expect(
        runHookCli(repo.dir, ["claude-session-start"], {
          input: JSON.stringify({ session_id: "s-dirty-head", cwd: repo.dir }),
        }).status,
      ).toBe(0);
      runHookCli(repo.dir, ["claude-pretool"], {
        input: JSON.stringify({
          session_id: "s-dirty-head",
          cwd: repo.dir,
          tool_name: "Write",
          tool_input: { file_path: join(repo.dir, "README.md") },
        }),
      });
      writeFileSync(join(repo.dir, "README.md"), "committed while dirty file remains\n");
      repo.git("add", "README.md");
      repo.git("commit", "--quiet", "-m", "unverified commit with dirty tree");
      const stopDirtyHead = JSON.parse(
        runHookCli(repo.dir, ["claude-stop"], {
          input: JSON.stringify({ session_id: "s-dirty-head", cwd: repo.dir }),
        }).stdout.trim(),
      );
      expect(stopDirtyHead.decision).toBe("block");
      expect(stopDirtyHead.reason).toContain("HEAD advanced");

      // (c) Peer session's `ran_shell_mutator` MUST NOT wipe unattributed edits in another session's effectiveDelta
      rmSync(join(repo.dir, "unrelated-dirty.txt"), { force: true });
      expect(
        runHookCli(repo.dir, ["claude-session-start"], {
          input: JSON.stringify({ session_id: "s-unhooked", cwd: repo.dir }),
        }).status,
      ).toBe(0);
      await new Promise((r) => setTimeout(r, 15));
      // Peer runs a shell mutator (without path-level attribution for src/app.ts)
      runHookCli(repo.dir, ["claude-pretool"], {
        input: JSON.stringify({
          session_id: "s-peer-shell",
          cwd: repo.dir,
          tool_name: "Bash",
          tool_input: { command: "npm run lint -- --fix" },
        }),
      });
      // Unhooked edit changes src/app.ts
      writeFileSync(join(repo.dir, "src/app.ts"), "export const v = 999;\n");
      const stopUnhooked = JSON.parse(
        runHookCli(repo.dir, ["claude-stop"], {
          input: JSON.stringify({ session_id: "s-unhooked", cwd: repo.dir }),
        }).stdout.trim(),
      );
      expect(stopUnhooked.decision).toBe("block");
      expect(stopUnhooked.reason).toContain("src/app.ts");

      // (d) Peer session touched `src/app.ts` with version v1; reader allows v1,
      //     but a later unverified edit v2 to `src/app.ts` MUST NOT be excluded by peer path alone!
      repo.git("checkout", "--", "src/app.ts");
      expect(
        runHookCli(repo.dir, ["claude-session-start"], {
          input: JSON.stringify({ session_id: "s-digest-self", cwd: repo.dir }),
        }).status,
      ).toBe(0);
      await new Promise((r) => setTimeout(r, 15));
      const peerContent = "export const v = 101;\n";
      runHookCli(repo.dir, ["claude-pretool"], {
        input: JSON.stringify({
          session_id: "s-digest-peer",
          cwd: repo.dir,
          tool_name: "Write",
          tool_input: { file_path: join(repo.dir, "src/app.ts"), content: peerContent },
        }),
      });
      writeFileSync(join(repo.dir, "src/app.ts"), peerContent);
      // Matching peer version v1 -> allowed for unrelated session
      expect(
        runHookCli(repo.dir, ["claude-stop"], {
          input: JSON.stringify({ session_id: "s-digest-self", cwd: repo.dir }),
        }).stdout.trim(),
      ).toBe("");
      // Now a different unverified edit v2 lands on `src/app.ts` -> Stop MUST block (not exclude by path name)
      writeFileSync(join(repo.dir, "src/app.ts"), "export const v = 202;\n");
      const stopDiffFromPeer = JSON.parse(
        runHookCli(repo.dir, ["claude-stop"], {
          input: JSON.stringify({ session_id: "s-digest-self", cwd: repo.dir }),
        }).stdout.trim(),
      );
      expect(stopDiffFromPeer.decision).toBe("block");
      expect(stopDiffFromPeer.reason).toContain("src/app.ts");

      // (e) Non-empty effectiveDelta with valid stamp+evidence MUST STILL block if HEAD advanced via an unverified commit!
      repo.git("checkout", "--", "src/app.ts");
      expect(
        runHookCli(repo.dir, ["claude-session-start"], {
          input: JSON.stringify({ session_id: "s-head-plus-dirty", cwd: repo.dir }),
        }).status,
      ).toBe(0);
      runHookCli(repo.dir, ["claude-pretool"], {
        input: JSON.stringify({
          session_id: "s-head-plus-dirty",
          cwd: repo.dir,
          tool_name: "Write",
          tool_input: { file_path: join(repo.dir, "README.md"), content: "# Unverified commit\n" },
        }),
      });
      writeFileSync(join(repo.dir, "README.md"), "# Unverified commit\n");
      repo.git("add", "README.md");
      repo.git("commit", "--quiet", "-m", "unverified commit before dirty edit");
      // Separate dirty edit is verified with matching stamp + evidence, yet HEAD is still unverified
      writeFileSync(join(repo.dir, "README.md"), "# Verified dirty edit\n");
      const dirtySnap = computeTreeFingerprint(repo.dir);
      writeValidProofAndEvidence(repo.dir, {
        tier: "docs",
        triggeredLines: [
          "- secrets-and-redaction: PASS — checked",
          "- docs-and-harness-sync: PASS — checked",
        ],
        proofFiles: ["cli.log"],
        proofLineOverride: `- \`.verify/proof/${dirtySnap.fp12}/cli.log\` — verified`,
      });
      const stopHeadPlusDirty = JSON.parse(
        runHookCli(repo.dir, ["claude-stop"], {
          input: JSON.stringify({ session_id: "s-head-plus-dirty", cwd: repo.dir }),
        }).stdout.trim(),
      );
      expect(stopHeadPlusDirty.decision).toBe("block");
      expect(stopHeadPlusDirty.reason).toContain("HEAD advanced");
    } finally {
      repo.cleanup();
    }
  });

  it("normalizes CRLF text working-tree files to match LF committed blobs in computeCommitFp12", () => {
    const repo = makeTempRepo("dikw-vh-r2-crlf-");
    try {
      writeFileSync(join(repo.dir, ".gitattributes"), "* text=auto eol=lf\n");
      repo.git("add", ".gitattributes");
      repo.git("commit", "--quiet", "-m", "add gitattributes");

      writeFileSync(join(repo.dir, "README.md"), "line one\r\nline two\r\n");
      const crlfSnap = computeTreeFingerprint(repo.dir);

      repo.git("add", "README.md");
      repo.git("commit", "--quiet", "-m", "crlf commit");
      const committedSha = repo.git("rev-parse", "HEAD").trim();
      expect(computeCommitFp12(repo.dir, committedSha)).toBe(crlfSnap.fp12);
    } finally {
      repo.cleanup();
    }
  });
});

describe("vite.config.ts dev server fs.deny hardening", () => {
  it("retains default .env and **/.git/** denies while blocking **/.verify/**", async () => {
    const resolved = await resolveConfig(
      { configFile: resolve("vite.config.ts") },
      "serve",
      "development",
    );
    const deny = resolved.server?.fs?.deny ?? [];
    expect(deny).toContain(".env");
    expect(deny).toContain("**/.git/**");
    expect(deny).toContain("**/.verify/**");
  });
});
