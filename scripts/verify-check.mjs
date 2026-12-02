#!/usr/bin/env node
// Tiered deterministic verification runner for dikw-web.
//
// Captures the pre-run working-tree fingerprint, revokes any stale stamp,
// selects `full` vs `docs` tier using `isDocsOnlyDiff()` (unless `--full` is
// passed), runs all required stages sequentially, records runtime skipped-test
// counts, verifies the tree did not change mid-run, and atomically writes
// `.verify/.verify-stamp.json`.
//
// Pure Node >=24 ESM with zero external dependencies.
//
// Usage:
//   node scripts/verify-check.mjs [--full] [--allow-gate-change] [--repo-root <path>] [--base <ref>]

import { execFileSync, spawn } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import {
  collectChangedPaths,
  computeTreeFingerprint,
  isDocsOnlyDiff,
  resolveBaseSha,
  revokeStamp,
  writeStamp,
} from "./verify-hook.mjs";

const GIT_LOCAL_ENV_VARS = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_PREFIX",
]);

function cleanGitEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!GIT_LOCAL_ENV_VARS.has(k.toUpperCase())) env[k] = v;
  }
  return env;
}

function isInternalVerifyPath(rel) {
  const norm = String(rel || "")
    .replaceAll("\\", "/")
    .replace(/^\.\/+/, "");
  if (norm === ".verify" || norm.startsWith(".verify/")) return true;
  if (norm === ".loop-log.jsonl") return true;
  if (norm === ".claude/delivery" || norm.startsWith(".claude/delivery/")) return true;
  if (norm.startsWith(".claude/.verify-")) return true;
  return norm === ".claude/verify-gate-observe.jsonl";
}

/**
 * Capture nanosecond-resolution stat metadata (`ino`, `size`, `mtimeNs`, `ctimeNs`, `mode`)
 * for all tracked and dirty/untracked non-internal files so ABA edit+restore mutations
 * occurring during a stage are detected even when final bytes match.
 */
export function captureFileStatSnapshot(repoRoot, extraPaths = []) {
  const paths = new Set();
  try {
    const raw = execFileSync("git", ["ls-files", "-z"], {
      cwd: repoRoot,
      env: cleanGitEnv(),
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    for (const entry of raw.split("\0")) {
      if (entry && !isInternalVerifyPath(entry)) paths.add(entry);
    }
  } catch {
    // Unborn or empty index; fall back to extraPaths.
  }
  for (const rel of extraPaths) {
    if (rel && !isInternalVerifyPath(rel)) paths.add(rel);
  }
  const snapshot = new Map();
  for (const rel of [...paths].sort()) {
    let st;
    try {
      st = lstatSync(join(repoRoot, rel), { bigint: true, throwIfNoEntry: false });
    } catch (err) {
      if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
        st = undefined;
      } else {
        throw err;
      }
    }
    snapshot.set(
      rel,
      st ? `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}:${st.mode}` : "MISSING",
    );
  }
  return snapshot;
}

function hasStatSnapshotDrifted(before, after) {
  if (before.size !== after.size) return true;
  for (const [k, v] of before) {
    if (after.get(k) !== v) return true;
  }
  return false;
}

/**
 * Parse ANSI-stripped Playwright summary passed-test counts from a stage's
 * combined stdout+stderr output, ignoring Vitest's `Test Files` and `Tests` lines.
 */
export function parsePlaywrightPassedCount(rawOutput) {
  if (!rawOutput || typeof rawOutput !== "string") return 0;
  const clean = stripVTControlCharacters(rawOutput);
  let passed = 0;

  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^(?:Test Files|Tests)\b/i.test(line)) continue;

    const standalone = /^(\d+)\s+passed(?:\s*\(|$)/i.exec(line);
    if (standalone) {
      passed += Number(standalone[1]);
      continue;
    }

    const inline =
      /\b(\d+)\s+passed\b.*\b\d+\s+(?:skipped|flaky|failed)\b/i.exec(line) ||
      /\b\d+\s+(?:skipped|flaky|failed)\b.*\b(\d+)\s+passed\b/i.exec(line);
    if (inline) {
      passed += Number(inline[1]);
    }
  }

  return passed;
}

/**
 * Parse ANSI-stripped Vitest & Playwright summary skip counts from a stage's
 * combined stdout+stderr output without double-counting `Test Files` summaries
 * or progress redraws.
 */
