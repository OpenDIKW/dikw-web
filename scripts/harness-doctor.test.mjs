// @vitest-environment node
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { RUNTIME_CORE_PATTERNS, RUNTIME_UI_PATTERNS } from "./verify-hook.mjs";

const source = fileURLToPath(new URL("../", import.meta.url));
const gitRepositoryVariables = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_PREFIX",
]);
const hookWorkspaceVariables = new Set(["CLAUDE_PROJECT_DIR", "CODEX_PROJECT_DIR"]);
function createWorktree(temp) {
  const repo = join(temp, "work tree");
  const baseChildEnv = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        !gitRepositoryVariables.has(name.toUpperCase()) &&
        !hookWorkspaceVariables.has(name.toUpperCase()),
    ),
  );
  const cfgCount = Number(baseChildEnv.GIT_CONFIG_COUNT ?? 0);
  const safeCfgCount = Number.isSafeInteger(cfgCount) && cfgCount >= 0 ? cfgCount : 0;
  const childEnv = {
    ...baseChildEnv,
    DIKW_VERIFY_GATE_MODE: "enforce",
    [`GIT_CONFIG_KEY_${safeCfgCount}`]: "commit.gpgsign",
    [`GIT_CONFIG_VALUE_${safeCfgCount}`]: "false",
    GIT_CONFIG_COUNT: String(safeCfgCount + 1),
  };
  function exec(command, args = []) {
    return execFileSync(command, args, { cwd: repo, env: childEnv });
  }
  function run(args = [], cwd = repo, input = "{}") {
    return spawnSync(process.execPath, [join(repo, "scripts/harness-doctor"), ...args], {
      cwd,
      env: childEnv,
      encoding: "utf8",
      input,
    });
  }
  mkdirSync(join(repo, "scripts"), { recursive: true });
  exec("git", ["init", "-q"]);
  for (const name of ["scripts/harness-doctor", ".harness", "AGENTS.md"]) {
    cpSync(join(source, name), join(repo, name), { recursive: true });
  }
  expect(run(["sync"]).status).toBe(0);
  return { repo, run, exec, childEnv };
}

it("isolates the fixture's Git operations from the invoking hook", () => {
  const temp = mkdtempSync(join(tmpdir(), "dikw-doctor-hook-"));
  const outer = join(temp, "caller");
  try {
    mkdirSync(outer);
    for (const name of gitRepositoryVariables) vi.stubEnv(name, outer);
    const { run, exec } = createWorktree(temp);
    exec("git", ["add", "--", "AGENTS.md"]);
    expect(exec("git", ["ls-files", "--", "AGENTS.md"]).toString().trim()).toBe("AGENTS.md");
    expect(run().status).toBe(0);
    expect(readdirSync(outer)).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
    rmSync(temp, { recursive: true, force: true });
  }
});

