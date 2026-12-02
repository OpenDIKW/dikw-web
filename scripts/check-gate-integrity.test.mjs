import { describe, expect, it } from "vitest";
import {
  computeCommitFp12,
  countAssertions,
  countSkipMarkers,
  evaluateCommitTrailers,
  evaluateGate,
  isMachineryPath,
  normalizeBlobForFingerprint,
  pairUnstagedTestMoves,
  parseBundleBudgets,
  parseCommitTrailers,
  parseCoverageExclude,
  parseCoverageExcludeCount,
  parseCoverageInclude,
  parseCoverageThresholds,
  parseGitBatchSources,
  parsePlaywrightCiRetries,
  parseVerifyChecksConfig,
  parseVerifySteps,
  scanSkipMarkersDetailed,
} from "./check-gate-integrity.mjs";
import { computeCommitFp12 as hookComputeCommitFp12 } from "./verify-hook.mjs";

// Mirrors the real vite.config.ts layout: a top-level `test.exclude` (3 entries)
// appears BEFORE the `coverage` block's own `exclude` (5 entries). The parsers must
// read the coverage block's values, not the first `exclude:`/`thresholds:` they see.
const VITE_CONFIG_SRC = `
    test: {
      include: ["src/**/*.{test,spec}.{ts,tsx}"],
      exclude: ["tests/e2e/**", "node_modules/**", "dist/**"],
      coverage: {
        provider: "v8",
        include: ["src/**/*.{ts,tsx}"],
        exclude: [
          "src/**/*.test.{ts,tsx}",
          "src/test/**",
          "src/main.tsx",
          "src/types.ts",
          "src/vite-env.d.ts",
        ],
        thresholds: {
          statements: 60,
          branches: 45,
          functions: 55,
          lines: 60,
        },
      },
    },
`;

const COVERAGE_SRC = `
      coverage: {
        provider: "v8",
        include: ["src/**/*.{ts,tsx}"],
        exclude: [
          "src/**/*.test.{ts,tsx}",
          "src/test/**",
          "src/main.tsx",
          "src/types.ts",
          "src/vite-env.d.ts",
        ],
        thresholds: {
          statements: 60,
          branches: 45,
          functions: 55,
          lines: 60,
        },
      },
`;

const BUNDLE_SRC = `
const BUDGET = {
  entryJsGzipKB: 280,
  totalJsGzipKB: 1950,
  cssGzipKB: 35,
};
`;

const PLAYWRIGHT_SRC = `
  retries: process.env.CI ? 2 : 0,
`;

describe("parsers", () => {
  it("parses coverage thresholds", () => {
    expect(parseCoverageThresholds(COVERAGE_SRC)).toEqual({
      statements: 60,
      branches: 45,
      functions: 55,
      lines: 60,
    });
  });

  it("counts coverage exclude entries", () => {
    expect(parseCoverageExcludeCount(COVERAGE_SRC)).toBe(5);
  });

  it("parses bundle budgets", () => {
    expect(parseBundleBudgets(BUNDLE_SRC)).toEqual({
      entryJsGzipKB: 280,
      totalJsGzipKB: 1950,
      cssGzipKB: 35,
    });
  });

  it("parses the CI branch of playwright retries", () => {
    expect(parsePlaywrightCiRetries(PLAYWRIGHT_SRC)).toBe(2);
  });

  it("counts skip/only/todo markers", () => {
    const src = `test.skip("a", () => {}); it.only("b", () => {}); xit("c", () => {}); describe.todo("d");`;
    expect(countSkipMarkers(src)).toBe(4);
  });

  it("counts expect() assertions", () => {
    expect(countAssertions(`expect(a).toBe(1); expect(b).toEqual(2);`)).toBe(2);
  });

  it("ignores commented-out assertions", () => {
    expect(countAssertions(`expect(a).toBe(1); // expect(b).toBe(2);`)).toBe(1);
    expect(countAssertions(`expect(a).toBe(1); /* expect(b).toBe(2); */`)).toBe(1);
  });

  it("parses the coverage block's exclude, not a preceding test.exclude", () => {
    // test.exclude (3 entries) precedes coverage.exclude (5 entries) in the real file.
    expect(parseCoverageExcludeCount(VITE_CONFIG_SRC)).toBe(5);
  });

  it("parses coverage thresholds even with a preceding test block", () => {
    expect(parseCoverageThresholds(VITE_CONFIG_SRC)).toEqual({
      statements: 60,
      branches: 45,
      functions: 55,
      lines: 60,
    });
  });

  it("classifies gate machinery paths", () => {
    expect(isMachineryPath("scripts/check-gate-integrity.mjs")).toBe(true);
    expect(isMachineryPath(".github/workflows/ci.yml")).toBe(true);
    expect(isMachineryPath(".github/CODEOWNERS")).toBe(true);
    expect(isMachineryPath(".claude/agents/fixer.md")).toBe(true);
    expect(isMachineryPath(".harness/agents/fixer.md")).toBe(true);
    expect(isMachineryPath(".harness/agents/fixer.json")).toBe(true);
    expect(isMachineryPath("harness/agents/fixer.md")).toBe(true);
    expect(isMachineryPath("harness/agents/fixer.json")).toBe(true);
    expect(isMachineryPath("AGENTS.md")).toBe(true);
    expect(isMachineryPath(".harness/manifest.json")).toBe(true);
    expect(isMachineryPath(".harness/verify/checks.json")).toBe(true);
    expect(isMachineryPath(".harness/policies/default.rules")).toBe(true);
    expect(isMachineryPath(".harness/skills/dikw-web-verify/SKILL.md")).toBe(true);
    expect(isMachineryPath(".harness/rules/build-and-gates.md")).toBe(true);
    expect(isMachineryPath(".agents/skills/dikw-web-verify/SKILL.md")).toBe(true);
    expect(isMachineryPath(".claude/skills/dikw-web-verify/SKILL.md")).toBe(true);
    expect(isMachineryPath(".agents/rules/build-and-gates.md")).toBe(true);
    expect(isMachineryPath(".claude/rules/build-and-gates.md")).toBe(true);
    expect(isMachineryPath(".codex/rules/areas/build-and-gates.md")).toBe(true);
    expect(isMachineryPath(".codex/rules/default.rules")).toBe(true);
    expect(isMachineryPath(".agents/hooks.json")).toBe(true);
    expect(isMachineryPath(".claude/settings.json")).toBe(true);
    expect(isMachineryPath(".codex/hooks.json")).toBe(true);
    expect(isMachineryPath("scripts/verify-hook.mjs")).toBe(true);
    expect(isMachineryPath("scripts/verify-check.mjs")).toBe(true);
    expect(isMachineryPath("scripts/harness-doctor.test.mjs")).toBe(true);
    expect(isMachineryPath("scripts/check-gate-integrity.test.mjs")).toBe(true);
    expect(isMachineryPath("scripts/verify-hook.test.mjs")).toBe(true);
    expect(isMachineryPath("scripts/verify-check.test.mjs")).toBe(true);
    expect(isMachineryPath("scripts/harness-doctor")).toBe(true);
    expect(isMachineryPath(".agents/agents/fixer.md")).toBe(true);
    expect(isMachineryPath(".codex/agents/fixer.toml")).toBe(true);
    expect(isMachineryPath("tests/e2e/harness.ts")).toBe(true);
    expect(isMachineryPath("eslint.config.js")).toBe(true);
    expect(isMachineryPath("docs/review-rubric.md")).toBe(true);
    // check-bundle.mjs is a CHECKED file (guarded directionally), not machinery —
    // so lowering a budget there does not require the gate-change label.
    expect(isMachineryPath("scripts/check-bundle.mjs")).toBe(false);
    expect(isMachineryPath("src/App.tsx")).toBe(false);
  });

  it("parses coverage include/exclude lists and package verify steps", () => {
    expect(parseCoverageInclude(VITE_CONFIG_SRC)).toEqual(["src/**/*.{ts,tsx}"]);
    expect(parseCoverageExclude(VITE_CONFIG_SRC)).toEqual([
      "src/**/*.test.{ts,tsx}",
      "src/test/**",
      "src/main.tsx",
      "src/types.ts",
      "src/vite-env.d.ts",
    ]);
    expect(
      parseVerifySteps(JSON.stringify({ scripts: { verify: "npm run lint && npm run test:e2e" } })),
    ).toEqual(["npm run lint", "npm run test:e2e"]);
  });
});