export function parseSkippedTestCount(rawOutput) {
  if (!rawOutput || typeof rawOutput !== "string") return 0;
  const clean = stripVTControlCharacters(rawOutput);
  let vitestSkipped = 0;
  let otherSkipped = 0;

  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^Test Files\b/i.test(line)) continue;

    if (/^Tests\b/i.test(line)) {
      const m = /\b(\d+)\s+skipped\b/i.exec(line);
      vitestSkipped = m ? Number(m[1]) : 0;
      continue;
    }

    const standalone = /^(\d+)\s+skipped(?:\s*\(|$)/i.exec(line);
    if (standalone) {
      otherSkipped += Number(standalone[1]);
      continue;
    }

    const inline =
      /\b\d+\s+passed\b.*\b(\d+)\s+skipped\b/i.exec(line) ||
      /\b(\d+)\s+skipped\b.*\b\d+\s+passed\b/i.exec(line);
    if (inline) {
      otherSkipped += Number(inline[1]);
    }
  }

  return vitestSkipped + otherSkipped;
}

export function buildStages({
  tier,
  allowGateChange = false,
  baseSha = null,
  platform = process.platform,
  nodeExec = process.execPath,
} = {}) {
  const npmCmd = platform === "win32" ? "npm.cmd" : "npm";
  const npxCmd = platform === "win32" ? "npx.cmd" : "npx";
  const gateEnv = {
    GATE_CHECK_WORKTREE: "true",
    GATE_HAS_OVERRIDE: allowGateChange ? "true" : "false",
    ...(baseSha && baseSha !== "UNBORN" ? { GATE_BASE_REF: baseSha } : {}),
  };

  if (tier === "docs") {
    return [
      {
        name: "harness-doctor",
        cmd: nodeExec,
        args: ["scripts/harness-doctor", "check"],
        env: {},
      },
      {
        name: "lint",
        cmd: npmCmd,
        args: ["run", "lint"],
        env: {},
      },
      {
        name: "format:check",
        cmd: npmCmd,
        args: ["run", "format:check"],
        env: {},
      },
      {
        name: "build:packages",
        cmd: npmCmd,
        args: ["run", "build:packages"],
        env: {},
      },
      {
        name: "gate-tests",
        cmd: npxCmd,
        args: [
          "vitest",
          "run",
          "scripts/harness-doctor.test.mjs",
          "scripts/verify-hook.test.mjs",
          "scripts/verify-check.test.mjs",
          "scripts/check-gate-integrity.test.mjs",
        ],
        env: {},
      },
      {
        name: "check:gate",
        cmd: npmCmd,
        args: ["run", "check:gate"],
        env: gateEnv,
      },
    ];
  }

  return [
    {
      name: "harness-doctor",
      cmd: nodeExec,
      args: ["scripts/harness-doctor", "check"],
      env: {},
    },
    {
      name: "verify",
      cmd: npmCmd,
      args: ["run", "verify"],
      env: {
        PLAYWRIGHT_LIVE: "",
        LIVE_WEB_TOOLS: "",
      },
    },
    {
      name: "check:bundle",
      cmd: npmCmd,
      args: ["run", "check:bundle"],
      env: {},
    },
    {
      name: "check:gate",
      cmd: npmCmd,
      args: ["run", "check:gate"],
      env: gateEnv,
    },
  ];
}