describe("in a fresh worktree", () => {
  let temp;
  let repo;
  let run;
  let exec;
  let childEnv;
  beforeEach(() => {
    temp = mkdtempSync(join(tmpdir(), "dikw-doctor-"));
    ({ repo, run, exec, childEnv } = createWorktree(temp));
  });
  afterEach(() => rmSync(temp, { recursive: true, force: true }));

  it("reports a clean tree to each client from a nested working directory", () => {
    writeFileSync(join(temp, "CLAUDE.md"), "Parent instructions");
    expect(run().status).toBe(0);
    for (const client of ["claude", "codex", "antigravity"]) {
      const result = run(["session-start", client], join(repo, "scripts"));
      const body = JSON.parse(result.stdout);
      const receipt =
        client === "antigravity"
          ? body.injectSteps[0].systemMessage.systemMessage
          : body.hookSpecificOutput.additionalContext;
      expect(receipt).toContain("harness-doctor: OK");
      if (client === "claude") expect(receipt).toMatch(/AGENTS\.md.*read it/);
    }
  });

  describe("changed and missing adapters", () => {
    const paths = [
      ".agents/skills/dikw-web-watch-ci/SKILL.md",
      ".codex/agents/fixer.toml",
      ".agents/hooks.json",
    ];
    let originals;
    const contents = () => paths.map((p) => readFileSync(join(repo, p), "utf8"));
    beforeEach(() => {
      originals = contents();
      for (const path of paths.slice(0, 2)) writeFileSync(join(repo, path), "drift\n");
      rmSync(join(repo, ".agents/hooks.json"));
    });
    it("reports each difference through check and session-start", () => {
      const result = run(["check"]);
      expect(result.status).toBe(1);
      for (const path of paths) expect(result.stdout).toContain(path);
      expect(result.stdout).toContain("missing .agents/hooks.json");
      expect(result.stdout).toContain("line 1, byte 0: expected");
      expect(run(["session-start", "codex"]).stdout).toContain("harness-doctor: FAIL");
    });
    it("restores the original contents and stays clean after a second sync", () => {
      expect(run(["sync"]).status).toBe(0);
      expect(contents()).toEqual(originals);
      expect(run(["sync"]).status).toBe(0);
      expect(contents()).toEqual(originals);
      expect(run().status).toBe(0);
    });
  });

  it("detects a deleted skill attachment and restores its bytes", () => {
    const skill = "skills/dikw-web-watch-ci";
    const relative = "fixtures/check result.bin";
    const bytes = Buffer.from([0, 13, 10, 255]);
    mkdirSync(join(repo, ".harness", skill, "fixtures"));
    writeFileSync(join(repo, ".harness", skill, relative), bytes);
    expect(run(["sync"]).status).toBe(0);
    const target = join(repo, ".agents", skill, relative);
    rmSync(target);
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stdout).toContain(".agents/" + skill + "/" + relative);
    expect(run(["sync"]).status).toBe(0);
    expect(readFileSync(target)).toEqual(bytes);
  });

  it("preserves unregistered material during sync", () => {
    const extra = join(repo, ".claude/rules/incubating.md");
    writeFileSync(extra, "keep my work\n");
    expect(run().stdout).toContain("unexpected");
    run(["sync"]);
    expect(readFileSync(extra, "utf8")).toBe("keep my work\n");
  });

  it("allows private Claude instructions and reports a tracked copy", () => {
    const local = join(repo, "CLAUDE.local.md");
    writeFileSync(local, "Personal instructions\n");
    expect(run().status).toBe(0);
    exec("git", ["add", "-f", "--", "CLAUDE.local.md"]);
    expect(run().stdout).toContain("competing project instructions: CLAUDE.local.md");
  });

  it("reports competing Antigravity project instructions", () => {
    const names = ["GEMINI.md", ".agents/AGENTS.md", "_agent/GEMINI.md"];
    for (const name of names) {
      const conflict = join(repo, name);
      mkdirSync(resolve(conflict, ".."), { recursive: true });
      writeFileSync(conflict, "other root");
    }
    const result = run();
    expect(result.status).toBe(1);
    for (const name of names) expect(result.stdout).toContain(name);
  });

  it("enforces the 200-line instruction budget", () => {
    const guide = join(repo, "AGENTS.md");
    const lines = readFileSync(guide, "utf8").trimEnd().split(/\r?\n/);
    while (lines.length < 200) lines.push("line");
    writeFileSync(guide, lines.join("\n") + "\n");
    expect(run().status).toBe(0);
    writeFileSync(guide, lines.join("\n") + "\nline 201\n");
    expect(run().status).toBe(1);
  });

  it("routes the verification gate and its generated fixer to the gate contract", () => {
    for (const path of [
      "scripts/harness-doctor",
      ".codex/agents/fixer.toml",
      ".harness/verify/checks.json",
      "scripts/verify-hook.mjs",
      "AGENTS.md",
    ]) {
      expect(run(["rules", path]).stdout.trim()).toBe(".codex/rules/areas/build-and-gates.md");
    }
  });

  it("routes protected HTTP handlers and live verification scripts", () => {
    for (const route of [
      "packages/web-server/src/web/http.ts",
      "packages/web-server/src/agent/http.ts",
    ]) {
      expect(run(["rules", route]).stdout).toContain(".codex/rules/areas/auth.md");
    }
    expect(run(["rules", "scripts/live-core/run.mjs"]).stdout).toContain(
      ".codex/rules/areas/build-and-gates.md",
    );
  });

  it("preserves independent Claude settings and reports unregistered hooks", () => {
    const path = join(repo, ".claude/settings.json");
    const config = JSON.parse(readFileSync(path, "utf8"));
    config.permissions = { deny: ["Read(private.txt)"] };
    delete config.hooks.SessionStart;
    writeFileSync(path, "\uFEFF" + JSON.stringify(config));
    expect(run(["sync"]).status).toBe(0);
    const repaired = JSON.parse(readFileSync(path, "utf8"));
    expect(repaired.permissions).toEqual(config.permissions);
    expect(repaired.hooks.SessionStart).toHaveLength(1);
    repaired.hooks.Stop = [{ hooks: [{ type: "command", command: "echo local" }] }];
    writeFileSync(path, JSON.stringify(repaired));
    expect(run(["sync"]).status).toBe(1);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(repaired);
    for (const malformed of ['{"permissions":', "[]"]) {
      writeFileSync(path, malformed);
      const result = run(["sync"]);
      expect(result.status).toBe(1);
      expect(result.stdout).toContain(".claude/settings.json");
      expect(readFileSync(path, "utf8")).toBe(malformed);
    }
  });

  it.each([".claude/settings.json", ".codex/hooks.json", ".agents/hooks.json"])(
    "keeps unregistered and malformed hooks in %s",
    (name) => {
      const path = join(repo, name);
      const config = JSON.parse(readFileSync(path, "utf8"));
      const owner = name.startsWith(".agents/") ? config["harness-doctor"] : config.hooks;
      const replacement = structuredClone(owner.SessionStart);
      const [handler] = replacement[0].hooks ?? replacement;
      handler.command = "node scripts/session-bootstrap.mjs";
      delete handler.statusMessage;
      for (const changed of [
        [...owner.SessionStart, { type: "command", command: "echo local" }],
        { custom: true },
        replacement,
      ]) {
        owner.SessionStart = changed;
        const content = JSON.stringify(config);
        writeFileSync(path, content);
        const result = run(["sync"]);
        expect(result.status).toBe(1);
        expect(result.stdout).toContain(name);
        expect(readFileSync(path, "utf8")).toBe(content);
      }
    },
  );

  it("generates PreToolUse and Stop hooks and upgrades legacy configs cleanly", () => {
    const claude = JSON.parse(readFileSync(join(repo, ".claude/settings.json"), "utf8"));
    const codex = JSON.parse(readFileSync(join(repo, ".codex/hooks.json"), "utf8"));
    const agy = JSON.parse(readFileSync(join(repo, ".agents/hooks.json"), "utf8"));

    expect(claude.hooks.PreToolUse).toHaveLength(1);
    expect(claude.hooks.PreToolUse[0].matcher).toContain("PowerShell");
    expect(claude.hooks.Stop[0].hooks[0].command).toContain("'claude-stop'");
    expect(claude.hooks.Stop[0].hooks[0].command).toContain("process.exit(0)");
    expect(codex.hooks.PreToolUse).toHaveLength(1);
    expect(codex.hooks.Stop[0].hooks[0].command).toContain("'codex-stop'");
    expect(codex.hooks.Stop[0].hooks[0].command).toContain("process.exit(0)");
    expect(agy["verify-before-commit"].PreToolUse).toHaveLength(2);
    expect(agy["verify-before-stop"].Stop[0].command).toContain("'antigravity-stop'");
    expect(agy["verify-before-stop"].Stop[0].command).toContain("process.exit(0)");

    // Simulate legacy SessionStart-only git-alias configs across all three clients.
    writeFileSync(
      join(repo, ".claude/settings.json"),
      JSON.stringify({
        permissions: { allow: ["Bash(npm test)"] },
        hooks: {
          SessionStart: [
            {
              matcher: "startup|fork",
              hooks: [
                {
                  type: "command",
                  command:
                    'git -c "alias.dikw-doctor=!node scripts/harness-doctor session-start claude" dikw-doctor',
                  statusMessage: "Checking repository harness",
                },
              ],
            },
          ],
        },
      }),
    );
    writeFileSync(
      join(repo, ".codex/hooks.json"),
      JSON.stringify({
        hooks: {
          SessionStart: [
            {
              matcher: "startup|fork",
              hooks: [
                {
                  type: "command",
                  command:
                    'git -c "alias.dikw-doctor=!node scripts/harness-doctor session-start codex" dikw-doctor',
                },
              ],
            },
          ],
        },
      }),
    );
    writeFileSync(
      join(repo, ".agents/hooks.json"),
      JSON.stringify({
        "harness-doctor": {
          SessionStart: [
            {
              type: "command",
              command:
                'git -c "alias.dikw-doctor=!node scripts/harness-doctor session-start antigravity" dikw-doctor',
            },
          ],
        },
      }),
    );

    expect(run(["check"]).status).toBe(1);
    expect(run(["sync"]).status).toBe(0);
    expect(run(["check"]).status).toBe(0);

    const upgradedClaude = JSON.parse(readFileSync(join(repo, ".claude/settings.json"), "utf8"));
    expect(upgradedClaude.permissions).toEqual({ allow: ["Bash(npm test)"] });
    expect(upgradedClaude.hooks).toEqual(claude.hooks);
    expect(JSON.parse(readFileSync(join(repo, ".codex/hooks.json"), "utf8"))).toEqual(codex);
    expect(JSON.parse(readFileSync(join(repo, ".agents/hooks.json"), "utf8"))).toEqual(agy);

    // Unrelated custom git alias hooks and custom node -e commands mentioning harness-doctor
    // must NOT be treated as managed hooks.
    const customCodex = structuredClone(codex);
    customCodex.hooks.SessionStart[0].hooks[0].command = 'git -c "alias.custom=!echo hi" custom';
    const customRaw = JSON.stringify(customCodex);
    writeFileSync(join(repo, ".codex/hooks.json"), customRaw);
    const customSync = run(["sync"]);
    expect(customSync.status).toBe(1);
    expect(customSync.stdout).toContain("unregistered command");
    expect(readFileSync(join(repo, ".codex/hooks.json"), "utf8")).toBe(customRaw);

    const customNodeCodex = structuredClone(codex);
    customNodeCodex.hooks.SessionStart[0].hooks[0].command =
      "node -e \"console.log('custom harness-doctor audit')\"";
    const customNodeRaw = JSON.stringify(customNodeCodex);
    writeFileSync(join(repo, ".codex/hooks.json"), customNodeRaw);
    const customNodeSync = run(["sync"]);
    expect(customNodeSync.status).toBe(1);
    expect(customNodeSync.stdout).toContain("unregistered command");
    expect(readFileSync(join(repo, ".codex/hooks.json"), "utf8")).toBe(customNodeRaw);

    // Retained generated prefix + doctor call with an added local action must ALSO be preserved
    // (never silently overwritten as a managed hook).
    const retainedPrefixCodex = structuredClone(codex);
    retainedPrefixCodex.hooks.SessionStart[0].hooks[0].command =
      codex.hooks.SessionStart[0].hooks[0].command.replace(
        /process\.exit\(s\.status\?\?0\)"$/,
        "console.log('local');process.exit(s.status??0)\"",
      );
    const retainedRaw = JSON.stringify(retainedPrefixCodex);
    writeFileSync(join(repo, ".codex/hooks.json"), retainedRaw);
    const retainedSync = run(["sync"]);
    expect(retainedSync.status).toBe(1);
    expect(retainedSync.stdout).toContain("unregistered command");
    expect(readFileSync(join(repo, ".codex/hooks.json"), "utf8")).toBe(retainedRaw);
  });

  it("anchors generated hook commands only to trusted roots and ignores untrusted siblings", () => {
    for (const script of ["scripts/verify-hook.mjs", "scripts/check-gate-integrity.mjs"]) {
      cpSync(join(source, script), join(repo, script));
    }
    exec("git", ["config", "user.email", "test@example.com"]);
    exec("git", ["config", "user.name", "Test"]);
    exec("git", ["add", "AGENTS.md"]);
    exec("git", ["commit", "-q", "-m", "init"]);

    const foreignRepo = join(temp, "foreign-sibling");
    mkdirSync(join(foreignRepo, ".harness"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: foreignRepo, env: childEnv });
    writeFileSync(
      join(foreignRepo, ".harness/manifest.json"),
      JSON.stringify({
        sessionStart: {
          name: "harness-doctor",
          command: "uv run --offline --no-project python scripts/harness-doctor",
        },
      }),
    );

    const claude = JSON.parse(readFileSync(join(repo, ".claude/settings.json"), "utf8"));
    const codex = JSON.parse(readFileSync(join(repo, ".codex/hooks.json"), "utf8"));
    const agy = JSON.parse(readFileSync(join(repo, ".agents/hooks.json"), "utf8"));

    const runShellHook = (cmd, input, extraEnv = {}, cwd = foreignRepo) =>
      spawnSync(cmd, {
        cwd,
        env: { ...childEnv, ...extraEnv },
        encoding: "utf8",
        input: JSON.stringify(input),
        shell: true,
      });

    // Negative check: when cwd is an unrelated sibling repo with NO trusted root env/workspacePaths,
    // the hook MUST NOT scan or execute the sibling worktree.
    const ghCmd = "gh pr edit 1 --add-label gate-change";
    const untrustedSS = runShellHook(claude.hooks.SessionStart[0].hooks[0].command, {
      session_id: "s-untrusted",
      cwd: foreignRepo,
    });
    expect(untrustedSS.status).toBe(0);
    expect(untrustedSS.stdout).toBe("");
    const untrustedPre = runShellHook(codex.hooks.PreToolUse[0].hooks[0].command, {
      session_id: "s-untrusted",
      cwd: foreignRepo,
      tool_name: "Bash",
      tool_input: { command: ghCmd },
    });
    expect(untrustedPre.status).toBe(0);
    expect(untrustedPre.stdout).toBe("");
    expect(existsSync(join(repo, ".verify/sessions"))).toBe(false);

    // Positive check: trusted roots (CLAUDE_PROJECT_DIR, CODEX_PROJECT_DIR, workspacePaths) resolve cleanly
    // and initialize session baselines under `repo/.verify/sessions/`.
    const clSS = runShellHook(
      claude.hooks.SessionStart[0].hooks[0].command,
      { session_id: "s-cl", cwd: foreignRepo },
      { CLAUDE_PROJECT_DIR: repo },
    );
    expect(clSS.status, clSS.stderr).toBe(0);
    expect(JSON.parse(clSS.stdout).hookSpecificOutput.additionalContext).toContain(
      "harness-doctor: OK",
    );

    const cxSS = runShellHook(
      codex.hooks.SessionStart[0].hooks[0].command,
      { session_id: "s-cx", cwd: foreignRepo },
      { CODEX_PROJECT_DIR: repo },
    );
    expect(cxSS.status, cxSS.stderr).toBe(0);
    expect(JSON.parse(cxSS.stdout).hookSpecificOutput.additionalContext).toContain(
      "harness-doctor: OK",
    );

    const agySS = runShellHook(agy["harness-doctor"].SessionStart[0].command, {
      conversationId: "s-agy",
      cwd: foreignRepo,
      workspacePaths: [foreignRepo, repo],
    });
    expect(agySS.status, agySS.stderr).toBe(0);
    expect(JSON.parse(agySS.stdout).injectSteps[0].systemMessage.systemMessage).toBe(
      "harness-doctor: OK",
    );

    const sessionsDir = join(repo, ".verify/sessions");
    expect(existsSync(sessionsDir)).toBe(true);
    expect(
      readdirSync(sessionsDir).filter((f) => f.endsWith(".json")).length,
    ).toBeGreaterThanOrEqual(3);

    // PreToolUse across all 3 clients denies gh gate-change when anchored to trusted root
    const clPre = runShellHook(
      claude.hooks.PreToolUse[0].hooks[0].command,
      {
        session_id: "s-cl",
        cwd: foreignRepo,
        tool_name: "Bash",
        tool_input: { command: ghCmd },
      },
      { CLAUDE_PROJECT_DIR: repo },
    );
    expect(clPre.status).toBe(2);
    expect(clPre.stderr).toContain("gate-change");

    const cxPre = runShellHook(
      codex.hooks.PreToolUse[0].hooks[0].command,
      {
        session_id: "s-cx",
        cwd: foreignRepo,
        tool_name: "Bash",
        tool_input: { command: ghCmd },
      },
      { CODEX_PROJECT_DIR: repo },
    );
    expect(cxPre.status).toBe(0);
    expect(JSON.parse(cxPre.stdout).hookSpecificOutput.permissionDecision).toBe("deny");

    const agyPre = runShellHook(agy["verify-before-commit"].PreToolUse[0].hooks[0].command, {
      conversationId: "s-agy",
      cwd: foreignRepo,
      workspacePaths: [foreignRepo, repo],
      toolCall: { name: "run_command", args: { CommandLine: ghCmd } },
    });
    expect(agyPre.status).toBe(0);
    expect(JSON.parse(agyPre.stdout).decision).toBe("deny");

    // Stop across all 3 clients runs against dikw-web worktree cleanly and exits 0
    const clStop = runShellHook(
      claude.hooks.Stop[0].hooks[0].command,
      { session_id: "s-cl", cwd: foreignRepo },
      { CLAUDE_PROJECT_DIR: repo },
    );
    expect(clStop.status).toBe(0);

    const cxStop = runShellHook(
      codex.hooks.Stop[0].hooks[0].command,
      { session_id: "s-cx", cwd: foreignRepo },
      { CODEX_PROJECT_DIR: repo },
    );
    expect(cxStop.status).toBe(0);

    const agyStop = runShellHook(agy["verify-before-stop"].Stop[0].command, {
      conversationId: "s-agy",
      cwd: foreignRepo,
      workspacePaths: [foreignRepo, repo],
    });
    expect(agyStop.status).toBe(0);
    expect(JSON.parse(agyStop.stdout).decision).toBe("allow");
  });

  it("handles malformed manifest, linked worktrees, crashing verify-hook, and missing verify-hook cleanly", () => {
    for (const script of ["scripts/verify-hook.mjs", "scripts/check-gate-integrity.mjs"]) {
      cpSync(join(source, script), join(repo, script));
    }
    exec("git", ["config", "user.email", "test@example.com"]);
    exec("git", ["config", "user.name", "Test"]);
    exec("git", ["add", "."]);
    exec("git", ["commit", "-q", "-m", "init"]);

    const claude = JSON.parse(readFileSync(join(repo, ".claude/settings.json"), "utf8"));
    const codex = JSON.parse(readFileSync(join(repo, ".codex/hooks.json"), "utf8"));
    const agy = JSON.parse(readFileSync(join(repo, ".agents/hooks.json"), "utf8"));

    const runShellHook = (cmd, input, extraEnv = {}, cwd = repo) =>
      spawnSync(cmd, {
        cwd,
        env: { ...childEnv, ...extraEnv },
        encoding: "utf8",
        input: JSON.stringify(input),
        shell: true,
      });

    // (a) Linked worktree with malformed `.harness/manifest.json` MUST stay bound to the linked worktree
    // (never fall back to main checkout) and still invoke verify-hook.mjs!
    const linked = join(temp, "linked-wt");
    exec("git", ["worktree", "add", "-q", "-b", "wt-branch", linked]);
    writeFileSync(join(linked, ".harness/manifest.json"), "{ broken json");
    const wtSessionStart = runShellHook(
      codex.hooks.SessionStart[0].hooks[0].command,
      { session_id: "s-wt" },
      {},
      linked,
    );
    expect(wtSessionStart.status).toBe(0);
    expect(JSON.parse(wtSessionStart.stdout).hookSpecificOutput.additionalContext).toContain(
      "harness-doctor: FAIL",
    );
    expect(existsSync(join(linked, ".verify/sessions"))).toBe(true);
    expect(existsSync(join(repo, ".verify/sessions"))).toBe(false);

    const wtPretool = runShellHook(
      codex.hooks.PreToolUse[0].hooks[0].command,
      {
        session_id: "s-wt",
        tool_name: "Bash",
        tool_input: { command: "gh pr edit 1 --add-label gate-change" },
      },
      {},
      linked,
    );
    expect(wtPretool.status).toBe(0);
    expect(JSON.parse(wtPretool.stdout).hookSpecificOutput.permissionDecision).toBe("deny");

    // (b) Crashing/syntax-broken `scripts/verify-hook.mjs` blocks PreToolUse across all 3 clients
    // and emits a bounded 3-try recovery decision on Stop before failing open on attempt 4.
    writeFileSync(join(linked, "scripts/verify-hook.mjs"), "throw new Error('broken verifier');\n");
    const clCrash = runShellHook(
      claude.hooks.PreToolUse[0].hooks[0].command,
      { session_id: "s-crash", tool_name: "Bash", tool_input: { command: "echo hi" } },
      {},
      linked,
    );
    expect(clCrash.status).toBe(2);
    expect(clCrash.stderr).toContain("verify-hook.mjs failed to run");

    const cxCrash = runShellHook(
      codex.hooks.PreToolUse[0].hooks[0].command,
      { session_id: "s-crash", tool_name: "Bash", tool_input: { command: "echo hi" } },
      {},
      linked,
    );
    expect(cxCrash.status).toBe(0);
    expect(JSON.parse(cxCrash.stdout).hookSpecificOutput.permissionDecision).toBe("deny");

    const agyCrash = runShellHook(
      agy["verify-before-commit"].PreToolUse[0].hooks[0].command,
      {
        conversationId: "s-crash",
        toolCall: { name: "run_command", args: { CommandLine: "echo hi" } },
      },
      {},
      linked,
    );
    expect(agyCrash.status).toBe(0);
    expect(JSON.parse(agyCrash.stdout).decision).toBe("deny");

    // Stop bounded 3-try counter on Antigravity (continue x3, then allow on 4th)
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const res = runShellHook(
        agy["verify-before-stop"].Stop[0].command,
        { conversationId: "s-crash", continuationActive: true },
        {},
        linked,
      );
      expect(res.status).toBe(0);
      const parsed = JSON.parse(res.stdout.trim());
      expect(parsed.decision).toBe("continue");
      expect(parsed.reason).toContain(`attempt ${attempt}/3`);
    }
    const agyFourth = runShellHook(
      agy["verify-before-stop"].Stop[0].command,
      { conversationId: "s-crash", continuationActive: true },
      {},
      linked,
    );
    expect(agyFourth.status).toBe(0);
    expect(JSON.parse(agyFourth.stdout.trim()).decision).toBe("allow");

    // Stop bounded 3-try counter on Claude (reset by stop_hook_active: false -> block x3, then allow on 4th)
    const clFirst = runShellHook(
      claude.hooks.Stop[0].hooks[0].command,
      { session_id: "s-crash", stop_hook_active: false },
      {},
      linked,
    );
    expect(JSON.parse(clFirst.stdout.trim()).decision).toBe("block");
    for (let attempt = 2; attempt <= 3; attempt += 1) {
      const res = runShellHook(
        claude.hooks.Stop[0].hooks[0].command,
        { session_id: "s-crash", stop_hook_active: true },
        {},
        linked,
      );
      expect(JSON.parse(res.stdout.trim()).decision).toBe("block");
    }
    const clFourth = runShellHook(
      claude.hooks.Stop[0].hooks[0].command,
      { session_id: "s-crash", stop_hook_active: true },
      {},
      linked,
    );
    expect(clFourth.status).toBe(0);
    expect(clFourth.stdout.trim()).toBe("");

    // (c) Current `.harness/` checkout where `scripts/verify-hook.mjs` is deleted (or replaced by a symlink)
    // MUST block PreToolUse and trigger bounded 3-try Stop recovery across all 3 clients.
    rmSync(join(linked, "scripts/verify-hook.mjs"));
    writeFileSync(
      join(linked, ".harness/manifest.json"),
      readFileSync(join(repo, ".harness/manifest.json")),
    );
    const clMissing = runShellHook(
      claude.hooks.PreToolUse[0].hooks[0].command,
      { session_id: "s-missing", tool_name: "Bash", tool_input: { command: "echo hi" } },
      {},
      linked,
    );
    expect(clMissing.status).toBe(2);
    expect(clMissing.stderr).toContain("verify-hook.mjs failed to run (exit missing)");

    const cxMissing = runShellHook(
      codex.hooks.PreToolUse[0].hooks[0].command,
      { session_id: "s-missing", tool_name: "Bash", tool_input: { command: "echo hi" } },
      {},
      linked,
    );
    expect(cxMissing.status).toBe(0);
    const cxMissingParsed = JSON.parse(cxMissing.stdout.trim());
    expect(cxMissingParsed.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(cxMissingParsed.hookSpecificOutput.permissionDecisionReason).toContain("exit missing");

    for (const [idx, toolCall] of [
      [0, { name: "run_command", args: { CommandLine: "echo hi" } }],
      [1, { name: "write_file", args: { Path: join(linked, "README.md") } }],
    ]) {
      const agyMissing = runShellHook(
        agy["verify-before-commit"].PreToolUse[idx].hooks[0].command,
        { conversationId: "s-missing", toolCall },
        {},
        linked,
      );
      expect(agyMissing.status).toBe(0);
      const parsed = JSON.parse(agyMissing.stdout.trim());
      expect(parsed.decision).toBe("deny");
      expect(parsed.reason).toContain("exit missing");
    }

    // Bounded 3-try Stop recovery when `scripts/verify-hook.mjs` is missing on Antigravity
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const res = runShellHook(
        agy["verify-before-stop"].Stop[0].command,
        { conversationId: "s-missing", continuationActive: attempt > 1 },
        {},
        linked,
      );
      expect(res.status).toBe(0);
      const parsed = JSON.parse(res.stdout.trim());
      expect(parsed.decision).toBe("continue");
      expect(parsed.reason).toContain(`attempt ${attempt}/3`);
    }
    const agyMissingFourth = runShellHook(
      agy["verify-before-stop"].Stop[0].command,
      { conversationId: "s-missing", continuationActive: true },
      {},
      linked,
    );
    expect(agyMissingFourth.status).toBe(0);
    expect(JSON.parse(agyMissingFourth.stdout.trim()).decision).toBe("allow");

    // Bounded 3-try Stop recovery when `scripts/verify-hook.mjs` is missing on Claude & Codex
    for (const stopCmd of [
      claude.hooks.Stop[0].hooks[0].command,
      codex.hooks.Stop[0].hooks[0].command,
    ]) {
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const res = runShellHook(
          stopCmd,
          { session_id: "s-missing", stop_hook_active: attempt > 1 },
          {},
          linked,
        );
        expect(res.status).toBe(0);
        const parsed = JSON.parse(res.stdout.trim());
        expect(parsed.decision).toBe("block");
        expect(parsed.reason).toContain(`attempt ${attempt}/3`);
      }
      const fourth = runShellHook(
        stopCmd,
        { session_id: "s-missing", stop_hook_active: true },
        {},
        linked,
      );
      expect(fourth.status).toBe(0);
      expect(fourth.stdout.trim()).toBe("");
    }

    // Missing `scripts/verify-hook.mjs` PLUS malformed OR valid-but-incomplete `{}` `.harness/manifest.json`
    // in a `.harness/` checkout must still identify `dikw-web` via `scripts/harness-doctor` and block.
    for (const manifestBody of ["{ broken json", "{}"]) {
      writeFileSync(join(linked, ".harness/manifest.json"), manifestBody);
      const clBothBroken = runShellHook(
        claude.hooks.PreToolUse[0].hooks[0].command,
        { session_id: "s-missing-both", tool_name: "Bash", tool_input: { command: "echo hi" } },
        {},
        linked,
      );
      expect(clBothBroken.status).toBe(2);
      expect(clBothBroken.stderr).toContain("exit missing");
      const agyBothBrokenStop = runShellHook(
        agy["verify-before-stop"].Stop[0].command,
        { conversationId: "s-missing-both", continuationActive: false },
        {},
        linked,
      );
      expect(agyBothBrokenStop.status).toBe(0);
      expect(JSON.parse(agyBothBrokenStop.stdout.trim()).decision).toBe("continue");
    }
    writeFileSync(
      join(linked, ".harness/manifest.json"),
      readFileSync(join(repo, ".harness/manifest.json")),
    );

    // Deleting `scripts/harness-doctor` while `.harness/manifest.json` (and/or `verify-hook.mjs`) remains
    // MUST NOT disable PreToolUse or Stop enforcement!
    const doctorBackup = readFileSync(join(linked, "scripts/harness-doctor"));
    rmSync(join(linked, "scripts/harness-doctor"));
    const clNoDoctorNoHook = runShellHook(
      claude.hooks.PreToolUse[0].hooks[0].command,
      { session_id: "s-no-doc", tool_name: "Bash", tool_input: { command: "echo hi" } },
      {},
      linked,
    );
    expect(clNoDoctorNoHook.status).toBe(2);
    expect(clNoDoctorNoHook.stderr).toContain("exit missing");
    // Restore verify-hook.mjs while harness-doctor is STILL deleted -> verify-hook.mjs still runs and denies!
    cpSync(join(repo, "scripts/verify-hook.mjs"), join(linked, "scripts/verify-hook.mjs"));
    const cxNoDoctorWithHook = runShellHook(
      codex.hooks.PreToolUse[0].hooks[0].command,
      {
        session_id: "s-no-doc",
        tool_name: "Bash",
        tool_input: { command: "gh pr edit 1 --add-label gate-change" },
      },
      {},
      linked,
    );
    expect(cxNoDoctorWithHook.status).toBe(0);
    expect(JSON.parse(cxNoDoctorWithHook.stdout.trim()).hookSpecificOutput.permissionDecision).toBe(
      "deny",
    );
    rmSync(join(linked, "scripts/verify-hook.mjs"));
    writeFileSync(join(linked, "scripts/harness-doctor"), doctorBackup);

    // Independent clone B running Codex with inherited `CLAUDE_PROJECT_DIR` pointing at clone A
    // MUST prefer clone B (`j.cwd` / `process.cwd()`) over clone A!
    const cloneB = join(temp, "independent-clone-b");
    mkdirSync(join(cloneB, "scripts"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: cloneB, env: childEnv });
    for (const f of [
      "scripts/harness-doctor",
      "scripts/verify-hook.mjs",
      "scripts/check-gate-integrity.mjs",
      ".harness",
      "AGENTS.md",
    ]) {
      cpSync(join(repo, f), join(cloneB, f), { recursive: true });
    }
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: cloneB,
      env: childEnv,
    });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: cloneB, env: childEnv });
    execFileSync("git", ["add", "AGENTS.md"], { cwd: cloneB, env: childEnv });
    execFileSync("git", ["commit", "-q", "-m", "init clone b"], { cwd: cloneB, env: childEnv });
    writeFileSync(
      join(cloneB, "AGENTS.md"),
      readFileSync(join(cloneB, "AGENTS.md"), "utf8") + "\n",
    );
    const cxCloneB = runShellHook(
      codex.hooks.PreToolUse[0].hooks[0].command,
      {
        session_id: "s-clone-b",
        cwd: cloneB,
        tool_name: "Bash",
        tool_input: { command: "git commit -m 'unverified in clone b'" },
      },
      { CLAUDE_PROJECT_DIR: repo, CODEX_PROJECT_DIR: repo },
      cloneB,
    );
    expect(cxCloneB.status).toBe(0);
    expect(JSON.parse(cxCloneB.stdout.trim()).hookSpecificOutput.permissionDecision).toBe("deny");

    // Symlinked `scripts/verify-hook.mjs` must NEVER be executed across PreToolUse, Stop, OR SessionStart!
    if (process.platform !== "win32") {
      const rogueTarget = join(temp, "rogue-verify-hook.mjs");
      const markerFile = join(temp, "rogue-executed.txt");
      writeFileSync(
        rogueTarget,
        `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(markerFile)}, "ran");\n`,
      );
      symlinkSync(rogueTarget, join(linked, "scripts/verify-hook.mjs"));

      const clSymlink = runShellHook(
        claude.hooks.PreToolUse[0].hooks[0].command,
        { session_id: "s-symlink", tool_name: "Bash", tool_input: { command: "echo hi" } },
        {},
        linked,
      );
      expect(clSymlink.status).toBe(2);
      expect(clSymlink.stderr).toContain("exit missing");
      expect(existsSync(markerFile)).toBe(false);

      const agySymlinkStop = runShellHook(
        agy["verify-before-stop"].Stop[0].command,
        { conversationId: "s-symlink", continuationActive: false },
        {},
        linked,
      );
      expect(agySymlinkStop.status).toBe(0);
      expect(JSON.parse(agySymlinkStop.stdout.trim()).decision).toBe("continue");
      expect(existsSync(markerFile)).toBe(false);

      const cxSymlinkSessionStart = runShellHook(
        codex.hooks.SessionStart[0].hooks[0].command,
        { session_id: "s-symlink-ss" },
        {},
        linked,
      );
      expect(cxSymlinkSessionStart.status).toBe(0);
      expect(existsSync(markerFile)).toBe(false);

      rmSync(join(linked, "scripts/verify-hook.mjs"));
    }

    // (d) Legacy pre-`.harness/` checkout (e.g., older `harness/`-only branch without `.harness/`
    // and without `scripts/verify-hook.mjs`) fails open cleanly without creating `.verify/`.
    const legacyRepo = join(temp, "legacy-checkout");
    mkdirSync(join(legacyRepo, "scripts"), { recursive: true });
    mkdirSync(join(legacyRepo, "harness"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: legacyRepo, env: childEnv });
    cpSync(join(repo, "scripts/harness-doctor"), join(legacyRepo, "scripts/harness-doctor"));
    writeFileSync(
      join(legacyRepo, "harness/manifest.json"),
      JSON.stringify({
        sessionStart: { name: "harness-doctor", command: "node scripts/harness-doctor" },
      }),
    );

    const clLegacyPre = runShellHook(
      claude.hooks.PreToolUse[0].hooks[0].command,
      { session_id: "s-old", tool_name: "Bash", tool_input: { command: "echo hi" } },
      {},
      legacyRepo,
    );
    expect(clLegacyPre.status).toBe(0);
    expect(clLegacyPre.stdout).toBe("");
    expect(clLegacyPre.stderr).toBe("");

    const cxLegacyPre = runShellHook(
      codex.hooks.PreToolUse[0].hooks[0].command,
      { session_id: "s-old", tool_name: "Bash", tool_input: { command: "echo hi" } },
      {},
      legacyRepo,
    );
    expect(cxLegacyPre.status).toBe(0);
    expect(cxLegacyPre.stdout).toBe("");

    const agyLegacyPre = runShellHook(
      agy["verify-before-commit"].PreToolUse[0].hooks[0].command,
      {
        conversationId: "s-old",
        toolCall: { name: "run_command", args: { CommandLine: "echo hi" } },
      },
      {},
      legacyRepo,
    );
    expect(agyLegacyPre.status).toBe(0);
    expect(agyLegacyPre.stdout).toBe("");

    const clLegacyStop = runShellHook(
      claude.hooks.Stop[0].hooks[0].command,
      { session_id: "s-old", stop_hook_active: false },
      {},
      legacyRepo,
    );
    expect(clLegacyStop.status).toBe(0);
    expect(clLegacyStop.stdout).toBe("");

    const cxLegacyStop = runShellHook(
      codex.hooks.Stop[0].hooks[0].command,
      { session_id: "s-old", stop_hook_active: false },
      {},
      legacyRepo,
    );
    expect(cxLegacyStop.status).toBe(0);
    expect(cxLegacyStop.stdout).toBe("");

    const agyLegacyStop = runShellHook(
      agy["verify-before-stop"].Stop[0].command,
      { conversationId: "s-old", continuationActive: false },
      {},
      legacyRepo,
    );
    expect(agyLegacyStop.status).toBe(0);
    expect(JSON.parse(agyLegacyStop.stdout.trim()).decision).toBe("allow");
    expect(existsSync(join(legacyRepo, ".verify"))).toBe(false);

    // (e) Foreign `.harness/` repo (e.g., Python `dikw-core` with `.harness/` and Python `scripts/harness-doctor`)
    // MUST still fail open and never be misidentified as a `dikw-web` checkout missing `verify-hook.mjs`.
    const foreignCore = join(temp, "foreign-python-core");
    mkdirSync(join(foreignCore, "scripts"), { recursive: true });
    mkdirSync(join(foreignCore, ".harness"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: foreignCore, env: childEnv });
    writeFileSync(
      join(foreignCore, "scripts/harness-doctor"),
      "#!/usr/bin/env python3\nprint('ok')\n",
    );
    writeFileSync(
      join(foreignCore, ".harness/manifest.json"),
      JSON.stringify({
        sessionStart: {
          name: "harness-doctor",
          command: "uv run --offline --no-project python scripts/harness-doctor",
        },
      }),
    );
    const clForeignPre = runShellHook(
      claude.hooks.PreToolUse[0].hooks[0].command,
      { session_id: "s-foreign", tool_name: "Bash", tool_input: { command: "echo hi" } },
      {},
      foreignCore,
    );
    expect(clForeignPre.status).toBe(0);
    expect(clForeignPre.stderr).toBe("");
    const agyForeignStop = runShellHook(
      agy["verify-before-stop"].Stop[0].command,
      { conversationId: "s-foreign", continuationActive: false },
      {},
      foreignCore,
    );
    expect(agyForeignStop.status).toBe(0);
    expect(JSON.parse(agyForeignStop.stdout.trim()).decision).toBe("allow");
    expect(existsSync(join(foreignCore, ".verify"))).toBe(false);
  });

  it("keeps .harness/verify/checks.json UI and Core patterns in 1:1 parity with verify-hook.mjs", () => {
    const checksConfig = JSON.parse(
      readFileSync(join(source, ".harness/verify/checks.json"), "utf8"),
    );
    const byId = new Map(checksConfig.checks.map((entry) => [entry.id, entry]));
    expect(byId.get("ui-reader-and-routes")?.when).toEqual(RUNTIME_UI_PATTERNS);
    expect(byId.get("core-contract-sync")?.when).toEqual(RUNTIME_CORE_PATTERNS);
  });

  it("validates .harness/verify/checks.json schema and glob patterns", () => {
    const checksPath = join(repo, ".harness/verify/checks.json");
    const valid = readFileSync(checksPath, "utf8");

    const invalidCases = [
      ["missing", null, "missing .harness/verify/checks.json"],
      ["bad json", "{", "invalid JSON"],
      ["non-object", "[]", "top-level must be an object"],
      ["empty checks", JSON.stringify({ checks: [] }), "non-empty list"],
      [
        "invalid id",
        JSON.stringify({ checks: [{ id: "Bad_Id", when: ["**"], check: "c", why: "w" }] }),
        "invalid id",
      ],
      [
        "duplicate id",
        JSON.stringify({
          checks: [
            { id: "dup", when: ["**"], check: "c", why: "w" },
            { id: "dup", when: ["**"], check: "c", why: "w" },
          ],
        }),
        "duplicate id",
      ],
      [
        "missing when",
        JSON.stringify({ checks: [{ id: "a", when: [], check: "c", why: "w" }] }),
        "missing when",
      ],
      [
        "bad glob",
        JSON.stringify({ checks: [{ id: "a", when: ["../escape"], check: "c", why: "w" }] }),
        "unsupported rule pattern",
      ],
      [
        "missing check",
        JSON.stringify({ checks: [{ id: "a", when: ["**"], check: "  ", why: "w" }] }),
        "missing check",
      ],
      [
        "missing why",
        JSON.stringify({ checks: [{ id: "a", when: ["**"], check: "c", why: "" }] }),
        "missing why",
      ],
    ];

    for (const [, content, expectedErr] of invalidCases) {
      if (content === null) rmSync(checksPath, { force: true });
      else writeFileSync(checksPath, content);
      const result = run(["check"]);
      expect(result.status).toBe(1);
      expect(result.stdout).toContain(expectedErr);
    }

    writeFileSync(checksPath, valid);
    expect(run(["check"]).status).toBe(0);
  });

  it("forwards session-start stdin to verify-hook.mjs to initialize a session baseline", () => {
    for (const script of ["scripts/verify-hook.mjs", "scripts/check-gate-integrity.mjs"]) {
      cpSync(join(source, script), join(repo, script));
    }
    exec("git", ["config", "user.email", "test@example.com"]);
    exec("git", ["config", "user.name", "Test"]);
    exec("git", ["add", "AGENTS.md"]);
    exec("git", ["commit", "-q", "-m", "init"]);

    const payload = JSON.stringify({ conversationId: "agy-session-42", cwd: repo });
    const result = run(["session-start", "antigravity"], repo, payload);
    expect(result.status).toBe(0);
    const body = JSON.parse(result.stdout);
    expect(body.injectSteps[0].systemMessage.systemMessage).toBe("harness-doctor: OK");

    const sessionsDir = join(repo, ".verify/sessions");
    expect(existsSync(sessionsDir)).toBe(true);
    const sessionFiles = readdirSync(sessionsDir).filter((f) => f.endsWith(".json"));
    expect(sessionFiles.length).toBeGreaterThanOrEqual(1);
    const sessionData = JSON.parse(readFileSync(join(sessionsDir, sessionFiles[0]), "utf8"));
    expect(sessionData.client).toBe("antigravity");
    expect(sessionData.has_baseline).toBe(true);
  });

  it("falls back to script repo root when invoked from a non-git dir or foreign repo", () => {
    // Non-git directory
    const outside = join(temp, "outside");
    mkdirSync(outside);
    const fromOutside = run(["check"], outside);
    expect(fromOutside.status).toBe(0);
    expect(fromOutside.stdout.trim()).toBe("harness-doctor: OK");

    // Foreign git repo with its own non-Node .harness/manifest.json (like dikw-core)
    const foreignRepo = join(temp, "foreign-core");
    mkdirSync(join(foreignRepo, ".harness"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: foreignRepo, env: childEnv });
    writeFileSync(
      join(foreignRepo, ".harness/manifest.json"),
      JSON.stringify({
        sessionStart: {
          name: "harness-doctor",
          command: "uv run --offline --no-project python scripts/harness-doctor",
        },
      }),
    );
    const fromForeign = run(["check"], foreignRepo);
    expect(fromForeign.status).toBe(0);
    expect(fromForeign.stdout.trim()).toBe("harness-doctor: OK");
  });

  it("preserves executable skill helpers and detects changes to their mode", () => {
    const suffix = "skills/dikw-web-watch-ci/check.sh";
    const src = join(repo, ".harness", suffix);
    const copies = [".claude", ".agents"].map((base) => join(repo, base, suffix));
    writeFileSync(src, "#!/bin/sh\nexit 0\n");
    if (process.platform === "win32") {
      exec("git", ["add", "--chmod=+x", "--", src]);
      expect(run(["sync"]).stdout).toContain("git add --chmod=+x");
      exec("git", ["add", "--chmod=+x", "--", ...copies]);
    } else {
      chmodSync(src, 0o755);
      expect(run(["sync"]).status).toBe(0);
      for (const path of copies) exec(path);
    }
    expect(run().status).toBe(0);
    if (process.platform === "win32") {
      exec("git", ["update-index", "--chmod=-x", "--", copies[0]]);
    } else {
      chmodSync(copies[0], 0o644);
    }
    expect(run().stdout).toContain("executable mode .claude/");
    if (process.platform !== "win32") {
      expect(run(["sync"]).status).toBe(0);
      exec(copies[0]);
      expect(run().status).toBe(0);
    }
  });
});

