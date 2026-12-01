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
import { resolveConfig } from "vite";
import { describe, expect, it } from "vitest";
import {
  EVIDENCE_REL,
  GATE_LOG_REL,
  NEEDS_HUMAN_REL,
  PROOF_DIR_REL,
  REQUIRED_STAGES,
  SESSIONS_DIR_REL,
  computeTreeFingerprint,
  evaluateCommitGate,
  evaluateTriggers,
  findGateChangeLabelAttempt,
  isDocsOnlyDiff,
  loadChecksConfig,
  revokeStamp,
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
  const gitEnv = cleanFixtureEnv({
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  });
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
      writeFileSync(join(repo.dir, "src/app.ts"), "export const v = 2;\n");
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
      expect(res.reason).toContain("touched runtime layers");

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
      writeFileSync(join(repo.dir, "src/app.ts"), "export const v = 99;\n");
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