describe("evaluateGate", () => {
  const clean = {
    coverage: { base: COVERAGE_SRC, head: COVERAGE_SRC },
    bundle: { base: BUNDLE_SRC, head: BUNDLE_SRC },
    retries: { base: PLAYWRIGHT_SRC, head: PLAYWRIGHT_SRC },
    modifiedTests: [],
    deletedTests: [],
    machineryTouched: [],
    hasOverrideLabel: false,
  };

  it("passes an unrelated change", () => {
    const result = evaluateGate(clean);
    expect(result.ok).toBe(true);
    expect(result.violations).toEqual([]);
  });

  it("flags a lowered coverage threshold", () => {
    const result = evaluateGate({
      ...clean,
      coverage: {
        base: COVERAGE_SRC,
        head: COVERAGE_SRC.replace("statements: 60", "statements: 50"),
      },
    });
    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => v.code)).toContain("coverage-threshold-lowered");
  });

  it("flags removing the whole coverage thresholds block (disables enforcement)", () => {
    const noThresholds = COVERAGE_SRC.replace(/thresholds:\s*\{[\s\S]*?\},/, "");
    const result = evaluateGate({
      ...clean,
      coverage: { base: COVERAGE_SRC, head: noThresholds },
    });
    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => v.code)).toContain("coverage-threshold-lowered");
  });

  it("flags removing a single coverage threshold key", () => {
    const noBranches = COVERAGE_SRC.replace("branches: 45,\n", "");
    const result = evaluateGate({
      ...clean,
      coverage: { base: COVERAGE_SRC, head: noBranches },
    });
    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => v.code)).toContain("coverage-threshold-lowered");
  });

  it("flags removing the bundle budget block", () => {
    const result = evaluateGate({
      ...clean,
      bundle: { base: BUNDLE_SRC, head: "const BUDGET = {};\n" },
    });
    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => v.code)).toContain("bundle-budget-raised");
  });

  it("allows raising a coverage threshold", () => {
    const result = evaluateGate({
      ...clean,
      coverage: {
        base: COVERAGE_SRC,
        head: COVERAGE_SRC.replace("statements: 60", "statements: 70"),
      },
    });
    expect(result.ok).toBe(true);
  });

  it("flags a grown coverage exclude list", () => {
    const grown = COVERAGE_SRC.replace(
      `"src/vite-env.d.ts",`,
      `"src/vite-env.d.ts",\n          "src/big-untested.ts",`,
    );
    const result = evaluateGate({ ...clean, coverage: { base: COVERAGE_SRC, head: grown } });
    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => v.code)).toContain("coverage-exclude-grown");
  });

  it("flags widening an existing coverage exclude glob without changing array length", () => {
    const widened = COVERAGE_SRC.replace(`"src/types.ts",`, `"src/**",`);
    const result = evaluateGate({ ...clean, coverage: { base: COVERAGE_SRC, head: widened } });
    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => v.code)).toContain("coverage-exclude-grown");
  });

  it("ignores commented-out entries in coverage include/exclude", () => {
    const commentedOutInclude = COVERAGE_SRC.replace(
      `"src/**/*.{ts,tsx}"`,
      `// "src/**/*.{ts,tsx}"`,
    );
    const includeResult = evaluateGate({
      ...clean,
      coverage: { base: COVERAGE_SRC, head: commentedOutInclude },
    });
    expect(includeResult.ok).toBe(false);
    expect(includeResult.violations.map((v) => v.code)).toContain("coverage-include-shrunk");

    const commentedExclude = COVERAGE_SRC.replace(
      `"src/vite-env.d.ts",`,
      `"src/vite-env.d.ts",\n          // "src/not-an-exclude.ts"`,
    );
    expect(
      evaluateGate({ ...clean, coverage: { base: COVERAGE_SRC, head: commentedExclude } }).ok,
    ).toBe(true);
  });

  it("flags shrinking coverage include and allows expanding it", () => {
    const expanded = COVERAGE_SRC.replace(
      `include: ["src/**/*.{ts,tsx}"],`,
      `include: ["src/**/*.{ts,tsx}", "server/**/*.ts"],`,
    );
    expect(evaluateGate({ ...clean, coverage: { base: COVERAGE_SRC, head: expanded } }).ok).toBe(
      true,
    );
    const shrunk = evaluateGate({ ...clean, coverage: { base: expanded, head: COVERAGE_SRC } });
    expect(shrunk.ok).toBe(false);
    expect(shrunk.violations.map((v) => v.code)).toContain("coverage-include-shrunk");
  });

  it("flags dropping, prefixing, or neutering package.json verify scripts and allows appending steps", () => {
    const baseScripts = {
      lint: "eslint . --max-warnings 0",
      typecheck: "tsc --noEmit",
      "test:e2e": "playwright test",
      verify: "npm run lint && npm run typecheck && npm run test:e2e",
    };
    const basePkg = JSON.stringify({ scripts: baseScripts });
    const addedPkg = JSON.stringify({
      scripts: {
        ...baseScripts,
        verify: `${baseScripts.verify} && npm run verify:packages`,
      },
    });
    const droppedPkg = JSON.stringify({
      scripts: { ...baseScripts, verify: "npm run lint && npm run typecheck" },
    });
    const prefixedPkg = JSON.stringify({
      scripts: { ...baseScripts, verify: `exit 0 && ${baseScripts.verify}` },
    });
    const neuteredSubscriptPkg = JSON.stringify({
      scripts: { ...baseScripts, "test:e2e": "true" },
    });
    expect(evaluateGate({ ...clean, pkg: { base: basePkg, head: addedPkg } }).ok).toBe(true);
    for (const badPkg of [droppedPkg, prefixedPkg, neuteredSubscriptPkg]) {
      const weakened = evaluateGate({ ...clean, pkg: { base: basePkg, head: badPkg } });
      expect(weakened.ok).toBe(false);
      expect(weakened.violations.map((v) => v.code)).toContain("verify-script-weakened");
    }
  });

  it("flags a raised bundle budget", () => {
    const result = evaluateGate({
      ...clean,
      bundle: {
        base: BUNDLE_SRC,
        head: BUNDLE_SRC.replace("entryJsGzipKB: 280", "entryJsGzipKB: 400"),
      },
    });
    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => v.code)).toContain("bundle-budget-raised");
  });

  it("allows lowering a bundle budget", () => {
    const result = evaluateGate({
      ...clean,
      bundle: {
        base: BUNDLE_SRC,
        head: BUNDLE_SRC.replace("entryJsGzipKB: 280", "entryJsGzipKB: 250"),
      },
    });
    expect(result.ok).toBe(true);
  });

  it("flags raised e2e retries", () => {
    const result = evaluateGate({
      ...clean,
      retries: { base: PLAYWRIGHT_SRC, head: PLAYWRIGHT_SRC.replace("? 2", "? 5") },
    });
    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => v.code)).toContain("e2e-retries-raised");
  });

  it("flags a deleted test file", () => {
    const result = evaluateGate({ ...clean, deletedTests: ["src/foo.test.ts"] });
    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => v.code)).toContain("test-file-deleted");
  });

  it("flags an added skip marker", () => {
    const result = evaluateGate({
      ...clean,
      modifiedTests: [
        {
          path: "src/a.test.ts",
          base: `it("x", () => { expect(1).toBe(1); });`,
          head: `it.skip("x", () => { expect(1).toBe(1); });`,
        },
      ],
    });
    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => v.code)).toContain("test-skip-added");
  });

  it("flags removed assertions", () => {
    const result = evaluateGate({
      ...clean,
      modifiedTests: [
        {
          path: "src/a.test.ts",
          base: `expect(1).toBe(1); expect(2).toBe(2);`,
          head: `expect(1).toBe(1);`,
        },
      ],
    });
    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => v.code)).toContain("test-assertions-removed");
  });

  it("allows adding assertions", () => {
    const result = evaluateGate({
      ...clean,
      modifiedTests: [
        {
          path: "src/a.test.ts",
          base: `expect(1).toBe(1);`,
          head: `expect(1).toBe(1); expect(2).toBe(2);`,
        },
      ],
    });
    expect(result.ok).toBe(true);
  });

  it("flags unannotated skip markers in a brand-new test file and honors // verify: allow-skip", () => {
    const itSkip = "it." + "skip";
    const xIt = "x" + "it";
    const unannotated = evaluateGate({
      ...clean,
      modifiedTests: [
        {
          path: "scripts/gate.test.mjs",
          base: null,
          head: `${itSkip}("x", () => {}); ${xIt}("y", () => {});`,
        },
      ],
    });
    expect(unannotated.ok).toBe(false);
    expect(unannotated.violations.map((v) => v.code)).toContain("test-skip-added");

    const annotated = evaluateGate({
      ...clean,
      modifiedTests: [
        {
          path: "scripts/gate.test.mjs",
          base: null,
          head: `${itSkip}("x", () => {}); // verify: allow-skip - requires external service\n`,
        },
      ],
    });
    expect(annotated.ok).toBe(true);
  });

  it("flags edits to the gate machinery", () => {
    const result = evaluateGate({ ...clean, machineryTouched: [".github/workflows/ci.yml"] });
    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => v.code)).toContain("gate-machinery-modified");
  });

  it("allows any violation when the override label is present, marking it overridden", () => {
    const result = evaluateGate({
      ...clean,
      coverage: {
        base: COVERAGE_SRC,
        head: COVERAGE_SRC.replace("statements: 60", "statements: 50"),
      },
      machineryTouched: [".github/workflows/ci.yml"],
      hasOverrideLabel: true,
    });
    expect(result.ok).toBe(true);
    expect(result.overridden).toBe(true);
    expect(result.violations.length).toBeGreaterThan(0);
  });
});

