import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildStages, runVerifyCheck } from "./verify-check.mjs";
import { STAMP_REL } from "./verify-hook.mjs";

function makeTempGitRepo(prefix = "dikw-verify-check-") {
  const baseTemp = realpathSync.native(tmpdir());
  const dir = mkdtempSync(join(baseTemp, prefix));
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.invalid",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.invalid",
      },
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

describe("buildStages", () => {
  it("builds full-tier stages and passes GATE_HAS_OVERRIDE ONLY to check:gate", () => {
    const stagesNoFlag = buildStages({ tier: "full", allowGateChange: false, platform: "darwin" });
    expect(stagesNoFlag.map((s) => s.name)).toEqual([
      "harness-doctor",
      "verify",
      "check:bundle",
      "check:gate",
    ]);
    for (const s of stagesNoFlag) expect(s.env).toEqual({});

    const stagesAllow = buildStages({ tier: "full", allowGateChange: true, platform: "darwin" });
    expect(stagesAllow.find((s) => s.name === "check:gate")?.env).toEqual({
      GATE_HAS_OVERRIDE: "true",
    });
    for (const s of stagesAllow.filter((s) => s.name !== "check:gate")) {
      expect(s.env).toEqual({});
    }
  });

  it("builds docs-tier stages and switches to npm.cmd/npx.cmd on win32", () => {
    const stages = buildStages({ tier: "docs", allowGateChange: true, platform: "win32" });
    expect(stages.map((s) => s.name)).toEqual([
      "harness-doctor",
      "lint",
      "format:check",
      "gate-tests",
      "check:gate",
    ]);
    expect(stages[1].cmd).toBe("npm.cmd");
    expect(stages[3].cmd).toBe("npx.cmd");
    expect(stages[4].cmd).toBe("npm.cmd");
    expect(stages[4].env).toEqual({ GATE_HAS_OVERRIDE: "true" });
    expect(stages[1].env).toEqual({});
  });
});

describe("runVerifyCheck", () => {
  it("selects docs tier for docs-only diff and writes atomic stamp", () => {
    const repo = makeTempGitRepo();
    try {
      writeFileSync(join(repo.dir, "README.md"), "updated docs\n");
      const ran = [];
      const res = runVerifyCheck({
        repoRoot: repo.dir,
        runStage: (stage) => {
          ran.push(stage.name);
          return 0;
        },
      });
      expect(res.ok).toBe(true);
      expect(res.tier).toBe("docs");
      expect(ran).toEqual(["harness-doctor", "lint", "format:check", "gate-tests", "check:gate"]);
      const stamp = JSON.parse(readFileSync(join(repo.dir, STAMP_REL), "utf8"));
      expect(stamp.tier).toBe("docs");
      expect(stamp.allow_gate_change).toBe(false);
      expect(stamp.stages).toEqual(ran);
    } finally {
      repo.cleanup();
    }
  });

  it("selects full tier for code diff or when --full is passed, and persists allow_gate_change", () => {
    const repo = makeTempGitRepo();
    try {
      writeFileSync(join(repo.dir, "README.md"), "updated docs\n");
      const envs = new Map();
      const resForced = runVerifyCheck({
        repoRoot: repo.dir,
        forceFull: true,
        allowGateChange: true,
        runStage: (stage) => {
          envs.set(stage.name, stage.env);
          return 0;
        },
      });
      expect(resForced.ok).toBe(true);
      expect(resForced.tier).toBe("full");
      expect(envs.get("verify")).toEqual({});
      expect(envs.get("check:gate")).toEqual({ GATE_HAS_OVERRIDE: "true" });
      const stamp = JSON.parse(readFileSync(join(repo.dir, STAMP_REL), "utf8"));
      expect(stamp.tier).toBe("full");
      expect(stamp.allow_gate_change).toBe(true);

      // Code diff without --full also picks full tier
      writeFileSync(join(repo.dir, "src/index.ts"), "export const x = 2;\n");
      const resCode = runVerifyCheck({
        repoRoot: repo.dir,
        runStage: () => 0,
      });
      expect(resCode.ok).toBe(true);
      expect(resCode.tier).toBe("full");
    } finally {
      repo.cleanup();
    }
  });

  it("stops immediately without writing a stamp when any stage fails", () => {
    const repo = makeTempGitRepo();
    try {
      writeFileSync(join(repo.dir, "src/index.ts"), "export const x = 3;\n");
      const ran = [];
      const res = runVerifyCheck({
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

  it("rejects stamp if working tree drifts while stages run", () => {
    const repo = makeTempGitRepo();
    try {
      writeFileSync(join(repo.dir, "src/index.ts"), "export const x = 4;\n");
      const res = runVerifyCheck({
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
});