function defaultRunStage(stage, repoRoot) {
  return new Promise((resolvePromise) => {
    const isWinCmd =
      process.platform === "win32" && (stage.cmd.endsWith(".cmd") || stage.cmd.endsWith(".bat"));
    const child = spawn(stage.cmd, stage.args, {
      cwd: repoRoot,
      env: { ...process.env, ...stage.env },
      stdio: ["inherit", "pipe", "pipe"],
      shell: isWinCmd,
    });
    const chunks = [];
    child.stdout?.on("data", (chunk) => {
      process.stdout.write(chunk);
      chunks.push(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      process.stderr.write(chunk);
      chunks.push(chunk);
    });
    child.on("error", (err) => {
      process.stderr.write(`verify-check: failed to launch ${stage.name}: ${err.message}\n`);
      resolvePromise({ status: 1, output: Buffer.concat(chunks).toString("utf8") });
    });
    child.on("close", (code) => {
      resolvePromise({ status: code ?? 1, output: Buffer.concat(chunks).toString("utf8") });
    });
  });
}

export async function runVerifyCheck({
  repoRoot,
  forceFull = false,
  allowGateChange = false,
  explicitBase = null,
  platform = process.platform,
  runStage = defaultRunStage,
} = {}) {
  // Always revoke any prior stamp before running stages (rejecting symlinked `.verify`
  // paths) so a failed rerun cannot leave an earlier passing stamp valid on disk.
  revokeStamp(repoRoot);

  const pre = computeTreeFingerprint(repoRoot);
  const preStats = captureFileStatSnapshot(repoRoot, Object.keys(pre.digests));
  const baseSha = resolveBaseSha(repoRoot, explicitBase);
  const changedPaths = collectChangedPaths(repoRoot, baseSha);
  const tier = forceFull ? "full" : isDocsOnlyDiff(changedPaths) ? "docs" : "full";
  const stages = buildStages({ tier, allowGateChange, baseSha, platform });

  process.stdout.write(
    `verify-check: tier=${tier} allow_gate_change=${allowGateChange} head=${pre.headSha.slice(0, 12)} fp=${pre.fp12}\n`,
  );

  let skippedTests = 0;
  for (const stage of stages) {
    process.stdout.write(`verify-check: running stage '${stage.name}'...\n`);
    const rawResult = await runStage(stage, repoRoot);
    const code = typeof rawResult === "number" ? rawResult : (rawResult?.status ?? 1);
    const output = typeof rawResult === "object" && rawResult ? String(rawResult.output || "") : "";
    if (code !== 0) {
      process.stderr.write(
        `verify-check: stage '${stage.name}' failed (exit ${code}); stamp NOT recorded.\n`,
      );
      return { ok: false, exitCode: code, tier, failedStage: stage.name, stamp: null };
    }
    if (tier === "full" && stage.name === "verify") {
      const pwPassed = parsePlaywrightPassedCount(output);
      if (pwPassed <= 0) {
        process.stderr.write(
          "verify-check: stage 'verify' reported 0 passed Playwright E2E tests; stamp NOT recorded.\n",
        );
        return { ok: false, exitCode: 1, tier, failedStage: "verify", stamp: null };
      }
    }
    if (stage.name === "verify" || stage.name === "gate-tests") {
      skippedTests += parseSkippedTestCount(output);
    }
    const mid = computeTreeFingerprint(repoRoot);
    const midStats = captureFileStatSnapshot(repoRoot, Object.keys(mid.digests));
    if (
      mid.headSha !== pre.headSha ||
      mid.treeFingerprint !== pre.treeFingerprint ||
      hasStatSnapshotDrifted(preStats, midStats)
    ) {
      process.stderr.write(
        `verify-check: working tree mutated during stage '${stage.name}'; stamp NOT recorded.\n`,
      );
      return { ok: false, exitCode: 1, tier, failedStage: "fingerprint-drift", stamp: null };
    }
  }

  const stamp = writeStamp(repoRoot, {
    tier,
    allowGateChange,
    baseSha,
    stages: stages.map((s) => s.name),
    skippedTests,
    expectedHeadSha: pre.headSha,
    expectedFingerprint: pre.treeFingerprint,
  });
  if (!stamp) {
    process.stderr.write(
      "verify-check: working tree changed while checks ran; stamp NOT recorded.\n",
    );
    return { ok: false, exitCode: 1, tier, failedStage: "fingerprint-drift", stamp: null };
  }

  process.stdout.write(
    `verify-check: PASS — stamp recorded (tier=${stamp.tier}, skipped_tests=${stamp.skipped_tests}, fp=${pre.fp12}).\n`,
  );
  return { ok: true, exitCode: 0, tier, failedStage: null, stamp };
}

function defaultRepoRoot() {
  return resolve(dirname(realpathSync.native(fileURLToPath(import.meta.url))), "..");
}

function parseCliArgs(argv) {
  const opts = {
    repoRoot: defaultRepoRoot(),
    forceFull: false,
    allowGateChange: false,
    explicitBase: null,
  };
  let i = 0;
  while (i < argv.length) {
    const arg = argv[i];
    if (arg === "--full") {
      opts.forceFull = true;
    } else if (arg === "--allow-gate-change") {
      opts.allowGateChange = true;
    } else if (arg === "--repo-root") {
      if (i + 1 >= argv.length) throw new Error("missing value for --repo-root");
      opts.repoRoot = realpathSync.native(argv[++i]);
    } else if (arg.startsWith("--repo-root=")) {
      opts.repoRoot = realpathSync.native(arg.slice("--repo-root=".length));
    } else if (arg === "--base") {
      if (i + 1 >= argv.length) throw new Error("missing value for --base");
      opts.explicitBase = argv[++i];
    } else if (arg.startsWith("--base=")) {
      opts.explicitBase = arg.slice("--base=".length);
    } else {
      throw new Error(`unexpected argument: ${arg}`);
    }
    i += 1;
  }
  return opts;
}

export async function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    process.stderr.write(`verify-check: ${err.message}\n`);
    return 2;
  }
  const result = await runVerifyCheck(opts);
  return result.exitCode;
}

function isInvokedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return (
      pathToFileURL(realpathSync.native(process.argv[1])).href ===
      pathToFileURL(realpathSync.native(fileURLToPath(import.meta.url))).href
    );
  } catch {
    return false;
  }
}

if (isInvokedDirectly()) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
