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
import {
  buildStages,
  captureFileStatSnapshot,
  parsePlaywrightPassedCount,
  parseSkippedTestCount,
  runVerifyCheck,
} from "./verify-check.mjs";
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
  const count = Number(env.GIT_CONFIG_COUNT ?? 0);
  const safeCount = Number.isSafeInteger(count) && count >= 0 ? count : 0;
  env[`GIT_CONFIG_KEY_${safeCount}`] = "commit.gpgsign";
  env[`GIT_CONFIG_VALUE_${safeCount}`] = "false";
  env.GIT_CONFIG_COUNT = String(safeCount + 1);
  env.GIT_AUTHOR_NAME = "Test";
  env.GIT_AUTHOR_EMAIL = "test@example.invalid";
  env.GIT_COMMITTER_NAME = "Test";
  env.GIT_COMMITTER_EMAIL = "test@example.invalid";
  return env;
}

function makeTempGitRepo(prefix = "dikw-verify-check-") {
  const baseTemp = realpathSync.native(tmpdir());
  const dir = mkdtempSync(join(baseTemp, prefix));
  const cleanup = () => {
    const owned = realpathSync.native(dir);
    if (owned.startsWith(baseTemp) && owned.includes(prefix)) {
      rmSync(owned, { recursive: true, force: true });
    }
  };
  const env = cleanGitFixtureEnv();
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
  try {
    git("init", "--quiet", "-b", "main");
    writeFileSync(join(dir, "README.md"), "initial\n");
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src/index.ts"), "export const x = 1;\n");
    git("add", ".");
    git("commit", "--quiet", "-m", "initial");
  } catch (err) {
    cleanup();
    throw err;
  }
  return { dir, git, cleanup };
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
        runStage: (stage) =>
          stage.name === "verify" ? { status: 0, output: "  12 passed (5s)\n" } : 0,
      });
      expect(resCode.ok).toBe(true);
      expect(resCode.tier).toBe("full");
    } finally {
      repo.cleanup();
    }
  });

  it("fails full tier when Playwright E2E reports 0 passed tests (e.g. all skipped)", async () => {
    expect(
      parsePlaywrightPassedCount(
        " Test Files 10 passed (10)\n  Tests 100 passed (100)\n  2 skipped\n",
      ),
    ).toBe(0);
    expect(parsePlaywrightPassedCount("  2 skipped\n  69 passed (42.1s)\n")).toBe(69);

    const repo = makeTempGitRepo();
    try {
      writeFileSync(join(repo.dir, "src/index.ts"), "export const x = 99;\n");
      const res = await runVerifyCheck({
        repoRoot: repo.dir,
        runStage: (stage) =>
          stage.name === "verify"
            ? {
                status: 0,
                output: " Test Files 10 passed (10)\n      Tests 100 passed (100)\n  2 skipped\n",
              }
            : 0,
      });
      expect(res.ok).toBe(false);
      expect(res.failedStage).toBe("verify");
      expect(existsSync(join(repo.dir, STAMP_REL))).toBe(false);
    } finally {
      repo.cleanup();
    }
  });

  it("detects ABA edit-and-restore mutations during a stage via per-stage stat snapshots", async () => {
    const repo = makeTempGitRepo();
    try {
      const target = join(repo.dir, "src/index.ts");
      const original = "export const x = 7;\n";
      writeFileSync(target, original);
      const ran = [];
      const res = await runVerifyCheck({
        repoRoot: repo.dir,
        runStage: async (stage) => {
          ran.push(stage.name);
          if (stage.name === "verify") {
            // Mutate to B then restore to A mid-stage; bytes match pre-run but mtime/ctime changed!
            await new Promise((r) => setTimeout(r, 15));
            writeFileSync(target, "export const x = 999;\n");
            writeFileSync(target, original);
            return { status: 0, output: "  10 passed (2s)\n" };
          }
          return 0;
        },
      });
      expect(res.ok).toBe(false);
      expect(res.failedStage).toBe("fingerprint-drift");
      // Must abort right after `verify` without running `check:bundle` or `check:gate`
      expect(ran).toEqual(["harness-doctor", "verify"]);
      expect(existsSync(join(repo.dir, STAMP_REL))).toBe(false);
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
            return { status: 0, output: "  10 passed (2s)\n" };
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

  it("treats tracked children beneath a directory replaced by a regular file as MISSING (ENOTDIR)", () => {
    const repo = makeTempGitRepo();
    try {
      rmSync(join(repo.dir, "src"), { recursive: true, force: true });
      writeFileSync(join(repo.dir, "src"), "replacement file\n");
      const snap = captureFileStatSnapshot(repo.dir);
      expect(snap.get("src/index.ts")).toBe("MISSING");
    } finally {
      repo.cleanup();
    }
  });
});
