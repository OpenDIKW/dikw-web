#!/usr/bin/env node
// Tiered deterministic verification runner for dikw-web.
//
// Captures the pre-run working-tree fingerprint, selects `full` vs `docs` tier
// using `isDocsOnlyDiff()` (unless `--full` is passed), runs all required stages
// sequentially, verifies the tree did not change mid-run, and atomically writes
// `.verify/.verify-stamp.json`.
//
// Pure Node >=24 ESM with zero external dependencies.
//
// Usage:
//   node scripts/verify-check.mjs [--full] [--allow-gate-change] [--repo-root <path>] [--base <ref>]

import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  collectChangedPaths,
  computeTreeFingerprint,
  isDocsOnlyDiff,
  resolveBaseSha,
  writeStamp,
} from "./verify-hook.mjs";

export function buildStages({
  tier,
  allowGateChange = false,
  platform = process.platform,
  nodeExec = process.execPath,
} = {}) {
  const npmCmd = platform === "win32" ? "npm.cmd" : "npm";
  const npxCmd = platform === "win32" ? "npx.cmd" : "npx";
  const gateEnv = allowGateChange ? { GATE_HAS_OVERRIDE: "true" } : {};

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
      env: {},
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
  const isWinCmd =
    process.platform === "win32" && (stage.cmd.endsWith(".cmd") || stage.cmd.endsWith(".bat"));
  const res = spawnSync(stage.cmd, stage.args, {
    cwd: repoRoot,
    env: { ...process.env, ...stage.env },
    stdio: "inherit",
    shell: isWinCmd,
  });
  if (res.error) {
    process.stderr.write(`verify-check: failed to launch ${stage.name}: ${res.error.message}\n`);
    return 1;
  }
  return res.status ?? 1;
}

export function runVerifyCheck({
  repoRoot,
  forceFull = false,
  allowGateChange = false,
  explicitBase = null,
  platform = process.platform,
  runStage = defaultRunStage,
} = {}) {
  const pre = computeTreeFingerprint(repoRoot);
  const baseSha = resolveBaseSha(repoRoot, explicitBase);
  const changedPaths = collectChangedPaths(repoRoot, baseSha);
  const tier = forceFull ? "full" : isDocsOnlyDiff(changedPaths) ? "docs" : "full";
  const stages = buildStages({ tier, allowGateChange, platform });

  process.stdout.write(
    `verify-check: tier=${tier} allow_gate_change=${allowGateChange} head=${pre.headSha.slice(0, 12)} fp=${pre.fp12}\n`,
  );

  for (const stage of stages) {
    process.stdout.write(`verify-check: running stage '${stage.name}'...\n`);
    const code = runStage(stage, repoRoot);
    if (code !== 0) {
      process.stderr.write(
        `verify-check: stage '${stage.name}' failed (exit ${code}); stamp NOT recorded.\n`,
      );
      return { ok: false, exitCode: code, tier, failedStage: stage.name, stamp: null };
    }
  }

  const stamp = writeStamp(repoRoot, {
    tier,
    allowGateChange,
    stages: stages.map((s) => s.name),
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
    `verify-check: PASS — stamp recorded (tier=${stamp.tier}, fp=${pre.fp12}).\n`,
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

export function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    process.stderr.write(`verify-check: ${err.message}\n`);
    return 2;
  }
  const result = runVerifyCheck(opts);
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
  process.exitCode = main(process.argv.slice(2));
}
