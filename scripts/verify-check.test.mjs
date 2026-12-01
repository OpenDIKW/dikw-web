import { execFileSync } from "node:child_process";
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
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildStages, parseSkippedTestCount, runVerifyCheck } from "./verify-check.mjs";
import { STAMP_REL, writeStamp } from "./verify-hook.mjs";

const GIT_LOCAL_ENV_VARS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_PREFIX",
];

function cleanGitFixtureEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!GIT_LOCAL_ENV_VARS.includes(k)) env[k] = v;
  }
  env.GIT_AUTHOR_NAME = "Test";
  env.GIT_AUTHOR_EMAIL = "test@example.invalid";
  env.GIT_COMMITTER_NAME = "Test";
  env.GIT_COMMITTER_EMAIL = "test@example.invalid";
  return env;
}

function makeTempGitRepo(prefix = "dikw-verify-check-") {
  const baseTemp = realpathSync.native(tmpdir());
  const dir = mkdtempSync(join(baseTemp, prefix));
  const env = cleanGitFixtureEnv();
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
  git("init", "--quiet", "-b", "main");
  writeFileSync(join(dir, "README.md"), "initial\n");
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src/index.ts"), "export const x = 1;\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "initial");
  return {
    dir,
    git,
    cleanup() {
      const owned = realpathSync.native(dir);
      if (owned.startsWith(baseTemp) && owned.includes(prefix)) {
        rmSync(owned, { recursive: true, force: true });
      }
    },
  };
}

describe("parseSkippedTestCount", () => {
  it("extracts ANSI-stripped Vitest and Playwright skip totals without double-counting", () => {
    const sample =
      "\u001b[32m Test Files  85 passed (85)\u001b[39m\n" +
      "\u001b[32m      Tests  1720 passed | 1 skipped (1721)\u001b[39m\n" +
      "  \u001b[33m2 skipped\u001b[39m\n" +
      "  69 passed (42.1s)\n";
    expect(parseSkippedTestCount(sample)).toBe(3);

    const zeroSkip = " Test Files 3 passed (3)\n      Tests 104 passed (104)\n";
    expect(parseSkippedTestCount(zeroSkip)).toBe(0);
  });
});

describe("buildStages", () => {
  it("builds full-tier stages and passes GATE_CHECK_WORKTREE + GATE_HAS_OVERRIDE ONLY to check:gate", () => {
    const stagesNoFlag = buildStages({
      tier: "full",
      allowGateChange: false,
      baseSha: "abc123",
      platform: "darwin",
    });
    expect(stagesNoFlag.map((s) => s.name)).toEqual([
      "harness-doctor",
      "verify",
      "check:bundle",
      "check:gate",
    ]);
    expect(stagesNoFlag.find((s) => s.name === "verify")?.env).toEqual({
      PLAYWRIGHT_LIVE: "",
      LIVE_WEB_TOOLS: "",
    });
    expect(stagesNoFlag.find((s) => s.name === "check:gate")?.env).toEqual({
      GATE_CHECK_WORKTREE: "true",
      GATE_HAS_OVERRIDE: "false",
      GATE_BASE_REF: "abc123",
    });
    for (const s of stagesNoFlag.filter((st) => st.name !== "check:gate" && st.name !== "verify")) {
      expect(s.env).toEqual({});
    }

    const stagesAllow = buildStages({
      tier: "full",
      allowGateChange: true,
      baseSha: "abc123",
      platform: "darwin",
    });
    expect(stagesAllow.find((s) => s.name === "verify")?.env).toEqual({
      PLAYWRIGHT_LIVE: "",
      LIVE_WEB_TOOLS: "",
    });
    expect(stagesAllow.find((s) => s.name === "check:gate")?.env).toEqual({
      GATE_CHECK_WORKTREE: "true",
      GATE_BASE_REF: "abc123",
      GATE_HAS_OVERRIDE: "true",
    });
    for (const s of stagesAllow.filter((st) => st.name !== "check:gate" && st.name !== "verify")) {
      expect(s.env).toEqual({});
    }
  });

  it("builds docs-tier stages including build:packages and switches to npm.cmd/npx.cmd on win32", () => {
    const stages = buildStages({ tier: "docs", allowGateChange: true, platform: "win32" });
    expect(stages.map((s) => s.name)).toEqual([
      "harness-doctor",
      "lint",
      "format:check",
      "build:packages",
      "gate-tests",
      "check:gate",
    ]);
    expect(stages[1].cmd).toBe("npm.cmd");
    expect(stages[3].cmd).toBe("npm.cmd");
    expect(stages[4].cmd).toBe("npx.cmd");
    expect(stages[5].cmd).toBe("npm.cmd");
    expect(stages[5].env).toEqual({
      GATE_CHECK_WORKTREE: "true",
      GATE_HAS_OVERRIDE: "true",
    });
    expect(stages[1].env).toEqual({});
  });
});