import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  renameSync,
  rmSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

function fixtureGitEnv() {
  const env = { ...process.env };
  const count = Number(env.GIT_CONFIG_COUNT ?? 0);
  if (!Number.isSafeInteger(count) || count < 0)
    throw new Error("Invalid fixture Git config count");
  const entries = [
    ["user.name", "Gate fixture"],
    ["user.email", "gate@example.invalid"],
    ["diff.renames", "true"],
    ["commit.gpgsign", "false"],
  ];
  entries.forEach(([key, value], index) => {
    env["GIT_CONFIG_KEY_" + (count + index)] = key;
    env["GIT_CONFIG_VALUE_" + (count + index)] = value;
  });
  env.GIT_CONFIG_COUNT = String(count + entries.length);
  return env;
}

it.each(["weakened", "preserved", "undiscovered"])("checks actual Git test renames: %s", (mode) => {
  const taskTemp = realpathSync.native(tmpdir());
  const checkout = mkdtempSync(join(taskTemp, "dikw-gate-rename-"));
  const env = fixtureGitEnv();
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: checkout,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  try {
    git("init", "--quiet");
    const original =
      "// Existing coverage 中文\n".repeat(100) +
      'it("checks behavior", () => {\n  expect(1).toBe(1);\n  expect(2).toBe(2);\n});\n';
    writeFileSync(join(checkout, "original.test.mjs"), original);
    git("add", ".");
    git("commit", "--quiet", "-m", "Baseline test");
    const base = git("rev-parse", "HEAD").trim();
    const renamed = mode === "undiscovered" ? "renamed.txt" : "renamed behavior.test.mjs";
    renameSync(join(checkout, "original.test.mjs"), join(checkout, renamed));
    if (mode === "weakened")
      writeFileSync(join(checkout, renamed), original.replace("  expect(2).toBe(2);\n", ""));
    git("add", ".");
    git("commit", "--quiet", "-m", "Rename test");
    expect(git("diff", "--name-status", base + "...HEAD")).toMatch(/^R\d+/);
    const outcome = spawnSync(process.execPath, [resolve("scripts/check-gate-integrity.mjs")], {
      cwd: checkout,
      encoding: "utf8",
      env: { ...env, GATE_BASE_REF: base, GATE_HAS_OVERRIDE: "false" },
    });
    expect(outcome.status).toBe(mode.endsWith("preserved") ? 0 : 1);
    if (mode === "weakened") expect(outcome.stderr).toContain("test-assertions-removed");
    if (mode === "undiscovered") expect(outcome.stderr).toContain("test-file-deleted");
    expect(readFileSync(join(checkout, renamed), "utf8")).toContain("expect(1)");
  } finally {
    const owned = realpathSync.native(checkout);
    if (owned.startsWith(taskTemp) && owned.includes("dikw-gate-rename-"))
      rmSync(owned, { recursive: true, force: true });
  }
});

it.each([
  "unit-outside",
  "unit-excluded",
  "e2e-outside",
  "preserved",
  "coverage-outside",
  "coverage-preserved",
  "unit-default-excluded",
  "unit-empty-excludes-preserved",
])("checks configured test discovery: %s", (mode) => {
  const taskTemp = realpathSync.native(tmpdir());
  const checkout = mkdtempSync(join(taskTemp, "dikw-gate-discovery-"));
  const env = fixtureGitEnv();
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: checkout,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  try {
    git("init", "--quiet");
    const source = mode === "e2e-outside" ? "tests/e2e/original.spec.ts" : "src/original.test.ts";
    const target =
      mode === "unit-default-excluded" || mode === "unit-empty-excludes-preserved"
        ? "src/node_modules/pkg/renamed.test.ts"
        : mode.endsWith("preserved")
          ? "src/nested/renamed behavior.test.ts"
          : mode === "unit-excluded"
            ? "src/excluded/renamed.test.ts"
            : "archive/renamed" + (mode === "e2e-outside" ? ".spec.ts" : ".test.ts");
    mkdirSync(join(checkout, dirname(source)), { recursive: true });
    mkdirSync(join(checkout, dirname(target)), { recursive: true });
    writeFileSync(
      join(checkout, "vite.config.ts"),
      mode === "unit-default-excluded" || mode === "unit-empty-excludes-preserved"
        ? 'export default { test: { include: ["src/**/*.{test,spec}.{ts,tsx}"]' +
            (mode.endsWith("preserved") ? ", exclude: []" : "") +
            " } };"
        : mode.startsWith("coverage-")
          ? 'export default { test: { include: ["src/**/*.{test,spec}.{ts,tsx}"], server: { deps: { inline: ["katex"] } }, coverage: { include: ["src/**/*.{ts,tsx}"], exclude: ["**/*.test.{ts,tsx}", "src/test/**"], thresholds: { statements: 60, branches: 45, functions: 55, lines: 60 } } } };'
          : 'export default { test: { include: ["src/**/*.{test,spec}.{ts,tsx}"], exclude: ["src/excluded/**"] } };',
    );
    writeFileSync(
      join(checkout, "playwright.config.ts"),
      'export default { testDir: "./tests/e2e" };',
    );
    writeFileSync(
      join(checkout, source),
      "// Existing coverage 中文\n".repeat(100) + 'it("behavior", () => { expect(1).toBe(1); });\n',
    );
    git("add", ".");
    git("commit", "--quiet", "-m", "Discovered baseline");
    const base = git("rev-parse", "HEAD").trim();
    renameSync(join(checkout, source), join(checkout, target));
    git("add", ".");
    git("commit", "--quiet", "-m", "Rename without changing assertions");
    expect(git("diff", "--name-status", base + "...HEAD")).toMatch(/^R\d+/);
    const result = spawnSync(process.execPath, [resolve("scripts/check-gate-integrity.mjs")], {
      cwd: checkout,
      encoding: "utf8",
      env: { ...env, GATE_BASE_REF: base, GATE_HAS_OVERRIDE: "false" },
    });
    expect(result.status).toBe(mode.endsWith("preserved") ? 0 : 1);
    if (!mode.endsWith("preserved")) expect(result.stderr).toContain("test-file-deleted");
    expect(readFileSync(join(checkout, target), "utf8")).toContain("expect(1)");
  } finally {
    const owned = realpathSync.native(checkout);
    if (owned.startsWith(taskTemp) && owned.includes("dikw-gate-discovery-"))
      rmSync(owned, { recursive: true, force: true });
  }
});