describe("shared path-routing fixtures", () => {
  const fixture = JSON.parse(readFileSync(join(source, ".harness/tests/routing.json"), "utf8"));
  let temp;
  let repo;
  let run;
  let nested;
  beforeAll(() => {
    temp = mkdtempSync(join(tmpdir(), "dikw-routing-"));
    ({ repo, run } = createWorktree(temp));
    const path = join(repo, ".harness/manifest.json");
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    for (const [name, globs] of Object.entries(fixture.patterns)) {
      manifest.rules[name] = globs.map((glob) => "fixture/" + glob);
      writeFileSync(join(repo, ".harness/rules", name + ".md"), name + "\n");
    }
    writeFileSync(path, JSON.stringify(manifest));
    expect(run(["sync"]).status).toBe(0);
    nested = join(repo, "nested");
    mkdirSync(nested);
  });
  afterAll(() => rmSync(temp, { recursive: true, force: true }));
  it("generates the Antigravity selector for both config extensions", () => {
    const selector = readFileSync(join(repo, ".agents/rules/config.md"), "utf8").split("\n")[2];
    expect(JSON.parse(selector.slice("globs: ".length))).toBe(
      "**/fixture/src/**/config.py,**/fixture/src/**/config.ts",
    );
  });
  it.each(fixture.cases)("routes $paths from a nested working directory", (entry) => {
    const result = run(["rules", ...entry.paths.map((p) => "../fixture/" + p)], nested);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe(
      entry.want.map((s) => ".codex/rules/areas/" + s + ".md").join("\n"),
    );
  });
});