describe("runVerifyCheck", () => {
  it("selects docs tier for docs-only diff and writes atomic stamp", async () => {
    const repo = makeTempGitRepo();
    try {
      writeFileSync(join(repo.dir, "README.md"), "updated docs\n");
      const ran = [];
      const res = await runVerifyCheck({
        repoRoot: repo.dir,
        runStage: (stage) => {
          ran.push(stage.name);
          return { status: 0, output: "Tests 10 passed (10)\n" };
        },
      });
      expect(res.ok).toBe(true);
      expect(res.tier).toBe("docs");
      expect(ran).toEqual([
        "harness-doctor",
        "lint",
        "format:check",
        "build:packages",
        "gate-tests",
        "check:gate",
      ]);
      const stamp = JSON.parse(readFileSync(join(repo.dir, STAMP_REL), "utf8"));
      expect(stamp.tier).toBe("docs");
      expect(stamp.allow_gate_change).toBe(false);
      expect(stamp.skipped_tests).toBe(0);
      expect(stamp.base_sha).toMatch(/^[0-9a-f]{40}$/);
      expect(stamp.stages).toEqual(ran);
    } finally {
      repo.cleanup();
    }
  });

  it("selects full tier for code diff or --full, persists allow_gate_change and skipped_tests", async () => {
    const repo = makeTempGitRepo();
    try {
      writeFileSync(join(repo.dir, "README.md"), "updated docs\n");
      const envs = new Map();
      const resForced = await runVerifyCheck({
        repoRoot: repo.dir,
        forceFull: true,
        allowGateChange: true,
        runStage: (stage) => {
          envs.set(stage.name, stage.env);
          if (stage.name === "verify") {
            return { status: 0, output: "  2 skipped\n  69 passed (10s)\n" };
          }
          return 0;
        },
      });
      expect(resForced.ok).toBe(true);
      expect(resForced.tier).toBe("full");
      expect(envs.get("verify")).toEqual({
        PLAYWRIGHT_LIVE: "",
        LIVE_WEB_TOOLS: "",
      });
      expect(envs.get("check:gate")).toMatchObject({
        GATE_CHECK_WORKTREE: "true",
        GATE_HAS_OVERRIDE: "true",
      });
      const stamp = JSON.parse(readFileSync(join(repo.dir, STAMP_REL), "utf8"));
      expect(stamp.tier).toBe("full");
      expect(stamp.allow_gate_change).toBe(true);
      expect(stamp.skipped_tests).toBe(2);

      // Code diff without --full also picks full tier
      writeFileSync(join(repo.dir, "src/index.ts"), "export const x = 2;\n");
      const resCode = await runVerifyCheck({
        repoRoot: repo.dir,
        runStage: () => 0,
      });
      expect(resCode.ok).toBe(true);
      expect(resCode.tier).toBe("full");
    } finally {
      repo.cleanup();
    }
  });

  it("revokes prior passing stamp and stops immediately when a rerun fails", async () => {
    const repo = makeTempGitRepo();
    try {
      writeFileSync(join(repo.dir, "src/index.ts"), "export const x = 3;\n");
      // Pre-existing valid stamp for this exact tree
      writeStamp(repo.dir, { tier: "full" });
      expect(existsSync(join(repo.dir, STAMP_REL))).toBe(true);

      const ran = [];
      const res = await runVerifyCheck({
        repoRoot: repo.dir,
        runStage: (stage) => {
          ran.push(stage.name);
          return stage.name === "verify" ? 1 : 0;
        },
      });
      expect(res.ok).toBe(false);
      expect(res.failedStage).toBe("verify");
      expect(ran).toEqual(["harness-doctor", "verify"]);
      expect(existsSync(join(repo.dir, STAMP_REL))).toBe(false);
    } finally {
      repo.cleanup();
    }
  });

  it("rejects stamp if working tree drifts while stages run", async () => {
    const repo = makeTempGitRepo();
    try {
      writeFileSync(join(repo.dir, "src/index.ts"), "export const x = 4;\n");
      const res = await runVerifyCheck({
        repoRoot: repo.dir,
        runStage: (stage) => {
          if (stage.name === "verify") {
            writeFileSync(join(repo.dir, "src/index.ts"), "export const x = 5;\n");
          }
          return 0;
        },
      });
      expect(res.ok).toBe(false);
      expect(res.failedStage).toBe("fingerprint-drift");
      expect(existsSync(join(repo.dir, STAMP_REL))).toBe(false);
    } finally {
      repo.cleanup();
    }
  });

  it("refuses to run or delete stamp when .verify is a symlink/junction", async () => {
    const repo = makeTempGitRepo();
    const outsideDir = mkdtempSync(join(realpathSync.native(tmpdir()), "dikw-vc-out-"));
    try {
      symlinkSync(outsideDir, join(repo.dir, ".verify"), "junction");
      await expect(
        runVerifyCheck({
          repoRoot: repo.dir,
          runStage: () => 0,
        }),
      ).rejects.toThrow("symlinked verify path");
    } finally {
      repo.cleanup();
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});