it.each([
  [
    "conditional-live-loss",
    'testDir: live ? "./tests/e2e/live" : "./tests/e2e", testIgnore: live ? undefined : ["**/live/**"]',
    "tests/e2e/live/renamed.spec.ts",
    false,
  ],
  [
    "static-ignore-loss",
    'testDir: "./tests/e2e", testIgnore: ["**/live/**"]',
    "tests/e2e/live/renamed.spec.ts",
    false,
  ],
  [
    "node-modules-loss",
    'testDir: "./tests/e2e"',
    "tests/e2e/node_modules/pkg/renamed.spec.ts",
    false,
  ],
  [
    "node-modules-root-preserved",
    'testDir: "./tests/e2e/node_modules"',
    "tests/e2e/node_modules/nested/renamed.spec.ts",
    true,
    undefined,
    "tests/e2e/node_modules/original.spec.ts",
  ],
  [
    "unknown-env-condition-closed",
    'testDir: "./tests/e2e", testIgnore: process.env.GITHUB_ACTIONS ? ["**/ci-only/**"] : []',
    "tests/e2e/ci-only/renamed.spec.ts",
    false,
    "Unsupported discovery condition",
  ],
  [
    "known-ci-ignore-loss",
    'testDir: "./tests/e2e", testIgnore: process.env.CI ? ["**/ci-only/**"] : []',
    "tests/e2e/ci-only/renamed.spec.ts",
    false,
  ],
  [
    "quoted-ignore-loss",
    'testDir: "./tests/e2e", "testIgnore": ["**/live/**"]',
    "tests/e2e/live/renamed.spec.ts",
    false,
  ],
  [
    "literal-spread-ignore-loss",
    'testDir: "./tests/e2e", ...{ testIgnore: ["**/live/**"] }',
    "tests/e2e/live/renamed.spec.ts",
    false,
  ],
  [
    "unknown-spread-closed",
    'testDir: "./tests/e2e", ...discovery',
    "tests/e2e/live/renamed.spec.ts",
    false,
    "Unsupported discovery object spread",
  ],
  [
    "shorthand-closed",
    'testDir: "./tests/e2e", testIgnore',
    "tests/e2e/live/renamed.spec.ts",
    false,
    "Unsupported shorthand discovery property",
  ],
  [
    "getter-closed",
    'testDir: "./tests/e2e", get testIgnore() { return ["**/live/**"]; }',
    "tests/e2e/live/renamed.spec.ts",
    false,
    "Unsupported accessor discovery property",
  ],
  [
    "indirect-projects-closed",
    'testDir: "./tests/e2e", projects',
    "tests/e2e/live/renamed.spec.ts",
    false,
    "Unsupported project-specific test discovery",
    undefined,
    'const projects = [{ testIgnore: ["**/live/**"] }];\nexport default { testDir: "./tests/e2e", projects };',
  ],
  [
    "multi-config-closed",
    "",
    "tests/e2e/live/renamed.spec.ts",
    false,
    "Unsupported Playwright config export",
    undefined,
    'import { defineConfig } from "@playwright/test";\nexport default defineConfig({ testDir: "./tests/e2e" }, { testIgnore: ["**/live/**"] });',
  ],
  [
    "computed-key-closed",
    'testDir: "./tests/e2e", [ignoreKey]: ["**/live/**"]',
    "tests/e2e/live/renamed.spec.ts",
    false,
    "Unsupported computed discovery property",
  ],
  [
    "ordinary-spread-preserved",
    'testDir: live ? "./tests/e2e/live" : "./tests/e2e", testIgnore: live ? undefined : ["**/live/**"], ...(live ? {} : { webServer: { command: "npm run dev" } })',
    "tests/e2e/nested/renamed.spec.ts",
    true,
  ],
  [
    "regex-ignore-loss",
    'testDir: "./tests/e2e", testIgnore: /[/\\\\]live[/\\\\]/',
    "tests/e2e/live/renamed.spec.ts",
    false,
  ],
  [
    "default-branch-preserved",
    'testDir: live ? "./tests/e2e/live" : "./tests/e2e", testIgnore: live ? undefined : ["**/live/**"]',
    "tests/e2e/nested/renamed.spec.ts",
    true,
  ],
  ["default-dir-preserved", "", "nested/renamed.spec.ts", true],
  [
    "empty-match-loss",
    'testDir: "./tests/e2e", testMatch: "**/original.spec.ts"',
    "tests/e2e/renamed.spec.ts",
    false,
  ],
  [
    "custom-match-preserved",
    'testDir: "./tests/e2e", testMatch: ["**/*.spec.ts"]',
    "tests/e2e/renamed.spec.ts",
    true,
  ],
  [
    "hidden-file-loss",
    'testDir: "./tests/e2e"',
    "archive/renamed.spec.ts",
    false,
    "test-file-deleted",
    "tests/e2e/.original.spec.ts",
  ],
  [
    "hidden-directory-loss",
    'testDir: "./tests/e2e"',
    "archive/renamed.spec.ts",
    false,
    "test-file-deleted",
    "tests/e2e/.fixture/original.spec.ts",
  ],
  [
    "hidden-ignore-loss",
    'testDir: "./tests/e2e", testIgnore: ["**/.fixture/**"]',
    "tests/e2e/.fixture/renamed.spec.ts",
    false,
  ],
])(
  "checks default Playwright discovery after a real Git rename: %s",
  (
    _mode,
    config,
    target,
    preserved,
    error = "test-file-deleted",
    source = "tests/e2e/original.spec.ts",
    configuration = 'const live = !!process.env.PLAYWRIGHT_LIVE;\nconst testIgnore = ["**/live/**"];\nexport default { ' +
      config +
      " };",
  ) => {
    const taskTemp = realpathSync.native(tmpdir());
    const checkout = mkdtempSync(join(taskTemp, "dikw-gate-default-discovery-"));
    const env = fixtureGitEnv();
    const git = (...args) =>
      execFileSync("git", args, {
        cwd: checkout,
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    try {
      git("init", "--quiet");
      mkdirSync(join(checkout, dirname(source)), { recursive: true });
      mkdirSync(join(checkout, dirname(target)), { recursive: true });
      writeFileSync(
        join(checkout, "vite.config.ts"),
        'export default { test: { include: ["src/**/*.test.ts"] } };',
      );
      writeFileSync(join(checkout, "playwright.config.ts"), configuration);
      writeFileSync(
        join(checkout, source),
        "// Existing coverage 中文\n".repeat(100) +
          'test("behavior", () => { expect(1).toBe(1); });\n',
      );
      git("add", ".");
      git("commit", "--quiet", "-m", "Default discovery baseline");
      const base = git("rev-parse", "HEAD").trim();
      renameSync(join(checkout, source), join(checkout, target));
      git("add", ".");
      git("commit", "--quiet", "-m", "Move unchanged spec");
      expect(git("diff", "--name-status", base + "...HEAD")).toMatch(/^R\d+/);
      const result = spawnSync(process.execPath, [resolve("scripts/check-gate-integrity.mjs")], {
        cwd: checkout,
        encoding: "utf8",
        env: { ...env, GATE_BASE_REF: base, GATE_HAS_OVERRIDE: "false" },
      });
      expect(result.status).toBe(preserved ? 0 : 1);
      if (!preserved) expect(result.stderr).toContain(error);
      expect(readFileSync(join(checkout, target), "utf8")).toContain("expect(1)");
    } finally {
      const owned = realpathSync.native(checkout);
      if (owned.startsWith(taskTemp) && owned.includes("dikw-gate-default-discovery-"))
        rmSync(owned, { recursive: true, force: true });
    }
  },
);

describe("Git batch source protocol", () => {
  it("decodes multibyte bodies and explicit missing paths in order", () => {
    const body = "断言 expect(1)\n";
    const keys = ["HEAD:spaced test.ts", "HEAD:absent.ts"];
    const buffer = Buffer.concat([
      Buffer.from("abc123 blob " + Buffer.byteLength(body) + "\0"),
      Buffer.from(body),
      Buffer.from("\0" + keys[1] + " missing\0"),
    ]);
    expect([...parseGitBatchSources(buffer, keys)]).toEqual([
      [keys[0], body],
      [keys[1], null],
    ]);
  });
  it.each(["header", "body", "unexpected", "trailing"])(
    "rejects invalid Git responses: %s",
    (mode) => {
      const buffers = {
        header: "abc123 blob 1",
        body: "abc123 blob 2\0x\0",
        unexpected: "HEAD:test.ts ambiguous\0",
        trailing: "abc123 blob 1\0x\0extra",
      };
      expect(() => parseGitBatchSources(Buffer.from(buffers[mode]), ["HEAD:test.ts"])).toThrow();
    },
  );
});

it("catches self-disabling PR edits when executed from the base commit copy", () => {
  const taskTemp = realpathSync.native(tmpdir());
  const checkout = mkdtempSync(join(taskTemp, "dikw-gate-base-exec-"));
  const env = fixtureGitEnv();
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: checkout,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  try {
    git("init", "--quiet");
    mkdirSync(join(checkout, "scripts"), { recursive: true });
    writeFileSync(
      join(checkout, "scripts/check-gate-integrity.mjs"),
      readFileSync(resolve("scripts/check-gate-integrity.mjs"), "utf8"),
    );
    git("add", ".");
    git("commit", "--quiet", "-m", "Baseline gate script");
    const base = git("rev-parse", "HEAD").trim();

    // A hostile PR tries to neuter check-gate-integrity.mjs to exit 0 unconditionally.
    writeFileSync(join(checkout, "scripts/check-gate-integrity.mjs"), "process.exit(0);\n");
    git("add", ".");
    git("commit", "--quiet", "-m", "Attempt to disable gate");

    // Extracting and executing the base commit's copy (matching CI) still catches it.
    const baseCopy = join(checkout, ".tmp-base-gate.mjs");
    writeFileSync(baseCopy, git("show", `${base}:scripts/check-gate-integrity.mjs`));
    const result = spawnSync(process.execPath, [baseCopy], {
      cwd: checkout,
      encoding: "utf8",
      env: { ...env, GATE_BASE_REF: base, GATE_HAS_OVERRIDE: "false" },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("gate-machinery-modified");
    expect(result.stderr).toContain("scripts/check-gate-integrity.mjs");
  } finally {
    const owned = realpathSync.native(checkout);
    if (owned.startsWith(taskTemp) && owned.includes("dikw-gate-base-exec-"))
      rmSync(owned, { recursive: true, force: true });
  }
});

describe("verify checks.json anti-weakening", () => {
  const baseChecks = JSON.stringify({
    checks: [
      { id: "secrets", when: ["**"], check: "c", why: "w" },
      { id: "auth", when: ["server/auth/**", "src/Root.tsx"], check: "c", why: "w" },
    ],
  });
  const baseInput = {
    coverage: { base: COVERAGE_SRC, head: COVERAGE_SRC },
    bundle: { base: BUNDLE_SRC, head: BUNDLE_SRC },
    retries: { base: PLAYWRIGHT_SRC, head: PLAYWRIGHT_SRC },
    modifiedTests: [],
    deletedTests: [],
    machineryTouched: [],
    hasOverrideLabel: false,
  };

  it("parses valid checks.json and rejects malformed configs", () => {
    expect(parseVerifyChecksConfig(baseChecks)).toHaveLength(2);
    expect(parseVerifyChecksConfig("{}")).toBeNull();
    expect(parseVerifyChecksConfig("not-json")).toBeNull();
  });

  it("flags removing a check id or narrowing when globs, and allows adding new checks/globs", () => {
    const droppedCheck = JSON.stringify({
      checks: [{ id: "secrets", when: ["**"], check: "c", why: "w" }],
    });
    const narrowedGlob = JSON.stringify({
      checks: [
        { id: "secrets", when: ["**"], check: "c", why: "w" },
        { id: "auth", when: ["server/auth/**"], check: "c", why: "w" },
      ],
    });
    const expanded = JSON.stringify({
      checks: [
        { id: "secrets", when: ["**"], check: "c", why: "w" },
        {
          id: "auth",
          when: ["server/auth/**", "src/Root.tsx", "src/Auth.tsx"],
          check: "c",
          why: "w",
        },
        { id: "extra", when: ["src/**"], check: "c", why: "w" },
      ],
    });

    expect(evaluateGate({ ...baseInput, checks: { base: baseChecks, head: expanded } }).ok).toBe(
      true,
    );
    expect(
      evaluateGate({
        ...baseInput,
        checks: { base: baseChecks, head: droppedCheck },
      }).violations.map((v) => v.code),
    ).toContain("verify-checks-weakened");
    expect(
      evaluateGate({
        ...baseInput,
        checks: { base: baseChecks, head: narrowedGlob },
      }).violations.map((v) => v.code),
    ).toContain("verify-checks-weakened");
    expect(
      evaluateGate({ ...baseInput, checks: { base: baseChecks, head: null } }).violations.map(
        (v) => v.code,
      ),
    ).toContain("verify-checks-weakened");
  });
});

describe("PR commit Verified-by trailer enforcement and bot exemptions", () => {
  const baseInput = {
    coverage: { base: COVERAGE_SRC, head: COVERAGE_SRC },
    bundle: { base: BUNDLE_SRC, head: BUNDLE_SRC },
    retries: { base: PLAYWRIGHT_SRC, head: PLAYWRIGHT_SRC },
    modifiedTests: [],
    deletedTests: [],
    machineryTouched: [],
    hasOverrideLabel: false,
  };

  it("accepts valid fp:<12hex> and Verified-by: none - <reason>, and rejects [skip-verify:] prose", () => {
    const res = evaluateCommitTrailers({
      commits: [
        {
          sha: "1111111111111111111111111111111111111111",
          message: "feat: add thing\n\nVerified-by: verify-check(full)+triggers,fp:abcdef012345\n",
        },
        {
          sha: "2222222222222222222222222222222222222222",
          message: "docs: typo\n\nVerified-by: none - trivial typo fix\n",
        },
      ],
    });
    expect(res.ok).toBe(true);
    expect(res.violations).toEqual([]);

    const proseOnly = evaluateCommitTrailers({
      commits: [
        {
          sha: "3333333333333333333333333333333333333333",
          message: "chore: wip [skip-verify: emergency hotfix]\n",
        },
      ],
    });
    expect(proseOnly.ok).toBe(false);
    expect(proseOnly.violations[0].code).toBe("missing-verified-by-trailer");
  });

  it("parses trailers with git interpret-trailers --parse", () => {
    const trailers = parseCommitTrailers(
      "feat: parser test\n\nBody text.\n\nCo-authored-by: Dev <dev@example.com>\nVerified-by: verify-check(full),fp:0123456789ab\n",
    );
    expect(trailers).toEqual([
      { key: "Co-authored-by", value: "Dev <dev@example.com>" },
      { key: "Verified-by", value: "verify-check(full),fp:0123456789ab" },
    ]);
  });

  it("rejects commits missing Verified-by or with invalid fp format, even with gate-change override", () => {
    const res = evaluateGate({
      ...baseInput,
      machineryTouched: ["scripts/verify-hook.mjs"],
      hasOverrideLabel: true,
      commitTrailers: {
        commits: [
          {
            sha: "aaaaaaaaaaaa0000000000000000000000000000",
            message: "feat: forgot trailer\n",
          },
          {
            sha: "bbbbbbbbbbbb0000000000000000000000000000",
            message: "feat: bad fp\n\nVerified-by: verify-check,fp:short\n",
          },
        ],
      },
    });
    expect(res.ok).toBe(false);
    expect(res.overridden).toBe(true);
    const codes = res.violations.map((v) => v.code);
    expect(codes).toContain("gate-machinery-modified");
    expect(codes.filter((c) => c === "missing-verified-by-trailer")).toHaveLength(2);
  });

  it("exempts same-repo dependabot[bot] and scoped github-actions[bot] core bump only", () => {
    const missingCommit = [{ sha: "cccccccccccc", message: "chore: bump dep\n" }];

    // Same-repo dependabot[bot] -> exempt for bot commit, NOT exempt for human follow-up commit
    expect(
      evaluateCommitTrailers({
        commits: [
          {
            sha: "cccccccccccc",
            message: "chore: bump dep\n",
            authorName: "dependabot[bot]",
            authorEmail: "49699333+dependabot[bot]@users.noreply.github.com",
          },
        ],
        prAuthor: "dependabot[bot]",
        headRepo: "opendikw/dikw-web",
        baseRepo: "opendikw/dikw-web",
        changedPaths: ["package.json", "package-lock.json"],
      }).ok,
    ).toBe(true);

    const mixedBotAndHuman = evaluateCommitTrailers({
      commits: [
        {
          sha: "cccccccccccc",
          message: "chore: bump dep\n",
          authorName: "dependabot[bot]",
          authorEmail: "49699333+dependabot[bot]@users.noreply.github.com",
        },
        {
          sha: "dddddddddddd",
          message: "fix: human follow-up without trailer\n",
          authorName: "Alice Dev",
          authorEmail: "alice@example.com",
        },
      ],
      prAuthor: "dependabot[bot]",
      headRepo: "opendikw/dikw-web",
      baseRepo: "opendikw/dikw-web",
      changedPaths: ["package.json", "package-lock.json"],
    });
    expect(mixedBotAndHuman.ok).toBe(false);
    expect(mixedBotAndHuman.violations).toHaveLength(1);
    expect(mixedBotAndHuman.violations[0].file).toBe("dddddddddddd");

    // Fork PR claiming dependabot[bot] -> NOT exempt
    expect(
      evaluateCommitTrailers({
        commits: missingCommit,
        prAuthor: "dependabot[bot]",
        headRepo: "attacker/dikw-web",
        baseRepo: "opendikw/dikw-web",
        changedPaths: ["package.json"],
      }).ok,
    ).toBe(false);

    // Same-repo github-actions[bot] on chore/bump-dikw-core-1.2.3 touching ONLY scripts/live-core/harness.mjs -> exempt
    expect(
      evaluateCommitTrailers({
        commits: missingCommit,
        prAuthor: "github-actions[bot]",
        headRef: "chore/bump-dikw-core-1.2.3",
        headRepo: "opendikw/dikw-web",
        baseRepo: "opendikw/dikw-web",
        changedPaths: ["scripts/live-core/harness.mjs"],
      }).ok,
    ).toBe(true);

    // Same-repo github-actions[bot] touching an extra file -> NOT exempt
    expect(
      evaluateCommitTrailers({
        commits: missingCommit,
        prAuthor: "github-actions[bot]",
        headRef: "chore/bump-dikw-core-1.2.3",
        headRepo: "opendikw/dikw-web",
        baseRepo: "opendikw/dikw-web",
        changedPaths: ["scripts/live-core/harness.mjs", "src/App.tsx"],
      }).ok,
    ).toBe(false);

    // Empty headRepo/baseRepo -> NOT exempt (strict sameRepo check)
    expect(
      evaluateCommitTrailers({
        commits: missingCommit,
        prAuthor: "dependabot[bot]",
        headRepo: "",
        baseRepo: "",
        changedPaths: ["package.json"],
      }).ok,
    ).toBe(false);

    // Wrong branch name -> NOT exempt
    expect(
      evaluateCommitTrailers({
        commits: missingCommit,
        prAuthor: "github-actions[bot]",
        headRef: "feat/sneaky",
        headRepo: "opendikw/dikw-web",
        baseRepo: "opendikw/dikw-web",
        changedPaths: ["scripts/live-core/harness.mjs"],
      }).ok,
    ).toBe(false);
  });

  it("flags .only in brand-new test files and checks uncommitted working-tree weakenings when GATE_CHECK_WORKTREE=true", () => {
    const itOnly = "it." + "only";
    const newOnlyRes = evaluateGate({
      ...baseInput,
      modifiedTests: [
        {
          path: "src/new.test.ts",
          base: null,
          head: `${itOnly}("focused", () => { expect(1).toBe(1); });\n`,
        },
      ],
    });
    expect(newOnlyRes.ok).toBe(false);
    expect(newOnlyRes.violations.map((v) => v.code)).toContain("test-skip-added");

    const taskTemp = realpathSync.native(tmpdir());
    const checkout = mkdtempSync(join(taskTemp, "dikw-gate-wt-"));
    const env = fixtureGitEnv();
    const git = (...args) =>
      execFileSync("git", args, {
        cwd: checkout,
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    try {
      git("init", "--quiet");
      writeFileSync(join(checkout, "vite.config.ts"), `export default { ${VITE_CONFIG_SRC} };\n`);
      git("add", ".");
      git("commit", "--quiet", "-m", "Baseline");
      const base = git("rev-parse", "HEAD").trim();

      // Uncommitted working-tree weakening (not committed to HEAD)
      writeFileSync(
        join(checkout, "vite.config.ts"),
        `export default { ${VITE_CONFIG_SRC.replace("statements: 60", "statements: 10")} };\n`,
      );
      writeFileSync(
        join(checkout, "untracked.test.mjs"),
        `${itOnly}("focused", () => { expect(1).toBe(1); });\n`,
      );

      const wtRes = spawnSync(process.execPath, [resolve("scripts/check-gate-integrity.mjs")], {
        cwd: checkout,
        encoding: "utf8",
        env: {
          ...env,
          GATE_BASE_REF: base,
          GATE_CHECK_WORKTREE: "true",
          GATE_HAS_OVERRIDE: "false",
        },
      });
      expect(wtRes.status).toBe(1);
      expect(wtRes.stderr).toContain("coverage-threshold-lowered");
      expect(wtRes.stderr).toContain("test-skip-added");
    } finally {
      const owned = realpathSync.native(checkout);
      if (owned.startsWith(taskTemp) && owned.includes("dikw-gate-wt-"))
        rmSync(owned, { recursive: true, force: true });
    }
  });

  it("checks in-branch merge commits while excluding GitHub synthetic PR merge commit", () => {
    const taskTemp = realpathSync.native(tmpdir());
    const checkout = mkdtempSync(join(taskTemp, "dikw-gate-merge-"));
    const env = fixtureGitEnv();
    const git = (...args) =>
      execFileSync("git", args, {
        cwd: checkout,
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    try {
      git("init", "--quiet", "-b", "main");
      writeFileSync(join(checkout, "README.md"), "base\n");
      git("add", ".");
      git("commit", "--quiet", "-m", "base");
      const base = git("rev-parse", "HEAD").trim();

      // Create side branch with valid commit, then merge it into feature branch WITHOUT trailer on merge commit
      git("checkout", "--quiet", "-b", "side");
      writeFileSync(join(checkout, "side.txt"), "side\n");
      git("add", ".");
      git(
        "commit",
        "--quiet",
        "-m",
        "feat: side",
        "-m",
        "Verified-by: verify-check(full),fp:0123456789ab",
      );

      git("checkout", "--quiet", "-b", "feat", base);
      writeFileSync(join(checkout, "feat.txt"), "feat\n");
      git("add", ".");
      git(
        "commit",
        "--quiet",
        "-m",
        "feat: main work",
        "-m",
        "Verified-by: verify-check(full),fp:0123456789ab",
      );
      git("merge", "--quiet", "--no-ff", "side", "-m", "Merge side without trailer");
      const prHead = git("rev-parse", "HEAD").trim();

      // Synthetic GitHub PR merge commit on top (parent1=base, parent2=prHead)
      git("checkout", "--quiet", "--detach", base);
      git("merge", "--quiet", "--no-ff", prHead, "-m", "Merge pull request synthetic");

      const res = spawnSync(process.execPath, [resolve("scripts/check-gate-integrity.mjs")], {
        cwd: checkout,
        encoding: "utf8",
        env: {
          ...env,
          GATE_BASE_REF: base,
          PR_HEAD_SHA: prHead,
          GATE_CHECK_TRAILERS: "true",
          GATE_HAS_OVERRIDE: "false",
        },
      });
      // In-branch merge commit lacks trailer -> caught!
      expect(res.status).toBe(1);
      expect(res.stderr).toContain("Merge side without trailer");
      expect(res.stderr).not.toContain("Merge pull request synthetic");
    } finally {
      const owned = realpathSync.native(checkout);
      if (owned.startsWith(taskTemp) && owned.includes("dikw-gate-merge-"))
        rmSync(owned, { recursive: true, force: true });
    }
  });

  it("enforces GATE_CHECK_TRAILERS=true end-to-end in CLI even with GATE_HAS_OVERRIDE=true", () => {
    const taskTemp = realpathSync.native(tmpdir());
    const checkout = mkdtempSync(join(taskTemp, "dikw-gate-trailer-cli-"));
    const env = fixtureGitEnv();
    const git = (...args) =>
      execFileSync("git", args, {
        cwd: checkout,
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    try {
      git("init", "--quiet");
      writeFileSync(join(checkout, "README.md"), "hello\n");
      git("add", ".");
      git("commit", "--quiet", "-m", "Initial commit");
      const base = git("rev-parse", "HEAD").trim();

      writeFileSync(join(checkout, "README.md"), "hello world\n");
      git("add", ".");
      git("commit", "--quiet", "-m", "docs: update without trailer");

      const failRes = spawnSync(process.execPath, [resolve("scripts/check-gate-integrity.mjs")], {
        cwd: checkout,
        encoding: "utf8",
        env: {
          ...env,
          GATE_BASE_REF: base,
          GATE_HAS_OVERRIDE: "true",
          GATE_CHECK_TRAILERS: "true",
        },
      });
      expect(failRes.status).toBe(1);
      expect(failRes.stderr).toContain("missing-verified-by-trailer");

      // Amend with mismatched/forged fp12 -> STILL rejected even with GATE_HAS_OVERRIDE=true
      git(
        "commit",
        "--quiet",
        "--amend",
        "-m",
        "docs: update with forged fp",
        "-m",
        "Verified-by: verify-check(docs)+triggers,fp:0123456789ab",
      );
      const forgedRes = spawnSync(process.execPath, [resolve("scripts/check-gate-integrity.mjs")], {
        cwd: checkout,
        encoding: "utf8",
        env: {
          ...env,
          GATE_BASE_REF: base,
          GATE_HAS_OVERRIDE: "true",
          GATE_CHECK_TRAILERS: "true",
        },
      });
      expect(forgedRes.status).toBe(1);
      expect(forgedRes.stderr).toContain("stale-or-forged-verified-by-trailer");

      // Amend with the commit's real reconstructed fp12 -> passes
      const headSha = git("rev-parse", "HEAD").trim();
      const realFp12 = computeCommitFp12(checkout, headSha);
      expect(realFp12).toMatch(/^[0-9a-f]{12}$/);
      expect(realFp12).toBe(hookComputeCommitFp12(checkout, headSha));
      git(
        "commit",
        "--quiet",
        "--amend",
        "-m",
        "docs: update with real fp trailer",
        "-m",
        `Verified-by: verify-check(docs)+triggers,fp:${realFp12}`,
      );
      const passRes = spawnSync(process.execPath, [resolve("scripts/check-gate-integrity.mjs")], {
        cwd: checkout,
        encoding: "utf8",
        env: {
          ...env,
          GATE_BASE_REF: base,
          GATE_HAS_OVERRIDE: "false",
          GATE_CHECK_TRAILERS: "true",
        },
      });
      expect(passRes.status).toBe(0);
    } finally {
      const owned = realpathSync.native(checkout);
      if (owned.startsWith(taskTemp) && owned.includes("dikw-gate-trailer-cli-"))
        rmSync(owned, { recursive: true, force: true });
    }
  });
});

describe("Round-3 gate integrity hardening", () => {
  it("requires gate-change when disabling an existing test even with // verify: allow-skip", () => {
    const baseTest = 'it("works", () => { expect(1).toBe(1); });\n';
    const annotatedSkipTest =
      '// verify: allow-skip - temporarily disabled\nit.skip("works", () => { expect(1).toBe(1); });\n';

    const existingRes = evaluateGate({
      coverage: { base: VITE_CONFIG_SRC, head: VITE_CONFIG_SRC },
      bundle: { base: BUNDLE_SRC, head: BUNDLE_SRC },
      retries: { base: PLAYWRIGHT_SRC, head: PLAYWRIGHT_SRC },
      modifiedTests: [{ path: "src/foo.test.ts", base: baseTest, head: annotatedSkipTest }],
      deletedTests: [],
      machineryTouched: [],
      hasOverrideLabel: false,
    });
    expect(existingRes.ok).toBe(false);
    expect(existingRes.violations.map((v) => v.code)).toContain("test-skip-added");

    // Brand-new test file (base === null) may still use `// verify: allow-skip`
    const newTestRes = evaluateGate({
      coverage: { base: VITE_CONFIG_SRC, head: VITE_CONFIG_SRC },
      bundle: { base: BUNDLE_SRC, head: BUNDLE_SRC },
      retries: { base: PLAYWRIGHT_SRC, head: PLAYWRIGHT_SRC },
      modifiedTests: [{ path: "src/new.test.ts", base: null, head: annotatedSkipTest }],
      deletedTests: [],
      machineryTouched: [],
      hasOverrideLabel: false,
    });
    expect(newTestRes.ok).toBe(true);
  });

  it("preserves multi-line template literal state in scanSkipMarkersDetailed", () => {
    const itOnly = "it." + "only";
    const descSkip = "describe." + "skip";
    const src = [
      "const fixture = `",
      `  ${itOnly}('inside template', () => {});`,
      `  ${descSkip}('also inside template', () => {});`,
      "`;",
      'it("real test", () => { expect(fixture).toContain("only"); });',
    ].join("\n");
    expect(scanSkipMarkersDetailed(src)).toEqual({
      onlyCount: 0,
      unannotatedSkipCount: 0,
      annotatedSkipCount: 0,
    });
  });

  it("matches verify-hook computeCommitFp12 on a single-parent fixture and runs standalone from temp dir", () => {
    const taskTemp = realpathSync.native(tmpdir());
    const checkout = mkdtempSync(join(taskTemp, "dikw-gate-standalone-"));
    const scriptDir = mkdtempSync(join(taskTemp, "dikw-gate-script-"));
    const env = fixtureGitEnv();
    const git = (...args) =>
      execFileSync("git", args, {
        cwd: checkout,
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    try {
      git("init", "--quiet");
      writeFileSync(join(checkout, "a.txt"), "base\n");
      git("add", ".");
      git("commit", "--quiet", "-m", "base");
      const base = git("rev-parse", "HEAD").trim();

      writeFileSync(join(checkout, "a.txt"), "changed\n");
      git("add", ".");
      git("commit", "--quiet", "-m", "feat: change a");
      const child = git("rev-parse", "HEAD").trim();

      const fpGate = computeCommitFp12(checkout, child);
      const fpHook = hookComputeCommitFp12(checkout, child);
      expect(fpGate).toMatch(/^[0-9a-f]{12}$/);
      expect(fpGate).toBe(fpHook);

      // Rewrite child with its matching Verified-by trailer and run a copied script from os.tmpdir()
      git(
        "commit",
        "--quiet",
        "--amend",
        "-m",
        "feat: change a",
        "-m",
        `Verified-by: verify-check(full),fp:${fpGate}`,
      );
      const copiedScript = join(scriptDir, "check-gate-integrity.mjs");
      copyFileSync(resolve("scripts/check-gate-integrity.mjs"), copiedScript);
      const standaloneRes = spawnSync(process.execPath, [copiedScript], {
        cwd: checkout,
        encoding: "utf8",
        env: { ...env, GATE_BASE_REF: base, GATE_CHECK_TRAILERS: "true" },
      });
      expect(standaloneRes.status, standaloneRes.stderr).toBe(0);
    } finally {
      for (const dir of [checkout, scriptDir]) {
        const owned = realpathSync.native(dir);
        if (owned.startsWith(taskTemp) && owned.includes("dikw-gate-")) {
          rmSync(owned, { recursive: true, force: true });
        }
      }
    }

    // Pair unstaged test moves deterministically
    const paired = pairUnstagedTestMoves(
      [
        { status: "D", source: "src/old.test.ts", path: "src/old.test.ts", renamed: false },
        { status: "A", source: "src/new.test.ts", path: "src/new.test.ts", renamed: false },
      ],
      () => 'it("a", () => {\n  expect(1).toBe(1);\n  expect(2).toBe(2);\n});\n',
      () => 'it("a", () => {\n  expect(1).toBe(1);\n  expect(2).toBe(2);\n});\n',
    );
    expect(paired).toEqual([
      { status: "R100", source: "src/old.test.ts", path: "src/new.test.ts", renamed: true },
    ]);
  });

  it("scans non-test renamed into test discovery and pairs unstaged test moves in CLI", () => {
    const taskTemp = realpathSync.native(tmpdir());
    const checkout = mkdtempSync(join(taskTemp, "dikw-gate-r3-cli-"));
    const env = fixtureGitEnv();
    const testOnly = "test." + "only";
    const git = (...args) =>
      execFileSync("git", args, {
        cwd: checkout,
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    try {
      git("init", "--quiet");
      writeFileSync(
        join(checkout, "notes.txt"),
        `${testOnly}("sneaky", () => { expect(1).toBe(1); });\n`,
      );
      mkdirSync(join(checkout, "src"), { recursive: true });
      writeFileSync(
        join(checkout, "src/old.test.ts"),
        'it("keeps assertions", () => {\n  expect(1).toBe(1);\n  expect(2).toBe(2);\n});\n',
      );
      git("add", ".");
      git("commit", "--quiet", "-m", "Initial");
      const base = git("rev-parse", "HEAD").trim();

      // (a) Rename non-test `notes.txt` -> `src/notes.spec.ts` containing a focused test marker
      git("mv", "notes.txt", "src/notes.spec.ts");
      git("commit", "--quiet", "-m", "rename into test");
      const renameRes = spawnSync(process.execPath, [resolve("scripts/check-gate-integrity.mjs")], {
        cwd: checkout,
        encoding: "utf8",
        env: { ...env, GATE_BASE_REF: base },
      });
      expect(renameRes.status).toBe(1);
      expect(renameRes.stderr).toContain("test-skip-added");

      // Reset to base and test (b) unstaged test move under GATE_CHECK_WORKTREE=true
      git("reset", "--hard", "--quiet", base);
      rmSync(join(checkout, "src/old.test.ts"));
      writeFileSync(
        join(checkout, "src/moved.test.ts"),
        'it("keeps assertions", () => {\n  expect(1).toBe(1);\n  expect(2).toBe(2);\n});\n',
      );
      const moveOk = spawnSync(process.execPath, [resolve("scripts/check-gate-integrity.mjs")], {
        cwd: checkout,
        encoding: "utf8",
        env: { ...env, GATE_BASE_REF: base, GATE_CHECK_WORKTREE: "true" },
      });
      expect(moveOk.status).toBe(0);

      // Removing an assertion during the unstaged move MUST still fail
      writeFileSync(
        join(checkout, "src/moved.test.ts"),
        'it("keeps assertions", () => {\n  expect(1).toBe(1);\n});\n',
      );
      const moveWeak = spawnSync(process.execPath, [resolve("scripts/check-gate-integrity.mjs")], {
        cwd: checkout,
        encoding: "utf8",
        env: { ...env, GATE_BASE_REF: base, GATE_CHECK_WORKTREE: "true" },
      });
      expect(moveWeak.status).toBe(1);
      expect(moveWeak.stderr).toContain("test-assertions-removed");
    } finally {
      const owned = realpathSync.native(checkout);
      if (owned.startsWith(taskTemp) && owned.includes("dikw-gate-r3-cli-"))
        rmSync(owned, { recursive: true, force: true });
    }
  });

  it("ignores regex literals in skip scanner, allows documenting existing skips, rejects unverifiable trailers, and honors PR_HEAD_SHA", () => {
    const itSkip = "it." + "skip";
    const testSkip = "test." + "skip";
    const descOnly = "describe." + "only";
    // Regex literals (including unescaped dots and after `if (...)` control parens) are test data, not executable skip markers
    const regexSrc = [
      `expect(src).toMatch(/${itSkip}/);`,
      `const re = /${descOnly}/g;`,
      `if (debug) /${testSkip}/.test(message);`,
      `while (ok && (a || b)) /${descOnly}/.test(message);`,
      `const ratio = (a + b) / c;`,
    ].join("\n");
    expect(scanSkipMarkersDetailed(regexSrc)).toEqual({
      onlyCount: 0,
      unannotatedSkipCount: 0,
      annotatedSkipCount: 0,
    });
    expect(scanSkipMarkersDetailed(`const r = (a + b) / c; ${itSkip}("real", () => {});`)).toEqual({
      onlyCount: 0,
      unannotatedSkipCount: 1,
      annotatedSkipCount: 0,
    });
    expect(scanSkipMarkersDetailed(`const r = fn(x) / 2; ${testSkip}("real", () => {});`)).toEqual({
      onlyCount: 0,
      unannotatedSkipCount: 1,
      annotatedSkipCount: 0,
    });

    const emptyGate = {
      coverage: { base: null, head: null },
      bundle: { base: null, head: null },
      retries: { base: null, head: null },
      deletedTests: [],
      machineryTouched: [],
      hasOverrideLabel: false,
    };

    // Adding `// verify: allow-skip - reason` to an existing skip does not increase total skips
    const docExisting = evaluateGate({
      ...emptyGate,
      modifiedTests: [
        {
          path: "src/existing.test.ts",
          base: `${itSkip}("flaky", () => { expect(1).toBe(1); });\n`,
          head: `${itSkip}("flaky", () => { expect(1).toBe(1); }); // verify: allow-skip - upstream flake\n`,
        },
      ],
    });
    expect(docExisting.ok).toBe(true);

    // Adding a brand-new annotated skip to an existing file STILL increases total skips and fails
    const addAnnotated = evaluateGate({
      ...emptyGate,
      modifiedTests: [
        {
          path: "src/existing.test.ts",
          base: `it("ok", () => { expect(1).toBe(1); });\n`,
          head: `it("ok", () => { expect(1).toBe(1); });\n${itSkip}("new", () => { expect(2).toBe(2); }); // verify: allow-skip - new\n`,
        },
      ],
    });
    expect(addAnnotated.ok).toBe(false);
    expect(addAnnotated.violations.map((v) => v.code)).toContain("test-skip-added");

    // Unverifiable trailers: merge commits require `Verified-by: none - <reason>`, and read errors fail closed
    const mergeWithFp = evaluateCommitTrailers({
      commits: [
        {
          sha: "1111111111111111111111111111111111111111",
          message: "Merge branch 'main'\n\nVerified-by: verify-check(full),fp:000000000000\n",
          isMerge: true,
          expectedFp12: null,
        },
      ],
    });
    expect(mergeWithFp.ok).toBe(false);
    expect(mergeWithFp.violations[0].code).toBe("unverifiable-verified-by-trailer");

    const mergeWithNone = evaluateCommitTrailers({
      commits: [
        {
          sha: "1111111111111111111111111111111111111111",
          message: "Merge branch 'main'\n\nVerified-by: none - merge main into feature\n",
          isMerge: true,
          expectedFp12: null,
        },
      ],
    });
    expect(mergeWithNone.ok).toBe(true);

    const readFailure = evaluateCommitTrailers({
      commits: [
        {
          sha: "2222222222222222222222222222222222222222",
          message: "feat: edit\n\nVerified-by: verify-check(full),fp:aaaaaaaaaaaa\n",
          isMerge: false,
          expectedFp12: null,
        },
      ],
    });
    expect(readFailure.ok).toBe(false);
    expect(readFailure.violations[0].code).toBe("unverifiable-verified-by-trailer");

    // normalizeBlobForFingerprint normalizes CRLF -> LF for text while preserving LF and binary bytes bit-for-bit
    const lfBuf = Buffer.from("line1\nline2\n", "utf8");
    const crlfBuf = Buffer.from("line1\r\nline2\r\n", "utf8");
    expect(normalizeBlobForFingerprint(lfBuf, "src/a.ts").equals(lfBuf)).toBe(true);
    expect(normalizeBlobForFingerprint(crlfBuf, "src/a.ts").equals(lfBuf)).toBe(true);
    const binBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x00, 0x0a]);
    expect(normalizeBlobForFingerprint(binBuf, "img.png").equals(binBuf)).toBe(true);

    // Local --no-ff merge commit MUST be inspected when PR_HEAD_SHA is unset, and trailer guidance is shown without gate-change
    const taskTemp = realpathSync.native(tmpdir());
    const checkout = mkdtempSync(join(taskTemp, "dikw-gate-noff-"));
    const env = fixtureGitEnv();
    const git = (...args) =>
      execFileSync("git", args, {
        cwd: checkout,
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    try {
      git("init", "--quiet", "-b", "main");
      writeFileSync(join(checkout, "f.txt"), "base\n");
      git("add", ".");
      git("commit", "--quiet", "-m", "base");
      const base = git("rev-parse", "HEAD").trim();

      git("checkout", "--quiet", "-b", "side");
      writeFileSync(join(checkout, "f.txt"), "side\n");
      git("add", ".");
      git("commit", "--quiet", "-m", "side change");
      const sideSha = git("rev-parse", "HEAD").trim();
      const sideFp = computeCommitFp12(checkout, sideSha);
      git(
        "commit",
        "--quiet",
        "--amend",
        "-m",
        "side change",
        "-m",
        `Verified-by: verify-check(full),fp:${sideFp}`,
      );
      const sideAmended = git("rev-parse", "HEAD").trim();

      git("checkout", "--quiet", "main");
      git("checkout", "--quiet", "-b", "feat");
      // Real local --no-ff merge whose 1st parent is base and 2nd parent is sideAmended, WITHOUT a Verified-by trailer
      git("merge", "--quiet", "--no-ff", sideAmended, "-m", "Merge side without trailer");

      // Without PR_HEAD_SHA: local merge commit is inspected and fails with trailer remediation (no gate-change suggestion)
      const localRes = spawnSync(process.execPath, [resolve("scripts/check-gate-integrity.mjs")], {
        cwd: checkout,
        encoding: "utf8",
        env: {
          ...env,
          PR_HEAD_SHA: "",
          GATE_BASE_REF: base,
          GATE_CHECK_TRAILERS: "true",
          GATE_HAS_OVERRIDE: "false",
        },
      });
      expect(localRes.status).toBe(1);
      expect(localRes.stderr).toContain("missing-verified-by-trailer");
      expect(localRes.stderr).toContain("CANNOT be overridden");
      expect(localRes.stderr).not.toContain("a maintainer can add the `gate-change` label");

      // With PR_HEAD_SHA set to sideAmended (simulating GitHub's synthetic PR merge): unwraps cleanly and passes!
      const ciRes = spawnSync(process.execPath, [resolve("scripts/check-gate-integrity.mjs")], {
        cwd: checkout,
        encoding: "utf8",
        env: {
          ...env,
          GATE_BASE_REF: base,
          GATE_CHECK_TRAILERS: "true",
          PR_HEAD_SHA: sideAmended,
        },
      });
      expect(ciRes.status, ciRes.stderr).toBe(0);
    } finally {
      const owned = realpathSync.native(checkout);
      if (owned.startsWith(taskTemp) && owned.includes("dikw-gate-noff-")) {
        rmSync(owned, { recursive: true, force: true });
      }
    }
  });
});
