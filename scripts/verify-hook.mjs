#!/usr/bin/env node
// Verification gate engine, trigger evaluator, and evidence validator for dikw-web.
//
// Pure Node >=24 ESM with ZERO external npm dependencies so hooks execute in
// milliseconds across Claude Code, Codex, and Antigravity even before `npm ci`.
//
// Usage:
//   node scripts/verify-hook.mjs [--repo-root <path>] [--mode <off|observe|enforce>] <subcommand> ...
//
// Subcommands:
//   {claude,codex,antigravity}-session-start
//   {claude,codex,antigravity}-pretool
//   {claude,codex,antigravity}-stop
//   fingerprint
//   check
//   triggers [--base <ref>] [--allow-gate-change] [--json]
//   evidence-check [--base <ref>]

import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, win32 } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { countAssertions, normalizeBlobForFingerprint } from "./check-gate-integrity.mjs";

export const VERIFY_DIR_REL = ".verify";
export const STAMP_REL = ".verify/.verify-stamp.json";
export const SESSIONS_DIR_REL = ".verify/sessions";
export const GATE_LOG_REL = ".verify/gate.log";
export const EVIDENCE_REL = ".verify/evidence.md";
export const PROOF_DIR_REL = ".verify/proof";
export const NEEDS_HUMAN_REL = ".verify/NEEDS-HUMAN.md";
export const CHECKS_CONFIG_REL = ".harness/verify/checks.json";
export const LEGACY_CHECKS_CONFIG_REL = "harness/verify/checks.json";

export const ENV_MODE_VAR = "DIKW_VERIFY_GATE_MODE";
export const DEFAULT_MODE = "enforce";
export const MAX_SESSION_BLOCKS = 2;
export const MAX_STOP_BLOCKS = 3;
const ACTIVE_SESSION_MAX_AGE_MS = 7200 * 1000;
const MAX_NESTED_SHELL_DEPTH = 6;

export const REQUIRED_STAGES = {
  full: ["harness-doctor", "verify", "check:bundle", "check:gate"],
  docs: ["harness-doctor", "lint", "format:check", "build:packages", "gate-tests", "check:gate"],
};

// Clients whose file-edit tools are exhaustively covered by PreToolUse hooks.
// Codex is intentionally omitted so an unhooked `apply_patch` falls back to
// SessionStart baseline `rawDelta`.
const VERIFIED_EDIT_HOOK_CLIENTS = new Set(["claude", "antigravity"]);

export const LOCKED_GATE_PATTERNS = [
  "AGENTS.md",
  ".harness/manifest.json",
  ".harness/verify/**",
  ".harness/policies/**",
  ".harness/skills/dikw-web-verify/**",
  ".harness/rules/build-and-gates.md",
  ".harness/agents/fixer.md",
  ".harness/agents/fixer.json",
  "harness/agents/fixer.md",
  "harness/agents/fixer.json",
  ".agents/skills/dikw-web-verify/**",
  ".claude/skills/dikw-web-verify/**",
  ".agents/rules/build-and-gates.md",
  ".claude/rules/build-and-gates.md",
  ".codex/rules/areas/build-and-gates.md",
  ".codex/rules/default.rules",
  ".agents/agents/fixer.md",
  ".claude/agents/fixer.md",
  ".codex/agents/fixer.toml",
  ".agents/hooks.json",
  ".claude/settings.json",
  ".codex/hooks.json",
  "scripts/harness-doctor",
  "scripts/check-gate-integrity.mjs",
  "scripts/verify-hook.mjs",
  "scripts/verify-check.mjs",
  "scripts/harness-doctor.test.mjs",
  "scripts/check-gate-integrity.test.mjs",
  "scripts/verify-hook.test.mjs",
  "scripts/verify-check.test.mjs",
  "tests/e2e/harness.ts",
  "eslint.config.js",
  "docs/review-rubric.md",
  ".github/CODEOWNERS",
  ".github/workflows/**",
];

const CHECK_ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const TEST_FILE_RE = /\.(test|spec)\.(ts|tsx|mjs|js|mts|cts|jsx)$/;
const SKIP_MARKER_RE =
  /(?:\b(?:it|test|describe)\.(?:skip|only|todo)\b)|(?:\b(?:xit|xdescribe|xtest)\b)/g;
const ALLOW_SKIP_COMMENT_RE = /\/\/\s*verify:\s*allow-skip\s*-\s*(.+?)\s*$/i;
const CAT_HEREDOC_RE =
  /^\$\(\s*cat\s+<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*\2[ \t]*\r?\n?\)$/;
const VERIFIED_BY_NONE_RE = /^none\s*-\s*(\S.*)$/i;
const EVIDENCE_KEY_RE =
  /^(?:#{1,6}\s+|[-*]\s+)?(?:\*\*)?([A-Z][A-Z0-9-]*)(?:\*\*)?(?:\s*:\s*(.*)|\s*)$/;
const EVIDENCE_KNOWN_KEYS = new Set([
  "VERDICT",
  "HEAD-SHA",
  "TREE-FINGERPRINT",
  "TESTS",
  "TRIGGERED",
  "GATE-CHANGE",
  "E2E",
  "NOT-CHECKED",
  "VERIFIED-BY",
]);
const TRIGGER_ENTRY_RE =
  /(?<![A-Za-z0-9_-])([a-z0-9][a-z0-9-]*)\s*:\s*(PASS|FAIL|BLOCKED|SKIP(?:PED)?)\b/gi;
const TEST_FAILURE_PATTERNS = [
  /\b[1-9]\d*\s+(?:failed|errors?)\b/i,
  /\b(?:failed|errors?)\s*[:=]\s*[1-9]\d*\b/i,
];
const PROOF_PATH_RE = /(?:\.\/)?\.verify\/proof\/[^\s`'"<>)\],;]+/g;
const BACKTICK_TOKEN_RE = /`([^`\r\n]+)`/g;
const IMAGE_PROOF_EXT_RE = /\.(?:png|jpe?g|webp)$/i;

export const RUNTIME_UI_PATTERNS = [
  "src/{App,Root,main}.{ts,tsx}",
  "src/styles.css",
  "src/{components,pages,state,utils,config,migrations,telemetry}/**",
  "packages/web-ui/src/**",
  "packages/web-ui/styles/**",
  "public/**",
];
export const RUNTIME_CORE_PATTERNS = [
  "packages/web-client/src/core/**",
  "packages/web-client/src/types/index.ts",
  "packages/web-server/src/agent/{tools,adkTools,http,requestRouter}.ts",
  "packages/web-server/src/auth/{coreProxy,roles}.ts",
  "packages/web-server/src/runtime/profile.ts",
  "packages/web-ui/src/reader/markdown-runtime.ts",
  "src/pages/{GraphPage,OverviewPage,WikiPage,WisdomPage}.tsx",
  "src/utils/links.ts",
  "docs/core-contract.md",
  "scripts/smoke-core.mjs",
  "scripts/live-core/**",
  "tests/e2e/fixtures.ts",
  "tests/e2e/mockApi.ts",
  "tests/e2e/fixtures/**",
  "tests/fixtures/**",
];
const RUNTIME_SERVER_PATTERNS = ["server/**", "packages/web-server/**", "packages/web-client/**"];

const LAYER_MARKER_RE = {
  ui: /\b(?:ui|browser|playwright|light|dark|screenshot)\b/i,
  server: /\b(?:http|sse|curl|fetch|sidecar|bff|127\.0\.0\.1|localhost)\b/i,
  core: /(?:\b(?:smoke:core|smoke-core|live:verify|live-core|dikw-core)\b|\/v1(?:\/|\b))/i,
};

const SEPARATOR_CHARS = new Set([";", "&", "|", "\n"]);
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const GIT_FLAGS_WITH_ARG = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
]);
const COMMIT_SHORT_VALUE_FLAGS = new Set(["m", "F", "C", "c", "t"]);
const COMMIT_SHORT_OPTIONAL_VALUE_FLAGS = new Set(["S", "u"]);
const COMMIT_SHORT_KNOWN_BOOL_FLAGS = new Set([
  "q",
  "v",
  "s",
  "e",
  "n",
  "z",
  "o",
  "h",
  "a",
  "i",
  "p",
]);
const COMMIT_LONG_VALUE_FLAGS = new Set([
  "--message",
  "--file",
  "--reuse-message",
  "--reedit-message",
  "--fixup",
  "--squash",
  "--template",
  "--author",
  "--date",
  "--cleanup",
  "--trailer",
  "--pathspec-from-file",
]);
const COMMIT_LONG_OPTIONAL_VALUE_FLAGS = new Set(["--gpg-sign", "--untracked-files"]);
const COMMIT_LONG_KNOWN_BOOL_FLAGS = new Set([
  "--quiet",
  "--no-quiet",
  "--verbose",
  "--no-verbose",
  "--reset-author",
  "--no-reset-author",
  "--signoff",
  "--no-signoff",
  "--edit",
  "--no-edit",
  "--status",
  "--no-status",
  "--only",
  "--no-only",
  "--no-verify",
  "--verify",
  "--branch",
  "--no-branch",
  "--ahead-behind",
  "--no-ahead-behind",
  "--amend",
  "--no-amend",
  "--no-post-rewrite",
  "--post-rewrite",
  "--allow-empty",
  "--allow-empty-message",
  "--no-gpg-sign",
  "--no-untracked-files",
  "--pathspec-file-nul",
  "--no-pathspec-file-nul",
]);
const ADD_SAFE_LONG_FLAGS = new Set([
  "--all",
  "--update",
  "--verbose",
  "--no-dry-run",
  "--no-ignore-removal",
]);
const ADD_SAFE_SHORT_FLAGS = new Set(["A", "u", "v"]);
const SHELL_EXPANSION_CHARS = new Set(["$", "`", "*", "?", "[", "]", "{", "}", "~"]);
const GIT_LOCAL_ENV_VARS = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_PREFIX",
]);
const BENIGN_PRE_COMMIT_GIT = new Set([
  "add",
  "stage",
  "status",
  "diff",
  "log",
  "branch",
  "rev-parse",
]);
const BENIGN_PRE_COMMIT_CMDS = new Set(["cd", "echo", "printf", "pwd", "true"]);
const READONLY_SHELL_CMDS = new Set([
  "pwd",
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "grep",
  "rg",
  "which",
  "echo",
  "printf",
  "true",
  "false",
  "cd",
  "test",
  "[",
  "stat",
  "file",
]);
const READONLY_GIT_SUBCMDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "grep",
  "rev-parse",
  "ls-files",
  "merge-base",
  "cat-file",
  "rev-list",
  "describe",
  "symbolic-ref",
]);
const READONLY_VERIFY_HOOK_SUBCMDS = new Set([
  "fingerprint",
  "triggers",
  "check",
  "evidence-check",
]);
const READONLY_NPM_RUN_SCRIPTS = new Set([
  "lint",
  "format:check",
  "typecheck",
  "test",
  "test:coverage",
  "check:bundle",
  "check:gate",
]);
const FIND_MUTATING_FLAGS = new Set([
  "-delete",
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-fprint",
  "-fprint0",
  "-fprintf",
  "-fls",
]);
const POSIX_SHELL_EXES = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const PWSH_SHELL_EXES = new Set(["pwsh", "pwsh.exe", "powershell", "powershell.exe"]);
const REDIR_OP_RE = /^(?:\d*(?:>>|>&|>|<<<|<<|<&|<>|<)|&>>|&>)$/;
const PATCH_FILE_HEADER_RE =
  /^(?:\*\*\*\s+(?:Add|Update|Delete)\s+File:\s+|\*\*\*\s+Move to:\s+)(.+?)\s*$/gm;
const UNIFIED_DIFF_HEADER_RE = /^\+\+\+\s+(?:b\/)?([^\t\r\n]+)/gm;

// ---- basic helpers & atomic persistence ----------------------------------

function utcNowIso() {
  return new Date().toISOString();
}

function parseIsoMs(raw) {
  if (!raw || typeof raw !== "string") return null;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? null : ms;
}

function normalizeRel(rel) {
  let norm = String(rel || "").replaceAll("\\", "/");
  while (norm.startsWith("./")) norm = norm.slice(2);
  return norm;
}

function safeLstat(targetPath) {
  try {
    return lstatSync(targetPath);
  } catch (err) {
    if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) return null;
    throw err;
  }
}

export function isInternalPath(rel) {
  const norm = normalizeRel(rel);
  if (norm === ".verify" || norm.startsWith(".verify/")) return true;
  if (norm === ".loop-log.jsonl") return true;
  if (norm === ".claude/delivery" || norm.startsWith(".claude/delivery/")) return true;
  if (norm.startsWith(".claude/.verify-")) return true;
  return norm === ".claude/verify-gate-observe.jsonl";
}

/**
 * Walk every path component of `relPath` under `repoRoot` and throw if any
 * existing component (e.g., `.verify`, `.verify/sessions`, or the target file)
 * is a symbolic link or Windows junction.
 */
export function assertSafeVerifyPath(repoRoot, relPath) {
  const parts = normalizeRel(relPath)
    .split("/")
    .filter((p) => p && p !== ".");
  if (parts.length === 0 || parts.includes("..")) {
    throw new Error(`invalid verify path: ${relPath}`);
  }
  let cur = repoRoot;
  for (const part of parts) {
    cur = join(cur, part);
    const st = safeLstat(cur);
    if (st && st.isSymbolicLink()) {
      throw new Error(`refusing to access symlinked verify path: ${relPath}`);
    }
  }
  return cur;
}

export function revokeStamp(repoRoot) {
  const stampPath = assertSafeVerifyPath(repoRoot, STAMP_REL);
  rmSync(stampPath, { force: true });
}

function atomicWriteText(targetPath, text) {
  mkdirSync(dirname(targetPath), { recursive: true });
  const temp = join(dirname(targetPath), `.${basename(targetPath)}.${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, text, { encoding: "utf8", flag: "wx" });
    renameSync(temp, targetPath);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function resolveMode(raw = null) {
  const val = String(raw ?? process.env[ENV_MODE_VAR] ?? DEFAULT_MODE)
    .trim()
    .toLowerCase();
  if (val === "off" || val === "observe" || val === "enforce") return val;
  return DEFAULT_MODE;
}

function isLiteralPathspec(tok) {
  if (!tok) return false;
  for (const ch of tok) {
    if (SHELL_EXPANSION_CHARS.has(ch)) return false;
  }
  return true;
}

// ---- glob matching (same semantics as scripts/harness-doctor) ------------

export function expandGlob(pattern) {
  const group = /\{([^{}]+)\}/.exec(pattern);
  if (group) {
    return group[1]
      .split(",")
      .flatMap((opt) =>
        expandGlob(
          pattern.slice(0, group.index) + opt + pattern.slice(group.index + group[0].length),
        ),
      );
  }
  if (
    !pattern ||
    /[{},:\\[\]]/.test(pattern) ||
    pattern.split("/").some((s) => !s || s === "." || s === "..")
  ) {
    throw new Error("unsupported glob pattern: " + pattern);
  }
  return [pattern];
}

export function matchesGlob(filePath, pattern) {
  const norm = normalizeRel(filePath);
  const wildcards = { "**/": "(?:[^/]+/)*", "**": ".*", "*": "[^/]*", "?": "[^/]" };
  for (const expanded of expandGlob(pattern)) {
    const regex = expanded
      .split(/(\*\*\/|\*\*|\*|\?)/)
      .map((s) =>
        Object.hasOwn(wildcards, s) ? wildcards[s] : s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      )
      .join("");
    if (new RegExp("^" + regex + "$", "u").test(norm)) return true;
  }
  return false;
}

// ---- docs-only diff classification ---------------------------------------

const DOCS_ONLY_FORBIDDEN_EXT_RE =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts|css|scss|sass|less|html|htm|sh|bash|zsh|ps1|py|rb|rules)$/i;

const DOCS_ONLY_ALLOWED_PATTERNS = [
  "*.md",
  "docs/**",
  "packages/*/README.md",
  ".harness/README.md",
  ".harness/manifest.json",
  ".harness/rules/**",
  ".harness/skills/**",
  ".harness/agents/**",
  ".harness/verify/**",
  ".agents/rules/**",
  ".agents/skills/**",
  ".agents/agents/**",
  ".claude/rules/**",
  ".claude/skills/**",
  ".claude/agents/**",
  ".codex/rules/areas/**",
  ".codex/agents/**",
];

const DOCS_ONLY_DENIED_PATTERNS = [
  "src/**",
  "server/**",
  "packages/**",
  "scripts/**",
  "tests/**",
  "public/**",
  ".github/**",
  ".harness/policies/**",
  "harness/policies/**",
  ".codex/rules/*.rules",
  ".agents/hooks.json",
  ".claude/settings.json",
  ".codex/hooks.json",
  "Dockerfile",
  ".npmrc",
  "package*.json",
];

/**
 * Return true ONLY when `changedPaths` is non-empty and every path is strictly
 * Markdown/docs/non-code `.harness` adapter prose — never runtime/test/config/
 * script/workflow/hook/policy/code files.
 */
export function isDocsOnlyDiff(changedPaths) {
  if (!Array.isArray(changedPaths) || changedPaths.length === 0) return false;
  for (const raw of changedPaths) {
    const p = normalizeRel(raw);
    if (!p) return false;
    if (DOCS_ONLY_FORBIDDEN_EXT_RE.test(p)) return false;
    if (matchesGlob(p, "packages/*/README.md")) continue;
    if (DOCS_ONLY_DENIED_PATTERNS.some((pat) => matchesGlob(p, pat))) return false;
    if (!DOCS_ONLY_ALLOWED_PATTERNS.some((pat) => matchesGlob(p, pat))) return false;
  }
  return true;
}

// ---- shell parsing & PowerShell preprocessing ----------------------------

function unescapePowershellDoubleQuotedNewlines(command) {
  let out = "";
  let inSingle = false;
  let inDouble = false;
  let i = 0;
  const n = command.length;
  while (i < n) {
    const ch = command[i];
    if (inSingle) {
      if (command.startsWith("''", i)) {
        out += "''";
        i += 2;
        continue;
      }
      out += ch;
      if (ch === "'") inSingle = false;
      i += 1;
      continue;
    }
    if (inDouble) {
      if (command.startsWith("``", i)) {
        out += "``";
        i += 2;
        continue;
      }
      if (command.startsWith("`r`n", i)) {
        out += "\n";
        i += 4;
        continue;
      }
      if (command.startsWith("`n", i)) {
        out += "\n";
        i += 2;
        continue;
      }
      if (command.startsWith("`r", i)) {
        out += "\r";
        i += 2;
        continue;
      }
      if (ch === "`" && i + 1 < n) {
        out += command.slice(i, i + 2);
        i += 2;
        continue;
      }
      out += ch;
      if (ch === '"') inDouble = false;
      i += 1;
      continue;
    }
    if (ch === "`" && i + 1 < n) {
      out += command.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      out += ch;
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function splitLinesKeepEnds(str) {
  const lines = [];
  let start = 0;
  for (let i = 0; i < str.length; i++) {
    if (str[i] === "\n") {
      lines.push(str.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < str.length) lines.push(str.slice(start));
  return lines;
}

function extractInlineHeredocs(command, escape = "\\") {
  if (!command.includes("<<") || !command.includes("\n")) {
    return { rewritten: command, bodies: [] };
  }
  const lines = splitLinesKeepEnds(command);
  const outLines = [];
  const bodies = [];
  let inSingle = false;
  let inDouble = false;
  let idx = 0;
  const total = lines.length;

  while (idx < total) {
    const line = lines[idx];
    const pending = [];
    let rewritten = "";
    let i = 0;
    const n = line.length;
    let escaped = false;

    while (i < n) {
      const ch = line[i];
      if (escaped) {
        rewritten += ch;
        escaped = false;
        i += 1;
        continue;
      }
      if (inSingle) {
        if (escape === "`" && line.startsWith("''", i)) {
          rewritten += "''";
          i += 2;
          continue;
        }
        rewritten += ch;
        if (ch === "'") inSingle = false;
        i += 1;
        continue;
      }
      if (inDouble) {
        rewritten += ch;
        if (ch === escape) escaped = true;
        else if (ch === '"') inDouble = false;
        i += 1;
        continue;
      }
      if (ch === escape) {
        rewritten += ch;
        escaped = true;
        i += 1;
        continue;
      }
      if (ch === "'") {
        inSingle = true;
        rewritten += ch;
        i += 1;
        continue;
      }
      if (ch === '"') {
        inDouble = true;
        rewritten += ch;
        i += 1;
        continue;
      }
      if (ch === "#" && (i === 0 || " \t\r\n;&|()".includes(line[i - 1]))) {
        rewritten += line.slice(i);
        break;
      }
      if (line.startsWith("<<", i) && !line.startsWith("<<<", i)) {
        const m = /^<<(-?)[ \t]*(?:'([^'\r\n]+)'|"([^"\r\n]+)"|([A-Za-z_][A-Za-z0-9_-]*))/.exec(
          line.slice(i),
        );
        if (m) {
          const stripTabs = m[1] === "-";
          const delim = m[2] || m[3] || m[4] || "";
          const bodyIdx = bodies.length + pending.length;
          pending.push({ delim, stripTabs });
          rewritten += `<< __HEREDOC_${bodyIdx}__`;
          i += m[0].length;
          continue;
        }
      }
      rewritten += ch;
      i += 1;
    }

    outLines.push(rewritten);
    idx += 1;

    for (const { delim, stripTabs } of pending) {
      const bodyChunks = [];
      let found = false;
      while (idx < total) {
        const rawLine = lines[idx];
        idx += 1;
        const strippedNl = rawLine.replace(/\r?\n$/, "");
        const candidate = stripTabs ? strippedNl.replace(/^\t+/, "") : strippedNl;
        if (candidate === delim) {
          found = true;
          break;
        }
        bodyChunks.push(stripTabs ? rawLine.replace(/^\t+/, "") : rawLine);
      }
      if (!found) return { rewritten: command, bodies: [] };
      bodies.push(bodyChunks.join(""));
    }
  }

  return { rewritten: outLines.join(""), bodies };
}

function stripShellComments(command, escape = "\\") {
  let out = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let atWordStart = true;
  let i = 0;
  const n = command.length;
  while (i < n) {
    const ch = command[i];
    if (escaped) {
      out += ch;
      escaped = false;
      i += 1;
      continue;
    }
    if (inSingle) {
      if (escape === "`" && command.startsWith("''", i)) {
        out += "'" + escape + "''";
        i += 2;
        continue;
      }
      out += ch;
      if (ch === "'") inSingle = false;
      i += 1;
      continue;
    }
    if (
      atWordStart &&
      escape === "`" &&
      ch === escape &&
      (command.startsWith("\r\n", i + 1) || command.startsWith("\n", i + 1))
    ) {
      i += command[i + 1] === "\r" ? 3 : 2;
      continue;
    }
    if (inDouble) {
      out += ch;
      if (ch === escape) escaped = true;
      else if (ch === '"') inDouble = false;
      i += 1;
      continue;
    }
    if (ch === escape) {
      atWordStart = false;
      out += ch;
      escaped = true;
      i += 1;
      continue;
    }
    if (ch === "'") {
      atWordStart = false;
      inSingle = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '"') {
      atWordStart = false;
      inDouble = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "#" && (i === 0 || " \t\r\n;&|()".includes(command[i - 1]))) {
      while (i < n && command[i] !== "\n") i += 1;
      continue;
    }
    out += ch;
    atWordStart = " \t\r\n;&|<>()".includes(ch);
    i += 1;
  }
  return out;
}

/**
 * POSIX/PowerShell-compatible shell tokenizer returning null on unclosed quotes.
 * Emits separate operator tokens for `;`, `&`, `|`, `<`, `>`, `\n`, and unquoted
 * subshell `(` / `)` while keeping `$(...)` command substitutions intact and
 * attaching fd prefixes (`2>`, `2>&`) directly to redirection operators.
 */
function tokenizeShell(input, escape = "\\") {
  const tokens = [];
  let current = "";
  let hasToken = false;
  let inSingle = false;
  let inDouble = false;
  let cmdSubstDepth = 0;
  let cmdSubstSingle = false;
  let cmdSubstDouble = false;
  const punct = new Set([";", "&", "|", "<", ">", "\n"]);
  const ws = new Set([" ", "\t", "\r"]);

  const flush = () => {
    if (hasToken) {
      tokens.push(current);
      current = "";
      hasToken = false;
    }
  };

  let i = 0;
  const n = input.length;
  while (i < n) {
    const ch = input[i];

    // Inside unquoted `$(...)` command substitution: keep balanced as part of current token.
    if (cmdSubstDepth > 0) {
      if (cmdSubstSingle) {
        current += ch;
        if (ch === "'") cmdSubstSingle = false;
        i += 1;
        continue;
      }
      if (cmdSubstDouble) {
        if (ch === escape && i + 1 < n) {
          current += input.slice(i, i + 2);
          i += 2;
          continue;
        }
        current += ch;
        if (ch === '"') cmdSubstDouble = false;
        i += 1;
        continue;
      }
      if (ch === escape && i + 1 < n) {
        current += input.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (ch === "'") {
        cmdSubstSingle = true;
        current += ch;
        i += 1;
        continue;
      }
      if (ch === '"') {
        cmdSubstDouble = true;
        current += ch;
        i += 1;
        continue;
      }
      if (ch === "(") {
        cmdSubstDepth += 1;
        current += ch;
        i += 1;
        continue;
      }
      if (ch === ")") {
        cmdSubstDepth -= 1;
        current += ch;
        i += 1;
        continue;
      }
      current += ch;
      i += 1;
      continue;
    }

    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
        i += 1;
        continue;
      }
      current += ch;
      i += 1;
      continue;
    }
    if (inDouble) {
      if (ch === escape && i + 1 < n) {
        const next = input[i + 1];
        if (escape === "\\") {
          if (next === "\n") {
            i += 2;
            continue;
          }
          if (next === "\\" || next === '"' || next === "$" || next === "`") {
            current += next;
            i += 2;
            continue;
          }
          current += ch;
          i += 1;
          continue;
        }
        current += next;
        i += 2;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
        i += 1;
        continue;
      }
      current += ch;
      i += 1;
      continue;
    }

    if (ws.has(ch)) {
      flush();
      i += 1;
      continue;
    }
    if (ch === "$" && input[i + 1] === "(") {
      hasToken = true;
      current += "$(";
      cmdSubstDepth = 1;
      i += 2;
      continue;
    }
    if (ch === "(" || ch === ")") {
      flush();
      tokens.push(ch);
      i += 1;
      continue;
    }
    if (punct.has(ch)) {
      // Preserve fd-prefixed redirections like `2>&1` or `2>/tmp/err` as a single redir operator.
      let fdPrefix = "";
      if ((ch === ">" || ch === "<") && hasToken && /^\d+$/.test(current)) {
        fdPrefix = current;
        current = "";
        hasToken = false;
      } else {
        flush();
      }
      if (ch === "\n") {
        tokens.push("\n");
        i += 1;
        continue;
      }
      let op = ch;
      i += 1;
      while (i < n && punct.has(input[i]) && input[i] !== "\n") {
        const pair = op + input[i];
        if (
          pair === "&&" ||
          pair === "||" ||
          pair === "<<" ||
          pair === "<<<" ||
          pair === ">>" ||
          pair === "&>" ||
          pair === "&>>" ||
          pair === ">&" ||
          pair === "<&" ||
          pair === "<>" ||
          pair === ";;"
        ) {
          op = pair;
          i += 1;
        } else {
          break;
        }
      }
      tokens.push(fdPrefix + op);
      continue;
    }
    if (ch === escape) {
      if (i + 1 < n) {
        const next = input[i + 1];
        if (next === "\n") {
          i += 2;
          continue;
        }
        hasToken = true;
        current += next;
        i += 2;
        continue;
      }
      hasToken = true;
      current += ch;
      i += 1;
      continue;
    }
    if (ch === "'") {
      hasToken = true;
      inSingle = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      hasToken = true;
      inDouble = true;
      i += 1;
      continue;
    }
    hasToken = true;
    current += ch;
    i += 1;
  }

  if (inSingle || inDouble || cmdSubstDepth > 0) return null;
  flush();
  return tokens;
}

function isSeparator(tok) {
  if (!tok) return false;
  for (const ch of tok) {
    if (!SEPARATOR_CHARS.has(ch)) return false;
  }
  return true;
}

function splitShellSegmentsWithOpsAndHeredocs(command, { windowsShell = false } = {}) {
  const escape = windowsShell ? "`" : "\\";
  const prepped = windowsShell ? unescapePowershellDoubleQuotedNewlines(command) : command;
  const { rewritten, bodies } = extractInlineHeredocs(prepped, escape);
  const cleaned = stripShellComments(rewritten, escape);
  const tokens = tokenizeShell(cleaned, escape);
  if (tokens === null) return { segments: null, heredocBodies: bodies };

  const segments = [];
  let current = [];
  let pendingOp = null;
  const flushCurrent = () => {
    if (current.length > 0) {
      segments.push({ op: pendingOp, tokens: current });
      current = [];
    }
  };

  for (const tok of tokens) {
    if (tok === "(" || tok === ")") {
      flushCurrent();
      segments.push({ op: pendingOp, tokens: [tok] });
      pendingOp = tok;
      continue;
    }
    if (isSeparator(tok)) {
      const normOp = tok.replaceAll("\n", "") || "\n";
      if (current.length > 0) {
        flushCurrent();
        pendingOp = normOp;
      } else if (pendingOp === null || normOp !== "\n") {
        pendingOp = normOp;
      }
    } else {
      current.push(tok);
    }
  }
  flushCurrent();
  return { segments, heredocBodies: bodies };
}

/**
 * Strip redirection operators & targets (e.g. `>/tmp/log`, `2>&1`, `</dev/null`)
 * and group delimiters (`{`, `}`, `!`) from a segment's tokens while preserving
 * `hasOutputRedir` / `hasInputRedir` and returning any extracted redirection target paths.
 */
function stripSegmentRedirections(tokens) {
  let start = 0;
  while (start < tokens.length && (tokens[start] === "{" || tokens[start] === "!")) {
    start += 1;
  }
  let end = tokens.length;
  while (end > start && tokens[end - 1] === "}") {
    end -= 1;
  }

  const cleanTokens = [];
  const redirTargets = [];
  let hasOutputRedir = false;
  let hasInputRedir = false;

  for (let i = start; i < end; i++) {
    const tok = tokens[i];
    if (REDIR_OP_RE.test(tok)) {
      if (tok.includes(">")) hasOutputRedir = true;
      if (tok.includes("<")) hasInputRedir = true;
      if (i + 1 < end) {
        const target = tokens[i + 1];
        if (tok.includes(">") && !tok.endsWith(">&")) redirTargets.push(target);
        i += 1;
      }
      continue;
    }
    // Handle combined token like `2>&1` if produced by any fallback
    if (/^\d*>&\d+$/.test(tok) || /^\d*>&-$/.test(tok)) {
      hasOutputRedir = true;
      continue;
    }
    cleanTokens.push(tok);
  }
  return { cleanTokens, hasOutputRedir, hasInputRedir, redirTargets };
}

function extractSegmentHeredoc(tokens, heredocBodies) {
  if (!heredocBodies.length) return { tokens, heredocStdin: null };
  const cleaned = [];
  let foundBody = null;
  let idx = 0;
  while (idx < tokens.length) {
    if (
      tokens[idx] === "<<" &&
      idx + 1 < tokens.length &&
      tokens[idx + 1].startsWith("__HEREDOC_") &&
      tokens[idx + 1].endsWith("__")
    ) {
      const rawIdx = tokens[idx + 1].slice("__HEREDOC_".length, -2);
      if (/^\d+$/.test(rawIdx)) {
        const pos = Number(rawIdx);
        if (pos >= 0 && pos < heredocBodies.length) {
          foundBody = heredocBodies[pos];
          idx += 2;
          continue;
        }
      }
    }
    cleaned.push(tokens[idx]);
    idx += 1;
  }
  return { tokens: cleaned, heredocStdin: foundBody };
}

function stripEnvPrefix(tokens) {
  let idx = 0;
  let usesCustomGitEnv = false;
  while (
    idx < tokens.length &&
    (ENV_ASSIGN_RE.test(tokens[idx]) || tokens[idx] === "env" || tokens[idx] === "command")
  ) {
    if (ENV_ASSIGN_RE.test(tokens[idx])) {
      const varName = tokens[idx].split("=", 1)[0];
      if (GIT_LOCAL_ENV_VARS.has(varName)) usesCustomGitEnv = true;
    }
    idx += 1;
  }
  return { rest: tokens.slice(idx), usesCustomGitEnv };
}

function exeName(tok, windowsNames = false) {
  return windowsNames ? win32.basename(tok).toLowerCase() : basename(tok);
}

function segmentCommandName(tokens, { windowsNames = false } = {}) {
  const { rest } = stripEnvPrefix(tokens);
  if (!rest.length) return null;
  return exeName(rest[0], windowsNames);
}

function extractNestedShellScript(tokens, { windowsNames = false } = {}) {
  const { rest } = stripEnvPrefix(tokens);
  if (rest.length < 3) return null;
  const cmd = exeName(rest[0], windowsNames).toLowerCase();
  const args = rest.slice(1);

  if (POSIX_SHELL_EXES.has(cmd)) {
    for (let i = 0; i < args.length; i++) {
      const tok = args[i];
      if (tok === "--") break;
      if (
        tok === "-c" ||
        (tok.startsWith("-") && !tok.startsWith("--") && /^-[a-zA-Z]*c$/.test(tok))
      ) {
        if (i + 1 < args.length) return { script: args[i + 1], windowsShell: false };
        return null;
      }
      if (!tok.startsWith("-")) break;
    }
    return null;
  }

  if (PWSH_SHELL_EXES.has(cmd)) {
    for (let i = 0; i < args.length; i++) {
      const lower = args[i].toLowerCase();
      if (lower === "-c" || lower === "-command" || lower === "--command") {
        if (i + 1 < args.length) return { script: args.slice(i + 1).join(" "), windowsShell: true };
        return null;
      }
    }
  }
  return null;
}

function resolveMaybeRelative(baseDir, arg) {
  if (!baseDir) return arg;
  return isAbsolute(arg) ? arg : join(baseDir, arg);
}

function parseGitSegment(tokens, baseDir, { windowsNames = false } = {}) {
  const { rest, usesCustomGitEnv: envFlag } = stripEnvPrefix(tokens);
  let usesCustomGitEnv = envFlag;
  if (!rest.length) {
    return { subcmd: null, targetDir: baseDir, subArgs: [], usesCustomGitEnv, gitCwd: baseDir };
  }
  const exe = exeName(rest[0], windowsNames);
  const isGit = windowsNames ? exe === "git" || exe === "git.exe" : exe === "git";
  if (!isGit) {
    return { subcmd: null, targetDir: baseDir, subArgs: [], usesCustomGitEnv, gitCwd: baseDir };
  }

  let idx = 1;
  let effectiveDir = baseDir;
  let workTree = null;
  while (idx < rest.length) {
    const tok = rest[idx];
    if (tok === "-C" && idx + 1 < rest.length) {
      effectiveDir = resolveMaybeRelative(effectiveDir, rest[idx + 1]);
      idx += 2;
      continue;
    }
    if (tok.startsWith("-C") && tok.length > 2) {
      effectiveDir = resolveMaybeRelative(effectiveDir, tok.slice(2));
      idx += 1;
      continue;
    }
    if (tok === "--work-tree" && idx + 1 < rest.length) {
      workTree = resolveMaybeRelative(effectiveDir, rest[idx + 1]);
      usesCustomGitEnv = true;
      idx += 2;
      continue;
    }
    if (tok.startsWith("--work-tree=")) {
      workTree = resolveMaybeRelative(effectiveDir, tok.slice("--work-tree=".length));
      usesCustomGitEnv = true;
      idx += 1;
      continue;
    }
    if (tok === "--git-dir" && idx + 1 < rest.length) {
      usesCustomGitEnv = true;
      idx += 2;
      continue;
    }
    if (tok.startsWith("--git-dir=")) {
      usesCustomGitEnv = true;
      idx += 1;
      continue;
    }
    if (GIT_FLAGS_WITH_ARG.has(tok)) {
      idx += 2;
      continue;
    }
    if (tok.startsWith("-")) {
      idx += 1;
      continue;
    }
    return {
      subcmd: tok,
      targetDir: workTree || effectiveDir,
      subArgs: rest.slice(idx + 1),
      usesCustomGitEnv,
      gitCwd: effectiveDir,
    };
  }
  return {
    subcmd: null,
    targetDir: workTree || effectiveDir,
    subArgs: [],
    usesCustomGitEnv,
    gitCwd: effectiveDir,
  };
}

function parseCommitArgs(args, { hasShellRedirection = false } = {}) {
  let dryRun = false;
  let statusFormat = null;
  let useNull = false;
  let isHelp = false;
  let hasAll = false;
  let hasAmend = false;
  let hasInclude = false;
  let hasPatch = false;
  let hasInteractive = false;
  let hasPathspecFromFile = false;
  let hasUnknownFlag = false;
  const pathspecs = [];

  let idx = 0;
  const n = args.length;
  while (idx < n) {
    const tok = args[idx];
    if (tok === "--") {
      for (const p of args.slice(idx + 1)) {
        if (isLiteralPathspec(p)) pathspecs.push(p);
        else hasUnknownFlag = true;
      }
      break;
    }
    if (tok === "--help") {
      isHelp = true;
      idx += 1;
      continue;
    }
    if (tok === "--dry-run") {
      dryRun = true;
      idx += 1;
      continue;
    }
    if (tok === "--no-dry-run") {
      dryRun = false;
      idx += 1;
      continue;
    }
    if (tok === "--short") {
      statusFormat = "short";
      idx += 1;
      continue;
    }
    if (tok === "--porcelain" || tok.startsWith("--porcelain=")) {
      statusFormat = "porcelain";
      idx += 1;
      continue;
    }
    if (tok === "--long") {
      statusFormat = "long";
      idx += 1;
      continue;
    }
    if (tok === "--no-short" || tok === "--no-porcelain" || tok === "--no-long") {
      statusFormat = null;
      idx += 1;
      continue;
    }
    if (tok === "--null") {
      useNull = true;
      idx += 1;
      continue;
    }
    if (tok === "--no-null") {
      useNull = false;
      idx += 1;
      continue;
    }
    if (tok === "--all") {
      hasAll = true;
      idx += 1;
      continue;
    }
    if (tok === "--no-all") {
      hasAll = false;
      idx += 1;
      continue;
    }
    if (tok === "--amend") {
      hasAmend = true;
      idx += 1;
      continue;
    }
    if (tok === "--no-amend") {
      hasAmend = false;
      idx += 1;
      continue;
    }
    if (tok === "--include") {
      hasInclude = true;
      idx += 1;
      continue;
    }
    if (tok === "--no-include") {
      hasInclude = false;
      idx += 1;
      continue;
    }
    if (tok === "--patch") {
      hasPatch = true;
      idx += 1;
      continue;
    }
    if (tok === "--no-patch") {
      hasPatch = false;
      idx += 1;
      continue;
    }
    if (tok === "--interactive") {
      hasInteractive = true;
      idx += 1;
      continue;
    }
    if (tok === "--no-interactive") {
      hasInteractive = false;
      idx += 1;
      continue;
    }
    if (tok === "--pathspec-from-file") {
      hasPathspecFromFile = true;
      idx += 2;
      continue;
    }
    if (tok.startsWith("--pathspec-from-file=")) {
      hasPathspecFromFile = true;
      idx += 1;
      continue;
    }
    if (tok.startsWith("--")) {
      if (COMMIT_LONG_VALUE_FLAGS.has(tok)) {
        idx += 2;
        continue;
      }
      const eq = tok.indexOf("=");
      if (eq !== -1) {
        const flagName = tok.slice(0, eq);
        if (
          COMMIT_LONG_VALUE_FLAGS.has(flagName) ||
          COMMIT_LONG_OPTIONAL_VALUE_FLAGS.has(flagName)
        ) {
          idx += 1;
          continue;
        }
      } else if (
        COMMIT_LONG_KNOWN_BOOL_FLAGS.has(tok) ||
        COMMIT_LONG_OPTIONAL_VALUE_FLAGS.has(tok)
      ) {
        idx += 1;
        continue;
      }
      hasUnknownFlag = true;
      idx += 1;
      continue;
    }
    if (tok.startsWith("-") && tok.length > 1) {
      const flags = tok.slice(1);
      let consumedNext = false;
      for (let pos = 0; pos < flags.length; pos++) {
        const ch = flags[pos];
        if (ch === "h") isHelp = true;
        else if (ch === "z") useNull = true;
        else if (ch === "a") hasAll = true;
        else if (ch === "i") hasInclude = true;
        else if (ch === "p") hasPatch = true;
        else if (COMMIT_SHORT_VALUE_FLAGS.has(ch)) {
          if (pos === flags.length - 1) consumedNext = true;
          break;
        } else if (COMMIT_SHORT_OPTIONAL_VALUE_FLAGS.has(ch)) {
          break;
        } else if (!COMMIT_SHORT_KNOWN_BOOL_FLAGS.has(ch)) {
          hasUnknownFlag = true;
        }
      }
      idx += consumedNext ? 2 : 1;
      continue;
    }
    if (isLiteralPathspec(tok)) {
      pathspecs.push(tok);
    } else if (tok.includes("$") || tok.includes("`")) {
      hasUnknownFlag = true;
    }
    idx += 1;
  }

  const isPreview = (dryRun || statusFormat !== null || useNull) && !hasUnknownFlag;
  const cleanMode = !hasUnknownFlag && !hasPatch && !hasInteractive && !hasPathspecFromFile;
  const ambiguousSelection =
    !cleanMode ||
    hasInclude ||
    hasPathspecFromFile ||
    (hasShellRedirection && pathspecs.length > 0);
  const commitAllFlag = cleanMode && hasAll;
  const confirmedPathspecs =
    cleanMode && !hasAll && !hasInclude && !hasShellRedirection ? pathspecs : [];
  return {
    readOnly: isHelp || isPreview,
    commitAllFlag,
    amend: hasAmend,
    pathspecs: confirmedPathspecs,
    ambiguousSelection,
  };
}

function gitAddMayForceStageIgnored(args) {
  for (const tok of args) {
    if (tok === "--") break;
    if (tok.startsWith("--")) {
      if (tok !== "--" && "--force".startsWith(tok) && tok.length >= 3) return true;
      continue;
    }
    if (tok.startsWith("-") && tok.length > 1 && tok.slice(1).includes("f")) return true;
  }
  return false;
}

/**
 * Classify `git add` scope:
 * - `"all"`: stages all tracked + untracked (`git add -A`/`--all`, or `git add .` at repo root)
 * - `"tracked"`: stages tracked modifications/deletions only (`git add -u`/`--update`)
 * - `"selective"`: anything else
 */
function classifyGitAddScope(args, targetDir) {
  let hasAllFlag = false;
  let hasUpdateFlag = false;
  const positional = [];
  let afterDd = false;
  for (const tok of args) {
    if (afterDd) {
      positional.push(tok);
      continue;
    }
    if (tok === "--") {
      afterDd = true;
      continue;
    }
    if (tok.startsWith("--")) {
      if (!ADD_SAFE_LONG_FLAGS.has(tok)) return "selective";
      if (tok === "--all") hasAllFlag = true;
      else if (tok === "--update") hasUpdateFlag = true;
      continue;
    }
    if (tok.startsWith("-") && tok.length > 1) {
      const flags = tok.slice(1);
      for (const ch of flags) {
        if (!ADD_SAFE_SHORT_FLAGS.has(ch)) return "selective";
        if (ch === "A") hasAllFlag = true;
        else if (ch === "u") hasUpdateFlag = true;
      }
      continue;
    }
    positional.push(tok);
  }
  if (hasAllFlag && positional.length === 0) return "all";
  if (hasUpdateFlag && positional.length === 0) return "tracked";
  if (positional.length > 0 && positional.every((p) => p === "." || p === "./") && targetDir) {
    const repoRoot = tryResolveRepoRoot(targetDir);
    if (repoRoot !== null && safeRealpath(targetDir) === repoRoot) {
      return hasUpdateFlag && !hasAllFlag ? "tracked" : "all";
    }
  }
  return "selective";
}

export function findCommitInvocations(command, baseDir, { windowsShell = false, depth = 0 } = {}) {
  if (depth > MAX_NESTED_SHELL_DEPTH) return [];
  const windowsNames = windowsShell || process.platform === "win32";
  const hay = windowsNames ? command.toLowerCase() : command;
  if (!hay.includes("git") || !hay.includes("commit")) return [];

  const { segments, heredocBodies } = splitShellSegmentsWithOpsAndHeredocs(command, {
    windowsShell,
  });
  if (segments === null) {
    const pattern = windowsNames
      ? /(?:^|[;&|\n(]|[/\\])\s*["']?git(?:\.exe)?["']?(?:\s+\S+)*\s+commit\b/i
      : /(?:^|[;&|\n(]\s*)git(?:\s+\S+)*\s+commit\b/;
    if (pattern.test(command)) {
      return [
        {
          targetDir: baseDir,
          commitAllFlag: false,
          amend: /(?:^|\s)--amend(?=\s|$)/.test(command),
          pathspecs: [],
          ambiguousSelection: false,
          precededByMutator: false,
          precededByAllStage: false,
          precededByTrackedStage: false,
          precededBySelectiveStage: false,
          subArgs: [],
          heredocStdin: null,
          commandCwd: baseDir,
        },
      ];
    }
    return [];
  }

  const invocations = [];
  let cwd = baseDir;
  const cwdStack = [];
  let sawMutator = false;
  const allStagedDirs = new Set();
  const trackedStagedDirs = new Set();
  const selectiveStagedDirs = new Set();

  for (const { op: precedingOp, tokens: rawSeg } of segments) {
    if (rawSeg.length === 1 && rawSeg[0] === "(") {
      cwdStack.push(cwd);
      continue;
    }
    if (rawSeg.length === 1 && rawSeg[0] === ")") {
      if (cwdStack.length > 0) cwd = cwdStack.pop();
      continue;
    }

    if (precedingOp !== "&&") {
      allStagedDirs.clear();
      trackedStagedDirs.clear();
    }
    const { tokens: noHeredocSeg, heredocStdin } = extractSegmentHeredoc(rawSeg, heredocBodies);
    const {
      cleanTokens: seg,
      hasOutputRedir,
      hasInputRedir,
    } = stripSegmentRedirections(noHeredocSeg);
    if (seg.length === 0) {
      if (hasOutputRedir) sawMutator = true;
      continue;
    }

    const nested = extractNestedShellScript(seg, { windowsNames });
    if (nested) {
      const inner = findCommitInvocations(nested.script, cwd, {
        windowsShell: nested.windowsShell,
        depth: depth + 1,
      });
      for (const inv of inner) {
        invocations.push({
          ...inv,
          precededByMutator: inv.precededByMutator || sawMutator,
        });
      }
      if (hasOutputRedir || inner.length === 0) sawMutator = true;
      continue;
    }

    const cmdName = segmentCommandName(seg, { windowsNames });
    if (cmdName === "cd" && seg.length >= 2) {
      cwd = resolveMaybeRelative(cwd, seg[1]);
      if (hasOutputRedir) sawMutator = true;
      continue;
    }
    const { subcmd, targetDir, subArgs, usesCustomGitEnv, gitCwd } = parseGitSegment(seg, cwd, {
      windowsNames,
    });
    const resolvedTarget = targetDir && isAbsolute(targetDir) ? resolve(targetDir) : targetDir;
    const resolvedGitCwd = gitCwd && isAbsolute(gitCwd) ? resolve(gitCwd) : gitCwd;

    if (subcmd === "commit") {
      const parsed = parseCommitArgs(subArgs, { hasShellRedirection: hasInputRedir });
      if (!parsed.readOnly) {
        invocations.push({
          targetDir: resolvedTarget,
          commitAllFlag: parsed.commitAllFlag,
          amend: parsed.amend,
          pathspecs: parsed.pathspecs,
          ambiguousSelection: parsed.ambiguousSelection,
          precededByMutator: sawMutator,
          precededByAllStage: !usesCustomGitEnv && allStagedDirs.has(resolvedTarget),
          precededByTrackedStage: !usesCustomGitEnv && trackedStagedDirs.has(resolvedTarget),
          precededBySelectiveStage: selectiveStagedDirs.has(resolvedTarget),
          subArgs,
          heredocStdin,
          commandCwd: resolvedGitCwd,
        });
      }
      if (hasOutputRedir) sawMutator = true;
      continue;
    }
    if (subcmd === "add" || subcmd === "stage") {
      if (gitAddMayForceStageIgnored(subArgs)) {
        allStagedDirs.delete(resolvedTarget);
        trackedStagedDirs.delete(resolvedTarget);
        sawMutator = true;
        continue;
      }
      const scope =
        !usesCustomGitEnv && !hasInputRedir && precedingOp !== "||" && precedingOp !== "|"
          ? classifyGitAddScope(subArgs, resolvedTarget)
          : "selective";
      if (scope === "all") {
        allStagedDirs.add(resolvedTarget);
        trackedStagedDirs.delete(resolvedTarget);
      } else if (scope === "tracked") {
        allStagedDirs.delete(resolvedTarget);
        trackedStagedDirs.add(resolvedTarget);
      } else {
        allStagedDirs.delete(resolvedTarget);
        trackedStagedDirs.delete(resolvedTarget);
        selectiveStagedDirs.add(resolvedTarget);
      }
      if (hasOutputRedir) sawMutator = true;
      continue;
    }
    if (
      !hasOutputRedir &&
      ((subcmd && BENIGN_PRE_COMMIT_GIT.has(subcmd)) ||
        (cmdName && BENIGN_PRE_COMMIT_CMDS.has(cmdName)))
    ) {
      continue;
    }
    sawMutator = true;
  }
  return invocations;
}

function labelListContainsGateChange(rawValue) {
  return String(rawValue || "")
    .split(",")
    .some((part) => part.trim().toLowerCase() === "gate-change");
}

const GH_API_FLAGS_WITH_ARG = new Set([
  "-X",
  "--method",
  "-H",
  "--header",
  "-f",
  "-F",
  "--field",
  "--raw-field",
  "--input",
  "-q",
  "--jq",
  "-t",
  "--template",
  "-p",
  "--preview",
  "--cache",
  "--hostname",
]);

function parseGhApiDetails(args) {
  let method = null;
  let hasBodyFlag = false;
  let hasInputFlag = false;
  const fieldKeys = [];
  let allFieldsParsed = true;
  let endpoint = "";

  const recordFieldArg = (raw) => {
    if (typeof raw !== "string") {
      allFieldsParsed = false;
      return;
    }
    const eq = raw.indexOf("=");
    if (eq <= 0) {
      allFieldsParsed = false;
      return;
    }
    const key = raw.slice(0, eq).replace(/:$/, "").trim();
    if (!key) {
      allFieldsParsed = false;
      return;
    }
    fieldKeys.push(key);
  };

  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if (tok === "--") {
      if (!endpoint && i + 1 < args.length) endpoint = args[i + 1];
      break;
    }
    if (tok === "-X" || tok === "--method") {
      if (i + 1 < args.length) method = args[++i].toUpperCase();
      continue;
    }
    if (tok.startsWith("--method=")) {
      method = tok.slice("--method=".length).toUpperCase();
      continue;
    }
    if (tok.startsWith("-X") && tok.length > 2) {
      method = tok.slice(2).toUpperCase();
      continue;
    }
    if (tok === "--input") {
      hasBodyFlag = true;
      hasInputFlag = true;
      i += 1;
      continue;
    }
    if (tok.startsWith("--input=")) {
      hasBodyFlag = true;
      hasInputFlag = true;
      continue;
    }
    if (tok === "-f" || tok === "-F" || tok === "--field" || tok === "--raw-field") {
      hasBodyFlag = true;
      recordFieldArg(i + 1 < args.length ? args[++i] : null);
      continue;
    }
    if (tok.startsWith("--field=")) {
      hasBodyFlag = true;
      recordFieldArg(tok.slice("--field=".length));
      continue;
    }
    if (tok.startsWith("--raw-field=")) {
      hasBodyFlag = true;
      recordFieldArg(tok.slice("--raw-field=".length));
      continue;
    }
    if ((tok.startsWith("-f") || tok.startsWith("-F")) && tok.length > 2) {
      hasBodyFlag = true;
      recordFieldArg(tok.slice(2));
      continue;
    }
    if (GH_API_FLAGS_WITH_ARG.has(tok)) {
      i += 1;
      continue;
    }
    if (tok.startsWith("-")) continue;
    if (!endpoint) endpoint = tok;
  }
  const cleanEndpoint = endpoint
    .split("?")[0]
    .replace(/^\/+|\/+$/g, "")
    .toLowerCase();
  return { method, hasBodyFlag, hasInputFlag, fieldKeys, allFieldsParsed, endpoint: cleanEndpoint };
}

export function findGateChangeLabelAttempt(command, { windowsShell = false, depth = 0 } = {}) {
  if (depth > MAX_NESTED_SHELL_DEPTH) return null;
  const lower = String(command || "").toLowerCase();
  if (!lower.includes("gate-change") || !lower.includes("gh")) return null;
  const windowsNames = windowsShell || process.platform === "win32";
  const { segments } = splitShellSegmentsWithOpsAndHeredocs(command, { windowsShell });
  if (segments === null) {
    if (/\bgh(?:\.exe)?\b[\s\S]*\b(?:pr|issue|api)\b[\s\S]*gate-change/i.test(command)) {
      return "gh command attempting to apply `gate-change` label";
    }
    return null;
  }

  for (const { tokens: rawSeg } of segments) {
    if (rawSeg.length === 1 && (rawSeg[0] === "(" || rawSeg[0] === ")")) continue;
    const { cleanTokens: seg } = stripSegmentRedirections(rawSeg);
    if (!seg.length) continue;

    const nested = extractNestedShellScript(seg, { windowsNames });
    if (nested) {
      const innerHit = findGateChangeLabelAttempt(nested.script, {
        windowsShell: nested.windowsShell,
        depth: depth + 1,
      });
      if (innerHit) return innerHit;
      continue;
    }

    const { rest } = stripEnvPrefix(seg);
    if (!rest.length) continue;
    const exe = exeName(rest[0], windowsNames).toLowerCase();
    if (exe !== "gh" && exe !== "gh.exe") continue;
    const args = rest.slice(1);
    if (!args.length) continue;
    const sub = args[0].toLowerCase();
    if (
      (sub === "pr" || sub === "issue") &&
      args.length >= 2 &&
      (args[1].toLowerCase() === "edit" || args[1].toLowerCase() === "create")
    ) {
      let idx = 2;
      while (idx < args.length) {
        const tok = args[idx];
        if ((tok === "--add-label" || tok === "--label" || tok === "-l") && idx + 1 < args.length) {
          if (labelListContainsGateChange(args[idx + 1])) {
            return `\`gh ${args[0]} ${args[1]}\` may not attach \`gate-change\` label`;
          }
          idx += 2;
          continue;
        }
        for (const prefix of ["--add-label=", "--label="]) {
          if (tok.startsWith(prefix) && labelListContainsGateChange(tok.slice(prefix.length))) {
            return `\`gh ${args[0]} ${args[1]}\` may not attach \`gate-change\` label`;
          }
        }
        if (tok.startsWith("-l") && tok.length > 2 && labelListContainsGateChange(tok.slice(2))) {
          return `\`gh ${args[0]} ${args[1]}\` may not attach \`gate-change\` label`;
        }
        idx += 1;
      }
    } else if (sub === "api") {
      const apiArgs = args.slice(1);
      const joined = apiArgs.join(" ");
      if (!joined.toLowerCase().includes("gate-change")) continue;
      const { method, hasBodyFlag, hasInputFlag, fieldKeys, allFieldsParsed, endpoint } =
        parseGhApiDetails(apiArgs);
      if (method === "GET" || method === "HEAD" || method === "DELETE") continue;
      if (/(?:^|\/)(?:comments|reviews)(?:\/\d+)?$/.test(endpoint)) continue;
      if (endpoint === "graphql") {
        if (/\bmutation\b/i.test(joined)) {
          return "`gh api` may not attach `gate-change` label";
        }
        continue;
      }
      if (
        /(?:^|\/)(?:pulls|issues)\/\d+$/.test(endpoint) &&
        !hasInputFlag &&
        allFieldsParsed &&
        fieldKeys.length > 0 &&
        !fieldKeys.some((k) => {
          const lk = k.toLowerCase();
          return lk === "labels" || lk === "labels[]" || lk.startsWith("labels[");
        })
      ) {
        continue;
      }
      if (method !== null || hasBodyFlag) {
        return "`gh api` may not attach `gate-change` label";
      }
    }
  }
  return null;
}

function extractVerifyHookSubcommand(args) {
  let idx = 0;
  while (idx < args.length) {
    const tok = args[idx];
    if (tok === "--repo-root" || tok === "--mode") {
      idx += 2;
      continue;
    }
    if (tok.startsWith("--repo-root=") || tok.startsWith("--mode=")) {
      idx += 1;
      continue;
    }
    if (tok.startsWith("-")) {
      idx += 1;
      continue;
    }
    return tok;
  }
  return null;
}

function isReadonlyShellSegment(tokens, { windowsNames = false, hasOutputRedir = false } = {}) {
  if (!tokens.length || hasOutputRedir) return false;
  const { rest } = stripEnvPrefix(tokens);
  if (!rest.length) return true;

  const cmd = exeName(rest[0], windowsNames);
  const args = rest.slice(1);

  if (READONLY_SHELL_CMDS.has(cmd)) return true;
  if (cmd === "find") return !args.some((t) => FIND_MUTATING_FLAGS.has(t));
  if (cmd === "git" || cmd === "git.exe") {
    const { subcmd, subArgs } = parseGitSegment(rest, ".", { windowsNames });
    if (subcmd && READONLY_GIT_SUBCMDS.has(subcmd)) {
      return !subArgs.some((t) => t === "-o" || t === "--output" || t.startsWith("--output="));
    }
    return false;
  }
  if (cmd === "node" || cmd === "node.exe") {
    if (!args.length || args[0].startsWith("-")) return false;
    const scriptNorm = args[0].replaceAll("\\", "/");
    const scriptArgs = args.slice(1);
    if (scriptNorm.endsWith("scripts/harness-doctor") || scriptNorm === "harness-doctor") {
      return scriptArgs.length > 0 && (scriptArgs[0] === "check" || scriptArgs[0] === "rules");
    }
    if (scriptNorm.endsWith("scripts/verify-hook.mjs")) {
      const sub = extractVerifyHookSubcommand(scriptArgs);
      return sub !== null && READONLY_VERIFY_HOOK_SUBCMDS.has(sub);
    }
    if (
      scriptNorm.endsWith("scripts/verify-check.mjs") ||
      scriptNorm.endsWith("scripts/check-gate-integrity.mjs") ||
      scriptNorm.endsWith("scripts/check-bundle.mjs")
    ) {
      return true;
    }
    return false;
  }
  if (cmd === "npm" || cmd === "npm.cmd") {
    let i = 0;
    while (i < args.length) {
      if (args[i] === "--prefix" || args[i] === "-C") {
        i += 2;
        continue;
      }
      if (args[i].startsWith("--prefix=")) {
        i += 1;
        continue;
      }
      break;
    }
    if (
      args[i] === "run" &&
      args[i + 1] &&
      READONLY_NPM_RUN_SCRIPTS.has(args[i + 1]) &&
      i + 2 === args.length
    ) {
      return true;
    }
    return false;
  }
  if (cmd === "npx" || cmd === "npx.cmd") {
    let i = 0;
    while (i < args.length) {
      if (args[i] === "--prefix") {
        i += 2;
        continue;
      }
      if (args[i].startsWith("--prefix=") || args[i].startsWith("-")) {
        i += 1;
        continue;
      }
      break;
    }
    if (args[i] === "vitest" && args[i + 1] === "run") {
      const vitestArgs = args.slice(i + 2);
      const hasMutatingFlag = vitestArgs.some(
        (t) =>
          t === "-u" ||
          t === "--update" ||
          t === "--outputFile" ||
          t === "--mergeReports" ||
          t.startsWith("--update=") ||
          t.startsWith("-u=") ||
          t.startsWith("--outputFile="),
      );
      return !hasMutatingFlag;
    }
    return false;
  }
  return false;
}

// ---- git helpers & repo-family resolution --------------------------------

function cleanGitEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!GIT_LOCAL_ENV_VARS.has(k)) env[k] = v;
  }
  return env;
}

function safeRealpath(p) {
  try {
    return realpathSync.native(p);
  } catch {
    return resolve(p);
  }
}

function gitBuf(repoRoot, args) {
  return execFileSync("git", args, {
    cwd: repoRoot,
    env: cleanGitEnv(),
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
  });
}

function gitText(repoRoot, args) {
  return gitBuf(repoRoot, args).toString("utf8");
}

const repoRootCache = new Map();
const gitCommonDirCache = new Map();

export function clearRepoResolutionCache() {
  repoRootCache.clear();
  gitCommonDirCache.clear();
}

function tryResolveRepoRoot(targetDir) {
  if (!targetDir) return null;
  const key = resolve(targetDir);
  if (repoRootCache.has(key)) return repoRootCache.get(key);
  try {
    if (!statSync(key).isDirectory()) return null;
  } catch {
    return null;
  }
  try {
    const top = gitText(key, ["rev-parse", "--show-toplevel"]).trim();
    const resolved = top ? safeRealpath(top) : null;
    if (resolved) repoRootCache.set(key, resolved);
    return resolved;
  } catch {
    return null;
  }
}

function gitCommonDir(repoRoot) {
  const key = resolve(repoRoot);
  if (gitCommonDirCache.has(key)) return gitCommonDirCache.get(key);
  try {
    const out = gitText(repoRoot, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ]).trim();
    if (out) {
      const resolved = safeRealpath(out);
      gitCommonDirCache.set(key, resolved);
      return resolved;
    }
  } catch {
    // fall through
  }
  try {
    const out = gitText(repoRoot, ["rev-parse", "--git-common-dir"]).trim();
    if (out) {
      const resolved = safeRealpath(isAbsolute(out) ? out : join(repoRoot, out));
      gitCommonDirCache.set(key, resolved);
      return resolved;
    }
  } catch {
    return null;
  }
  return null;
}

export function sameRepoFamily(dirA, dirB) {
  const candA = tryResolveRepoRoot(dirA);
  const candB = tryResolveRepoRoot(dirB);
  if (!candA || !candB) return null;
  const commonA = gitCommonDir(candA);
  const commonB = gitCommonDir(candB);
  if (commonA && commonA === commonB) return candA;
  return null;
}

function listFamilyWorktrees(repoRoot) {
  const selfRoot = tryResolveRepoRoot(repoRoot);
  if (!selfRoot) return [];
  const roots = new Set([selfRoot]);
  try {
    const out = gitText(selfRoot, ["worktree", "list", "--porcelain"]);
    for (const line of out.split(/\r?\n/)) {
      if (line.startsWith("worktree ")) {
        const wtPath = line.slice("worktree ".length).trim();
        if (wtPath && existsSync(wtPath)) roots.add(safeRealpath(wtPath));
      }
    }
  } catch {
    // fall back to selfRoot only
  }
  return [...roots];
}

function nearestExistingDir(targetPath) {
  let cur = resolve(targetPath);
  while (true) {
    try {
      if (statSync(cur).isDirectory()) return cur;
    } catch {
      // keep walking up
    }
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

function resolveHookTargetRoot(repoRoot, payload) {
  const rawCwd = payload?.cwd;
  if (typeof rawCwd === "string" && rawCwd.trim()) {
    return sameRepoFamily(rawCwd.trim(), repoRoot);
  }
  return tryResolveRepoRoot(repoRoot);
}

function gitHeadSha(repoRoot) {
  try {
    return gitText(repoRoot, ["rev-parse", "HEAD"]).trim();
  } catch {
    return "UNBORN";
  }
}

function gitNameSet(repoRoot, args, { strict = false } = {}) {
  let raw;
  try {
    raw = gitBuf(repoRoot, args);
  } catch (err) {
    if (strict) throw err;
    return new Set();
  }
  const out = new Set();
  for (const part of raw.toString("utf8").split("\0")) {
    if (part && !isInternalPath(part)) out.add(part);
  }
  return out;
}

function gitObjectExists(repoRoot, spec) {
  const res = spawnSync("git", ["cat-file", "-e", spec], {
    cwd: repoRoot,
    env: cleanGitEnv(),
    stdio: "ignore",
  });
  return res.status === 0;
}

function gitShowText(repoRoot, spec) {
  if (!gitObjectExists(repoRoot, spec)) return null;
  try {
    return gitText(repoRoot, ["show", spec]);
  } catch {
    return null;
  }
}

// ---- base SHA & changed paths --------------------------------------------

export function resolveBaseSha(repoRoot, explicitBase = null) {
  const head = gitHeadSha(repoRoot);
  if (head === "UNBORN") return "UNBORN";

  if (explicitBase) {
    try {
      const mb = gitText(repoRoot, ["merge-base", "HEAD", explicitBase]).trim();
      if (mb) return mb;
    } catch {
      // fall through
    }
    try {
      return gitText(repoRoot, ["rev-parse", "--verify", `${explicitBase}^{commit}`]).trim();
    } catch {
      throw new Error(`could not resolve --base ref ${JSON.stringify(explicitBase)}`);
    }
  }

  if (gitObjectExists(repoRoot, "origin/main^{commit}")) {
    try {
      const mb = gitText(repoRoot, ["merge-base", "HEAD", "origin/main"]).trim();
      if (mb) return mb;
    } catch {
      // fall through
    }
  }

  if (gitObjectExists(repoRoot, "main^{commit}")) {
    try {
      const mainSha = gitText(repoRoot, ["rev-parse", "main"]).trim();
      if (mainSha !== head) {
        const mb = gitText(repoRoot, ["merge-base", "HEAD", "main"]).trim();
        if (mb) return mb;
      }
    } catch {
      // fall through
    }
  }

  return head;
}

export function collectChangedPaths(repoRoot, baseSha) {
  const paths = new Set();
  if (baseSha !== "UNBORN") {
    for (const p of gitNameSet(repoRoot, ["diff", "--no-renames", "--name-only", "-z", baseSha], {
      strict: true,
    })) {
      paths.add(p);
    }
  } else {
    for (const p of gitNameSet(
      repoRoot,
      ["diff", "--cached", "--no-renames", "--name-only", "-z"],
      { strict: true },
    )) {
      paths.add(p);
    }
  }
  for (const p of gitNameSet(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"], {
    strict: true,
  })) {
    paths.add(p);
  }
  return [...paths].sort();
}

// ---- working-tree digests, fingerprint & stamp ---------------------------

export function computeTreeDigests(repoRoot) {
  const headSha = gitHeadSha(repoRoot);
  const paths = new Set();
  if (headSha !== "UNBORN") {
    for (const p of gitNameSet(repoRoot, ["diff", "--no-renames", "--name-only", "-z", "HEAD"], {
      strict: true,
    })) {
      paths.add(p);
    }
  }
  for (const p of gitNameSet(repoRoot, ["diff", "--cached", "--no-renames", "--name-only", "-z"], {
    strict: true,
  })) {
    paths.add(p);
  }
  for (const p of gitNameSet(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"], {
    strict: true,
  })) {
    paths.add(p);
  }

  let execIndexPaths = new Set();
  if (process.platform === "win32" && paths.size > 0) {
    try {
      const staged = gitText(repoRoot, ["ls-files", "--stage", "-z"]);
      execIndexPaths = new Set(
        staged
          .split("\0")
          .filter((r) => r.startsWith("100755 "))
          .map((r) => r.slice(r.indexOf("\t") + 1)),
      );
    } catch {
      execIndexPaths = new Set();
    }
  }

  const digests = {};
  for (const rel of [...paths].sort()) {
    const target = join(repoRoot, rel);
    const st = safeLstat(target);
    if (!st) {
      digests[rel] = "DELETED";
    } else if (st.isSymbolicLink()) {
      digests[rel] = `SYMLINK:${readlinkSync(target)}`;
    } else if (st.isFile()) {
      const executable =
        process.platform === "win32" ? execIndexPaths.has(rel) : Boolean(st.mode & 0o111);
      const tag = executable ? "EXEC:" : "FILE:";
      const normalized = normalizeBlobForFingerprint(readFileSync(target), rel);
      const hash = createHash("sha256").update(normalized).digest("hex");
      digests[rel] = tag + hash;
    } else {
      digests[rel] = "DELETED";
    }
  }
  return { headSha, digests };
}

export function fingerprintFromDigests(headSha, digests) {
  const hash = createHash("sha256");
  hash.update(headSha, "utf8");
  hash.update("\n");
  for (const rel of Object.keys(digests).sort()) {
    hash.update(rel, "utf8");
    hash.update("\0");
    hash.update(digests[rel], "utf8");
    hash.update("\n");
  }
  return hash.digest("hex");
}

export function computeTreeFingerprint(repoRoot) {
  const { headSha, digests } = computeTreeDigests(repoRoot);
  const treeFingerprint = fingerprintFromDigests(headSha, digests);
  return { headSha, treeFingerprint, fp12: treeFingerprint.slice(0, 12), digests };
}

function readGitBlobsBatch(repoRoot, oids) {
  const unique = [...new Set(oids)];
  const blobs = new Map();
  if (unique.length === 0) return blobs;
  const output = execFileSync("git", ["cat-file", "--batch", "-Z"], {
    cwd: repoRoot,
    env: cleanGitEnv(),
    input: Buffer.from(unique.join("\0") + "\0"),
    maxBuffer: 64 * 1024 * 1024,
  });
  let offset = 0;
  for (const key of unique) {
    const end = output.indexOf(0, offset);
    if (end < offset) throw new Error(`Truncated Git batch header: ${key}`);
    const header = output.subarray(offset, end).toString("utf8");
    offset = end + 1;
    if (header === `${key} missing`) {
      blobs.set(key, null);
      continue;
    }
    const match = header.match(/^[a-f0-9]+ blob (\d+)$/);
    if (!match) throw new Error(`Unexpected Git batch response: ${header}`);
    const length = Number(match[1]);
    if (!Number.isSafeInteger(length) || output[offset + length] !== 0) {
      throw new Error(`Truncated Git batch body: ${key}`);
    }
    blobs.set(key, output.subarray(offset, offset + length));
    offset += length + 1;
  }
  return blobs;
}

/**
 * Reconstruct the pre-commit working-tree `fp12` for a non-merge commit by
 * diffing `commitSha` against its parent (or `UNBORN` for a root commit).
 * Returns `null` for merge commits (>1 parent) or unreadable commits.
 */
export function computeCommitFp12(repoRoot, commitSha) {
  if (!commitSha || typeof commitSha !== "string") return null;
  let parents;
  try {
    const line = gitText(repoRoot, ["rev-list", "--parents", "-n", "1", commitSha]).trim();
    if (!line) return null;
    parents = line.split(/\s+/);
  } catch {
    return null;
  }
  if (parents.length > 2) return null;
  const parentSha = parents.length === 2 ? parents[1] : "UNBORN";

  let diffBuf;
  try {
    const diffArgs =
      parentSha === "UNBORN"
        ? ["diff-tree", "-r", "--root", "--no-commit-id", "--no-renames", "-z", commitSha]
        : ["diff-tree", "-r", "--no-commit-id", "--no-renames", "-z", parentSha, commitSha];
    diffBuf = gitBuf(repoRoot, diffArgs);
  } catch {
    return null;
  }

  const parts = diffBuf.toString("utf8").split("\0");
  const entries = [];
  const oidsToRead = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = parts[i];
    const rel = parts[i + 1];
    if (!meta || !rel || isInternalPath(rel)) continue;
    const m = meta.match(/^:(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)$/);
    if (!m) continue;
    const [, , newMode, , newOid, status] = m;
    entries.push({ rel, newMode, newOid, status });
    if (
      !status.startsWith("D") &&
      (newMode === "120000" || newMode === "100755" || newMode === "100644")
    ) {
      oidsToRead.push(newOid);
    }
  }

  let blobs;
  try {
    blobs = readGitBlobsBatch(repoRoot, oidsToRead);
  } catch {
    return null;
  }

  const digests = {};
  for (const { rel, newMode, newOid, status } of entries) {
    if (status.startsWith("D")) {
      digests[rel] = "DELETED";
    } else if (newMode === "120000") {
      const buf = blobs.get(newOid);
      if (!buf) return null;
      digests[rel] = `SYMLINK:${buf.toString("utf8")}`;
    } else if (newMode === "100755" || newMode === "100644") {
      const buf = blobs.get(newOid);
      if (!buf) return null;
      const tag = newMode === "100755" ? "EXEC:" : "FILE:";
      digests[rel] =
        tag + createHash("sha256").update(normalizeBlobForFingerprint(buf, rel)).digest("hex");
    } else {
      digests[rel] = "DELETED";
    }
  }
  return fingerprintFromDigests(parentSha, digests).slice(0, 12);
}

function verifyCommitTreeParity(familyRoot, inv, wtDigests) {
  if (inv.amend) {
    return {
      ok: false,
      reason:
        "`git commit --amend` replaces HEAD (changing its parent to HEAD^), so a HEAD-based verification " +
        "fingerprint will not match the resulting commit; create a new commit instead (or pass an explicit `Verified-by: none - <reason>` trailer)",
    };
  }
  if (inv.ambiguousSelection) {
    return {
      ok: false,
      reason:
        "commit uses interactive, patch, or dynamic pathspec flags whose committed tree cannot be statically verified",
    };
  }
  const wtKeys = Object.keys(wtDigests).sort();

  const fmtPreview = (list) => {
    const preview = list.slice(0, 3).join(", ");
    return list.length > 3 ? `${preview} (+${list.length - 3} more)` : preview;
  };

  let untracked;
  let unstaged;
  let staged;
  try {
    untracked = [
      ...gitNameSet(familyRoot, ["ls-files", "--others", "--exclude-standard", "-z"], {
        strict: true,
      }),
    ].sort();
    unstaged = [
      ...gitNameSet(familyRoot, ["diff", "--no-renames", "--name-only", "-z"], { strict: true }),
    ].sort();
    staged = [
      ...gitNameSet(familyRoot, ["diff", "--cached", "--no-renames", "--name-only", "-z"], {
        strict: true,
      }),
    ].sort();
  } catch {
    return { ok: false, reason: "could not verify committed tree parity (git diff failed)" };
  }

  // Explicit pathspecs MUST be checked before `precededByAllStage` so
  // `git add -A && git commit -m "..." -- src/only-one.ts` cannot commit a partial tree!
  if (inv.pathspecs.length > 0) {
    const cwd = inv.commandCwd || familyRoot;
    const relSpecs = [];
    for (const rawSpec of inv.pathspecs) {
      const full = isAbsolute(rawSpec) ? resolve(rawSpec) : resolve(cwd, rawSpec);
      const rel = relative(familyRoot, full).replaceAll("\\", "/");
      if (rel === ".." || rel.startsWith("../") || isAbsolute(rel)) {
        return {
          ok: false,
          reason: `commit pathspec ${JSON.stringify(rawSpec)} resolves outside the repository`,
        };
      }
      relSpecs.push(rel === "." ? "" : rel.replace(/\/+$/, ""));
    }
    const covers = (p) =>
      relSpecs.some((spec) => spec === "" || p === spec || p.startsWith(spec + "/"));
    const uncovered = wtKeys.filter((p) => !covers(p));
    if (uncovered.length > 0) {
      return {
        ok: false,
        reason:
          `pathspec commit omits verified working-tree changes: ${fmtPreview(uncovered)} ` +
          "(commit the entire verified change set together)",
      };
    }
    if (!inv.precededByAllStage && untracked.length > 0) {
      return {
        ok: false,
        reason: `untracked files are not staged for pathspec commit: ${fmtPreview(untracked)}`,
      };
    }
    return { ok: true, reason: "" };
  }

  // `git add -A` (or `git add .` at repo root) immediately followed by `&& git commit`
  // without restricting pathspecs stages all tracked + untracked files, matching `wtDigests`.
  if (inv.precededByAllStage) return { ok: true, reason: "" };

  if (inv.commitAllFlag || inv.precededByTrackedStage) {
    if (untracked.length > 0) {
      return {
        ok: false,
        reason:
          `untracked files will not be included by tracked-only commit: ${fmtPreview(untracked)} ` +
          "(stage them with `git add` before committing so the committed tree matches the verified working tree)",
      };
    }
    return { ok: true, reason: "" };
  }

  // Default index-only `git commit`: index must match verified working tree completely.
  if (unstaged.length > 0) {
    return {
      ok: false,
      reason:
        `staged index differs from verified working tree (unstaged edits: ${fmtPreview(unstaged)}) ` +
        "(stage all tested files before committing)",
    };
  }
  if (untracked.length > 0) {
    return {
      ok: false,
      reason:
        `verified working tree contains untracked files omitted from staged index: ${fmtPreview(untracked)} ` +
        "(stage or remove them before committing)",
    };
  }
  if (wtKeys.length > 0 && staged.length === 0) {
    return {
      ok: false,
      reason: "staged index is empty while working tree has verified changes",
    };
  }
  return { ok: true, reason: "" };
}

export function writeStamp(
  repoRoot,
  {
    tier = "full",
    allowGateChange = false,
    baseSha = null,
    stages = null,
    skippedTests = 0,
    expectedHeadSha = null,
    expectedFingerprint = null,
  } = {},
) {
  if (tier !== "full" && tier !== "docs") {
    throw new Error(`invalid stamp tier: ${tier}`);
  }
  const stampPath = assertSafeVerifyPath(repoRoot, STAMP_REL);
  const { headSha, treeFingerprint } = computeTreeFingerprint(repoRoot);
  if (expectedHeadSha !== null && headSha !== expectedHeadSha) return null;
  if (expectedFingerprint !== null && treeFingerprint !== expectedFingerprint) return null;

  const effectiveBaseSha = baseSha ?? resolveBaseSha(repoRoot);
  const effectiveStages =
    Array.isArray(stages) && stages.length > 0 ? [...stages] : [...REQUIRED_STAGES[tier]];
  const payload = {
    head_sha: headSha,
    tree_fingerprint: treeFingerprint,
    base_sha: effectiveBaseSha,
    tier,
    allow_gate_change: Boolean(allowGateChange),
    stages: effectiveStages,
    skipped_tests: Number.isInteger(skippedTests) && skippedTests >= 0 ? skippedTests : 0,
    created_at: utcNowIso(),
  };
  atomicWriteText(stampPath, JSON.stringify(payload, null, 2) + "\n");
  return payload;
}

export function verifyStamp(repoRoot, { snapshot = null, requireFull = false } = {}) {
  let stampPath;
  try {
    stampPath = assertSafeVerifyPath(repoRoot, STAMP_REL);
  } catch (err) {
    return { ok: false, reason: err.message, stamp: null };
  }
  const st = safeLstat(stampPath);
  if (!st) {
    return {
      ok: false,
      reason: "no verification stamp found (run `node scripts/verify-check.mjs`)",
      stamp: null,
    };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { ok: false, reason: "verification stamp must be a regular file", stamp: null };
  }
  let data;
  try {
    data = JSON.parse(readFileSync(stampPath, "utf8"));
  } catch (err) {
    return { ok: false, reason: `unreadable verification stamp: ${err.message}`, stamp: null };
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { ok: false, reason: "malformed verification stamp", stamp: null };
  }
  if (data.tier !== "full" && data.tier !== "docs") {
    return { ok: false, reason: "verification stamp has invalid tier", stamp: null };
  }

  const requiredStages = REQUIRED_STAGES[data.tier];
  if (
    !Array.isArray(data.stages) ||
    !requiredStages.every((stageName) => data.stages.includes(stageName))
  ) {
    const missing = requiredStages.filter(
      (stageName) => !Array.isArray(data.stages) || !data.stages.includes(stageName),
    );
    return {
      ok: false,
      reason: `verification stamp is missing required ${data.tier}-tier stages: ${missing.join(", ")}`,
      stamp: data,
    };
  }

  const snap = snapshot ?? computeTreeFingerprint(repoRoot);
  if (data.head_sha !== snap.headSha) {
    return {
      ok: false,
      reason: "verification stamp is stale (HEAD changed since last check)",
      stamp: data,
    };
  }
  if (data.tree_fingerprint !== snap.treeFingerprint) {
    return {
      ok: false,
      reason: "verification stamp is stale (files changed since last check)",
      stamp: data,
    };
  }
  if (requireFull && data.tier !== "full") {
    return {
      ok: false,
      reason:
        "verification stamp tier is `docs`, which cannot verify non-doc changes (run `node scripts/verify-check.mjs`)",
      stamp: data,
    };
  }
  return { ok: true, reason: "verified", stamp: data };
}

// ---- session store & audit log -------------------------------------------

const MAX_TOTAL_STOP_BLOCKS = 6;

function sessionFileRel(sessionId) {
  const sidHash = createHash("sha256")
    .update(String(sessionId || "default"), "utf8")
    .digest("hex")
    .slice(0, 16);
  return `${SESSIONS_DIR_REL}/${sidHash}.json`;
}

function sessionFilePath(repoRoot, sessionId) {
  return join(repoRoot, sessionFileRel(sessionId));
}

function defaultSessionState(sessionId, client = "unknown") {
  return {
    session_id: String(sessionId || "default"),
    client,
    has_baseline: false,
    baseline_head_sha: "",
    baseline_digests: {},
    baseline_created_at: "",
    touched_paths: [],
    touched_digests: {},
    ran_shell_mutator: false,
    last_approved_precommit_head: "",
    commit_blocks: 0,
    stop_blocks: 0,
    total_stop_blocks: 0,
    last_stop_signature: "",
    updated_at: "",
  };
}

function loadSessionFile(filePath, repoRoot = null) {
  if (repoRoot) {
    const rel = relative(repoRoot, filePath).replaceAll("\\", "/");
    try {
      assertSafeVerifyPath(repoRoot, rel);
    } catch {
      return null;
    }
  }
  const st = safeLstat(filePath);
  if (!st || st.isSymbolicLink() || !st.isFile()) return null;
  let raw;
  try {
    raw = JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const digestsRaw = raw.baseline_digests;
  const digests = {};
  if (digestsRaw && typeof digestsRaw === "object" && !Array.isArray(digestsRaw)) {
    for (const [k, v] of Object.entries(digestsRaw)) digests[String(k)] = String(v);
  }
  const touched = Array.isArray(raw.touched_paths) ? raw.touched_paths.map(String) : [];
  const touchedDigestsRaw = raw.touched_digests;
  const touchedDigests = {};
  if (
    touchedDigestsRaw &&
    typeof touchedDigestsRaw === "object" &&
    !Array.isArray(touchedDigestsRaw)
  ) {
    for (const [k, v] of Object.entries(touchedDigestsRaw)) {
      touchedDigests[String(k)] = String(v);
    }
  }
  return {
    session_id: String(raw.session_id || "default"),
    client: String(raw.client || "unknown"),
    has_baseline: Boolean(raw.has_baseline),
    baseline_head_sha: String(raw.baseline_head_sha || ""),
    baseline_digests: digests,
    baseline_created_at: String(raw.baseline_created_at || ""),
    touched_paths: touched,
    touched_digests: touchedDigests,
    ran_shell_mutator: Boolean(raw.ran_shell_mutator),
    last_approved_precommit_head: String(raw.last_approved_precommit_head || ""),
    commit_blocks: Number.isInteger(raw.commit_blocks) ? raw.commit_blocks : 0,
    stop_blocks: Number.isInteger(raw.stop_blocks) ? raw.stop_blocks : 0,
    total_stop_blocks: Number.isInteger(raw.total_stop_blocks) ? raw.total_stop_blocks : 0,
    last_stop_signature: String(raw.last_stop_signature || ""),
    updated_at: String(raw.updated_at || ""),
  };
}

function loadSession(repoRoot, sessionId, client = "unknown") {
  return (
    loadSessionFile(sessionFilePath(repoRoot, sessionId), repoRoot) ??
    defaultSessionState(sessionId, client)
  );
}

function saveSession(repoRoot, session) {
  session.updated_at = utcNowIso();
  const payload = {
    session_id: session.session_id,
    client: session.client,
    has_baseline: session.has_baseline,
    baseline_head_sha: session.baseline_head_sha,
    baseline_digests: session.baseline_digests,
    baseline_created_at: session.baseline_created_at,
    touched_paths: [...new Set(session.touched_paths)].sort(),
    touched_digests:
      session.touched_digests && typeof session.touched_digests === "object"
        ? session.touched_digests
        : {},
    ran_shell_mutator: session.ran_shell_mutator,
    last_approved_precommit_head: String(session.last_approved_precommit_head || ""),
    commit_blocks: session.commit_blocks,
    stop_blocks: session.stop_blocks,
    total_stop_blocks: session.total_stop_blocks,
    last_stop_signature: session.last_stop_signature,
    updated_at: session.updated_at,
  };
  try {
    const safePath = assertSafeVerifyPath(repoRoot, sessionFileRel(session.session_id));
    atomicWriteText(safePath, JSON.stringify(payload, null, 2) + "\n");
    return true;
  } catch {
    return false;
  }
}

function loadActiveOtherSessions(repoRoot, currentSessionId) {
  let sessionsDir;
  try {
    sessionsDir = assertSafeVerifyPath(repoRoot, SESSIONS_DIR_REL);
  } catch {
    return [];
  }
  if (!existsSync(sessionsDir)) return [];
  const currentName = basename(sessionFilePath(repoRoot, currentSessionId));
  const nowMs = Date.now();
  let entries;
  try {
    entries = readdirSync(sessionsDir).sort();
  } catch {
    return [];
  }
  const others = [];
  for (const name of entries) {
    if (name === currentName || !name.endsWith(".json")) continue;
    const full = join(sessionsDir, name);
    const state = loadSessionFile(full, repoRoot);
    if (!state) continue;
    let tsMs = parseIsoMs(state.updated_at);
    if (tsMs === null) {
      try {
        tsMs = statSync(full).mtimeMs;
      } catch {
        continue;
      }
    }
    const ageMs = nowMs - tsMs;
    if (ageMs <= ACTIVE_SESSION_MAX_AGE_MS) others.push(state);
  }
  return others;
}

function appendGateLog(repoRoot, entry) {
  try {
    const logPath = assertSafeVerifyPath(repoRoot, GATE_LOG_REL);
    mkdirSync(dirname(logPath), { recursive: true });
    appendFileSync(logPath, JSON.stringify(entry) + "\n", "utf8");
  } catch {
    // best effort
  }
}

function writeNeedsHuman(
  repoRoot,
  { headSha, fingerprint, reasons, effectiveDelta, failureSignature = "" },
) {
  const fp12 = fingerprint.slice(0, 12);
  const deltaLines =
    [...effectiveDelta]
      .sort()
      .map((p) => `- \`${p}\``)
      .join("\n") || "- (none)";
  const reasonLines =
    reasons.map((r) => `- ${r}`).join("\n") || "- verification gate circuit breaker";
  const sigLine = failureSignature ? `- **REPEATED-FAILURE**: \`${failureSignature}\`\n` : "";
  const content =
    "# NEEDS HUMAN REVIEW\n\n" +
    `- **HEAD-SHA**: \`${headSha}\`\n` +
    `- **TREE-FINGERPRINT**: \`${fingerprint}\` (\`${fp12}\`)\n` +
    sigLine +
    `- **TIMESTAMP**: \`${utcNowIso()}\`\n\n` +
    "## Why the Stop gate escalated\n\n" +
    "The verification gate circuit breaker tripped after repeated unverified stop attempts.\n\n" +
    `${reasonLines}\n\n` +
    "## Unverified working-tree delta\n\n" +
    `${deltaLines}\n`;
  try {
    const nhPath = assertSafeVerifyPath(repoRoot, NEEDS_HUMAN_REL);
    atomicWriteText(nhPath, content);
    return true;
  } catch {
    return false;
  }
}

function writeBlockedEvidence(repoRoot, { headSha, fingerprint, reasons }) {
  const reasonSummary = reasons.join("; ") || "stop verification circuit breaker tripped";
  const content =
    "VERDICT: BLOCKED\n" +
    `HEAD-SHA: ${headSha}\n` +
    `TREE-FINGERPRINT: ${fingerprint}\n` +
    "GATE-CHANGE: none\n" +
    `NOT-CHECKED: ${reasonSummary} (see .verify/NEEDS-HUMAN.md)\n`;
  try {
    const evPath = assertSafeVerifyPath(repoRoot, EVIDENCE_REL);
    atomicWriteText(evPath, content);
    return true;
  } catch {
    return false;
  }
}

// ---- checks.json loading, locked gate detection & test integrity ---------

export function parseChecksJson(raw, source) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw new Error(`invalid JSON in ${source}: ${err.message}`, { cause: err });
  }
  if (
    !data ||
    typeof data !== "object" ||
    !Array.isArray(data.checks) ||
    data.checks.length === 0
  ) {
    throw new Error(`${source} must contain a non-empty 'checks' array`);
  }
  const seen = new Set();
  const specs = [];
  for (const item of data.checks) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`non-object entry in ${source}`);
    }
    const { id, when, check, why } = item;
    if (typeof id !== "string" || !CHECK_ID_RE.test(id)) {
      throw new Error(`invalid check id ${JSON.stringify(id)} in ${source}`);
    }
    if (seen.has(id)) {
      throw new Error(`duplicate check id ${JSON.stringify(id)} in ${source}`);
    }
    seen.add(id);
    if (!Array.isArray(when) || when.length === 0 || !when.every((p) => typeof p === "string")) {
      throw new Error(`invalid 'when' list for check ${JSON.stringify(id)} in ${source}`);
    }
    for (const pat of when) expandGlob(pat);
    if (typeof check !== "string" || !check.trim()) {
      throw new Error(`empty 'check' for ${JSON.stringify(id)} in ${source}`);
    }
    if (typeof why !== "string" || !why.trim()) {
      throw new Error(`empty 'why' for ${JSON.stringify(id)} in ${source}`);
    }
    specs.push({ id, when: [...when], check: check.trim(), why: why.trim() });
  }
  return specs;
}

export function loadChecksConfig(repoRoot, baseSha) {
  const warnings = [];
  let bootstrapFallback = false;
  let baseSpecs = null;

  if (baseSha !== "UNBORN") {
    const baseSpecRef = `${baseSha}:${CHECKS_CONFIG_REL}`;
    if (gitObjectExists(repoRoot, baseSpecRef)) {
      const baseRaw = gitShowText(repoRoot, baseSpecRef);
      if (baseRaw === null) throw new Error(`failed to read ${baseSpecRef}`);
      baseSpecs = parseChecksJson(baseRaw, baseSpecRef);
    } else {
      bootstrapFallback = true;
      warnings.push(
        `${CHECKS_CONFIG_REL} absent at base ${baseSha.slice(0, 12)}; ` +
          "falling back to working-tree checks.json (bootstrap mode)",
      );
    }
  } else {
    bootstrapFallback = true;
    warnings.push(
      "repository has UNBORN HEAD; falling back to working-tree checks.json (bootstrap mode)",
    );
  }

  let wtRel = CHECKS_CONFIG_REL;
  let wtPath = join(repoRoot, wtRel);
  if (!existsSync(wtPath) && !existsSync(join(repoRoot, ".harness"))) {
    const legacyPath = join(repoRoot, LEGACY_CHECKS_CONFIG_REL);
    if (existsSync(legacyPath)) {
      wtRel = LEGACY_CHECKS_CONFIG_REL;
      wtPath = legacyPath;
    }
  }

  let wtSpecs = [];
  const wtStat = safeLstat(wtPath);
  if (wtStat) {
    if (wtStat.isSymbolicLink() || !wtStat.isFile()) {
      throw new Error(`${wtRel} must be a regular file, not a symlink`);
    }
    wtSpecs = parseChecksJson(readFileSync(wtPath, "utf8"), wtRel);
  } else if (baseSpecs === null) {
    warnings.push(`${CHECKS_CONFIG_REL} not found in base or working tree`);
    return { specs: [], bootstrapFallback, warnings };
  }

  if (baseSpecs === null) {
    return { specs: wtSpecs, bootstrapFallback, warnings };
  }

  // Merge base + working tree so no base check `id` or `when` glob can be dropped,
  // while preserving strengthened working-tree check/why guidance.
  const combineGuidance = (baseText, wtText) => {
    if (!wtText || wtText === baseText) return baseText;
    if (wtText.includes(baseText)) return wtText;
    return `${baseText} [Working-tree update: ${wtText}]`;
  };
  const wtById = new Map(wtSpecs.map((s) => [s.id, s]));
  const merged = baseSpecs.map((baseSpec) => {
    const wtSpec = wtById.get(baseSpec.id);
    if (!wtSpec) return baseSpec;
    const unionWhen = [...baseSpec.when];
    for (const pat of wtSpec.when) {
      if (!unionWhen.includes(pat)) unionWhen.push(pat);
    }
    return {
      id: baseSpec.id,
      when: unionWhen,
      check: combineGuidance(baseSpec.check, wtSpec.check),
      why: combineGuidance(baseSpec.why, wtSpec.why),
    };
  });
  const baseIds = new Set(baseSpecs.map((s) => s.id));
  for (const spec of wtSpecs) {
    if (!baseIds.has(spec.id)) merged.push(spec);
  }
  return { specs: merged, bootstrapFallback, warnings };
}

function readTextAtRef(repoRoot, relPath, ref) {
  if (ref === null || ref === undefined) {
    const target = join(repoRoot, relPath);
    const st = safeLstat(target);
    if (!st || !st.isFile()) return null;
    try {
      return readFileSync(target, "utf8");
    } catch {
      return null;
    }
  }
  if (ref === "UNBORN") return null;
  return gitShowText(repoRoot, `${ref}:${relPath}`);
}

export function detectGateTouches(changedPaths) {
  const touched = [];
  for (const p of changedPaths) {
    if (LOCKED_GATE_PATTERNS.some((pat) => matchesGlob(p, pat))) {
      touched.push(p);
    }
  }
  return touched;
}

/**
 * Scan a JS/TS test file line-by-line for skip/only/todo markers outside comments
 * and string literals, attributing `// verify: allow-skip - <reason>` on the same
 * or immediately preceding line. `.only` markers are never excused by allow-skip.
 */
function scanJsTestSkips(relPath, source) {
  const lines = source.split(/\r?\n/);
  const findings = [];
  let inBlockComment = false;
  let inTemplate = false;
  let pendingPrevAllowReason = null;

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx];
    const lineNo = idx + 1;
    let code = "";
    let lineComment = "";
    let inSingle = false;
    let inDouble = false;

    let i = 0;
    while (i < rawLine.length) {
      const ch = rawLine[i];
      const next = rawLine[i + 1];
      if (inBlockComment) {
        if (ch === "*" && next === "/") {
          inBlockComment = false;
          i += 2;
        } else {
          i += 1;
        }
        continue;
      }
      if (inSingle || inDouble || inTemplate) {
        if (ch === "\\" && i + 1 < rawLine.length) {
          i += 2;
          continue;
        }
        if (inSingle && ch === "'") inSingle = false;
        else if (inDouble && ch === '"') inDouble = false;
        else if (inTemplate && ch === "`") inTemplate = false;
        i += 1;
        continue;
      }
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        i += 2;
        continue;
      }
      if (ch === "/" && next === "/") {
        lineComment = rawLine.slice(i);
        break;
      }
      if (ch === "'") {
        inSingle = true;
        code += " ";
        i += 1;
        continue;
      }
      if (ch === '"') {
        inDouble = true;
        code += " ";
        i += 1;
        continue;
      }
      if (ch === "`") {
        inTemplate = true;
        code += " ";
        i += 1;
        continue;
      }
      code += ch;
      i += 1;
    }

    const allowMatch = lineComment.match(ALLOW_SKIP_COMMENT_RE);
    const sameLineReason = allowMatch && allowMatch[1].trim() ? allowMatch[1].trim() : null;

    const codeTrimmed = code.trim();
    if (!codeTrimmed) {
      pendingPrevAllowReason = sameLineReason;
      continue;
    }

    const effectiveReason = sameLineReason || pendingPrevAllowReason;
    pendingPrevAllowReason = null;

    SKIP_MARKER_RE.lastIndex = 0;
    let m;
    while ((m = SKIP_MARKER_RE.exec(code)) !== null) {
      const kind = m[0];
      const isOnly = kind.endsWith(".only");
      findings.push({
        path: relPath,
        line: lineNo,
        kind,
        allowReason: isOnly ? null : effectiveReason,
      });
    }
  }
  return findings;
}

function normalizedLineOverlapScore(baseSrc, headSrc) {
  if (typeof baseSrc !== "string" || typeof headSrc !== "string") return 0;
  if (baseSrc === headSrc) return 1;
  const normLines = (s) =>
    s
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  const baseLines = normLines(baseSrc);
  const headLines = normLines(headSrc);
  const denom = Math.max(baseLines.length, headLines.length);
  if (denom === 0) return 1;
  const counts = new Map();
  for (const line of baseLines) counts.set(line, (counts.get(line) || 0) + 1);
  let shared = 0;
  for (const line of headLines) {
    const rem = counts.get(line) || 0;
    if (rem > 0) {
      shared += 1;
      counts.set(line, rem - 1);
    }
  }
  return shared / denom;
}

function collectTestRenames(repoRoot, baseSha, headRef = null) {
  if (baseSha === "UNBORN") return [];
  const diffRange = headRef ? `${baseSha}...${headRef}` : baseSha;
  let raw;
  try {
    raw = gitText(repoRoot, ["diff", "--name-status", "-M", "-z", diffRange]);
  } catch {
    return [];
  }
  const renames = [];
  const deletedTests = [];
  const addedTests = [];
  const fields = raw.split("\0");
  for (let i = 0; i < fields.length && fields[i]; i += 1) {
    const status = fields[i];
    const source = fields[++i];
    if (status.startsWith("R") || status.startsWith("C")) {
      const dest = fields[++i];
      if (status.startsWith("R") && source && dest) {
        renames.push({ oldPath: source, newPath: dest });
      }
    } else if (headRef === null && source && TEST_FILE_RE.test(source)) {
      if (status.startsWith("D")) deletedTests.push(source);
      else if (status.startsWith("A")) addedTests.push(source);
    }
  }

  if (headRef === null && deletedTests.length > 0) {
    const alreadyPairedOld = new Set(renames.map((r) => r.oldPath));
    const alreadyPairedNew = new Set(renames.map((r) => r.newPath));
    const untracked = [
      ...gitNameSet(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"]),
    ];
    const candidateAdded = [...new Set([...addedTests, ...untracked])].filter(
      (p) => TEST_FILE_RE.test(p) && !alreadyPairedNew.has(p),
    );
    const candidateDeleted = deletedTests.filter((p) => !alreadyPairedOld.has(p));

    if (candidateDeleted.length > 0 && candidateAdded.length > 0) {
      const baseContents = new Map(
        candidateDeleted.map((p) => [p, readTextAtRef(repoRoot, p, baseSha)]),
      );
      const headContents = new Map(
        candidateAdded.map((p) => [p, readTextAtRef(repoRoot, p, null)]),
      );
      const pairs = [];
      for (const oldPath of candidateDeleted) {
        const baseSrc = baseContents.get(oldPath);
        if (baseSrc === null) continue;
        for (const newPath of candidateAdded) {
          const headSrc = headContents.get(newPath);
          if (headSrc === null) continue;
          const score = normalizedLineOverlapScore(baseSrc, headSrc);
          if (score >= 0.5) pairs.push({ oldPath, newPath, score });
        }
      }
      pairs.sort(
        (a, b) =>
          b.score - a.score ||
          a.oldPath.localeCompare(b.oldPath) ||
          a.newPath.localeCompare(b.newPath),
      );
      const usedOld = new Set();
      const usedNew = new Set();
      for (const pair of pairs) {
        if (usedOld.has(pair.oldPath) || usedNew.has(pair.newPath)) continue;
        usedOld.add(pair.oldPath);
        usedNew.add(pair.newPath);
        renames.push({ oldPath: pair.oldPath, newPath: pair.newPath });
      }
    }
  }
  return renames;
}

function compareTestSources({ relPath, baseSrc, curSrc, violations, newAllowSkips }) {
  if (baseSrc !== null && curSrc === null) {
    violations.push({
      path: relPath,
      line: 1,
      kind: "test-file-deleted",
      allowReason: null,
    });
    return;
  }
  if (curSrc === null) return;

  if (baseSrc !== null) {
    const baseAssertions = countAssertions(baseSrc);
    const curAssertions = countAssertions(curSrc);
    if (curAssertions < baseAssertions) {
      violations.push({
        path: relPath,
        line: 1,
        kind: `test-assertions-removed (${baseAssertions} -> ${curAssertions})`,
        allowReason: null,
      });
    }
  }

  const baseFindings = baseSrc !== null ? scanJsTestSkips(relPath, baseSrc) : [];
  const curFindings = scanJsTestSkips(relPath, curSrc);

  const baseUnannotated = new Map();
  const baseAnnotated = new Map();
  for (const f of baseFindings) {
    const targetMap = f.allowReason === null ? baseUnannotated : baseAnnotated;
    targetMap.set(f.kind, (targetMap.get(f.kind) || 0) + 1);
  }

  const seenUnannotated = new Map();
  const seenAnnotated = new Map();
  for (const f of curFindings) {
    if (f.kind.endsWith(".only")) {
      // `.only` is ALWAYS an unconditional violation (never excused by allow-skip or base).
      const nextCount = (seenUnannotated.get(f.kind) || 0) + 1;
      seenUnannotated.set(f.kind, nextCount);
      if (nextCount > (baseUnannotated.get(f.kind) || 0)) {
        violations.push(f);
      }
      continue;
    }
    if (f.allowReason === null) {
      const nextCount = (seenUnannotated.get(f.kind) || 0) + 1;
      seenUnannotated.set(f.kind, nextCount);
      if (nextCount > (baseUnannotated.get(f.kind) || 0)) {
        violations.push(f);
      }
    } else {
      const nextCount = (seenAnnotated.get(f.kind) || 0) + 1;
      seenAnnotated.set(f.kind, nextCount);
      if (nextCount > (baseAnnotated.get(f.kind) || 0)) {
        newAllowSkips.push(f);
      }
    }
  }
}

export function scanTestIntegrity(repoRoot, baseSha, changedPaths, { headRef = null } = {}) {
  const violations = [];
  const newAllowSkips = [];
  const handledPaths = new Set();

  // Preserve test rename pairs (`R*` oldPath -> newPath) so renamed tests compare
  // base(oldPath) vs head(newPath) rather than falsely flagging oldPath as deleted.
  const renames = collectTestRenames(repoRoot, baseSha, headRef);
  for (const { oldPath, newPath } of renames) {
    if (!TEST_FILE_RE.test(oldPath)) continue;
    handledPaths.add(oldPath);
    handledPaths.add(newPath);
    if (!TEST_FILE_RE.test(newPath)) {
      violations.push({
        path: oldPath,
        line: 1,
        kind: "test-file-deleted",
        allowReason: null,
      });
      continue;
    }
    const baseSrc = readTextAtRef(repoRoot, oldPath, baseSha);
    const curSrc = readTextAtRef(repoRoot, newPath, headRef);
    compareTestSources({ relPath: newPath, baseSrc, curSrc, violations, newAllowSkips });
  }

  for (const rel of changedPaths) {
    if (handledPaths.has(rel) || !TEST_FILE_RE.test(rel)) continue;
    const baseSrc = readTextAtRef(repoRoot, rel, baseSha);
    const curSrc = readTextAtRef(repoRoot, rel, headRef);
    compareTestSources({ relPath: rel, baseSrc, curSrc, violations, newAllowSkips });
  }

  return { violations, newAllowSkips };
}

export function evaluateTriggers(repoRoot, { explicitBase = null, snapshot = null } = {}) {
  const snap = snapshot ?? computeTreeFingerprint(repoRoot);
  const baseSha = resolveBaseSha(repoRoot, explicitBase);
  const changedPaths = collectChangedPaths(repoRoot, baseSha);
  const { specs, bootstrapFallback, warnings } = loadChecksConfig(repoRoot, baseSha);

  const triggeredChecks = [];
  for (const spec of specs) {
    const matchedPaths = changedPaths.filter((p) => spec.when.some((pat) => matchesGlob(p, pat)));
    if (matchedPaths.length > 0) {
      triggeredChecks.push({
        id: spec.id,
        check: spec.check,
        why: spec.why,
        matchedPaths,
      });
    }
  }

  const gateTouchedPaths = detectGateTouches(changedPaths);
  const { violations: testViolations, newAllowSkips } = scanTestIntegrity(
    repoRoot,
    baseSha,
    changedPaths,
  );

  return {
    headSha: snap.headSha,
    treeFingerprint: snap.treeFingerprint,
    fp12: snap.fp12,
    proofDir: `${PROOF_DIR_REL}/${snap.fp12}`,
    baseSha,
    changedPaths,
    docsOnly: isDocsOnlyDiff(changedPaths),
    triggeredChecks,
    gateTouchedPaths,
    testViolations,
    newAllowSkips,
    bootstrapFallback,
    warnings,
  };
}

// ---- evidence.md parsing & verification ----------------------------------

export function parseEvidenceFields(text) {
  const fields = new Map();
  let currentKey = null;
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const stripped = rawLine.trim();
    if (stripped === "---" || stripped === "***" || stripped === "___") {
      currentKey = null;
      continue;
    }
    const m = EVIDENCE_KEY_RE.exec(stripped);
    if (m) {
      const key = m[1].toUpperCase();
      if (EVIDENCE_KNOWN_KEYS.has(key)) {
        currentKey = key;
        const val = (m[2] || "").trim();
        fields.set(key, val ? [val] : []);
        continue;
      }
    }
    if (currentKey !== null && stripped) {
      fields.get(currentKey).push(stripped);
    }
  }
  const out = {};
  for (const [k, lines] of fields.entries()) out[k] = lines.join("\n").trim();
  return out;
}

function isNonemptyExplanation(value) {
  const norm = String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
  return Boolean(norm) && !["none", "na", "null", "todo", "tbd"].includes(norm);
}

export function extractE2eProofCandidates(e2eText) {
  const candidates = [];
  const seen = new Set();
  const add = (raw) => {
    const cleaned = raw
      .trim()
      .replace(/^[`'"]+|[`'"]+$/g, "")
      .replace(/[.,;:]+$/, "");
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      candidates.push(cleaned);
    }
  };

  // Extract complete backtick-quoted proof paths first (preserving spaces in filenames)
  // and mask their spans so PROOF_PATH_RE cannot emit truncated bare fragments.
  const chars = [...String(e2eText || "")];
  BACKTICK_TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = BACKTICK_TOKEN_RE.exec(e2eText)) !== null) {
    for (let i = m.index; i < m.index + m[0].length; i++) chars[i] = " ";
    const tok = m[1].trim();
    const normTok = tok.replaceAll("\\", "/");
    if (normTok.startsWith(".verify/proof/") || normTok.startsWith("./.verify/proof/")) {
      add(tok);
    }
  }

  const outsideBackticks = chars.join("");
  PROOF_PATH_RE.lastIndex = 0;
  while ((m = PROOF_PATH_RE.exec(outsideBackticks)) !== null) {
    add(m[0]);
  }

  for (const line of String(e2eText || "").split(/\r?\n/)) {
    const body = line.trim().replace(/^(?:[-*]|\d+\.)\s+/, "");
    if (!body) continue;
    const btOnly = /^`([^`\r\n]+)`$/.exec(body);
    if (btOnly) {
      const tok = btOnly[1].trim();
      const normTok = tok.replaceAll("\\", "/");
      if (
        (tok.includes("/") || tok.includes("\\")) &&
        !normTok.startsWith("http://") &&
        !normTok.startsWith("https://") &&
        (!tok.includes(" ") ||
          normTok.startsWith("/") ||
          normTok.startsWith("./") ||
          normTok.startsWith("../") ||
          normTok.startsWith(".verify/"))
      ) {
        add(tok);
      }
      continue;
    }
    if (
      (body.includes("/") || body.includes("\\")) &&
      !body.includes(" ") &&
      !body.startsWith("http://") &&
      !body.startsWith("https://")
    ) {
      add(body);
    }
  }
  return candidates;
}

function validateProofPath(repoRoot, rawPath, fp12) {
  const normStr = rawPath.replaceAll("\\", "/");
  if (normStr.startsWith("/") || /^[A-Za-z]:\//.test(normStr)) {
    return {
      ok: false,
      reason: `proof path ${JSON.stringify(rawPath)} must be relative inside .verify/proof/${fp12}/`,
    };
  }
  const parts = normStr.split("/").filter((p) => p !== "" && p !== ".");
  if (parts.includes("..")) {
    return {
      ok: false,
      reason: `proof path ${JSON.stringify(rawPath)} escapes .verify/proof/${fp12}/`,
    };
  }

  // Reject symlinks anywhere along the proof path.
  let cur = repoRoot;
  for (const part of parts) {
    cur = join(cur, part);
    const st = safeLstat(cur);
    if (st && st.isSymbolicLink()) {
      return { ok: false, reason: `proof path ${JSON.stringify(rawPath)} must not use symlinks` };
    }
  }

  const normalizedRel = posix.normalize(normStr);
  const expectedPrefix = `.verify/proof/${fp12}/`;
  if (!normalizedRel.startsWith(expectedPrefix) || normalizedRel === expectedPrefix) {
    return {
      ok: false,
      reason: `proof path ${JSON.stringify(rawPath)} is stale or outside .verify/proof/${fp12}/`,
    };
  }

  const target = join(repoRoot, ...parts);
  const st = safeLstat(target);
  if (!st || !st.isFile()) {
    return { ok: false, reason: `proof file ${JSON.stringify(rawPath)} does not exist` };
  }
  if (st.size <= 0) {
    return { ok: false, reason: `proof file ${JSON.stringify(rawPath)} is empty` };
  }
  return { ok: true, reason: "", normalizedRel };
}

const NON_RUNTIME_LAYER_PATTERNS = [
  "*.md",
  "**/*.md",
  "**/*.d.ts",
  "src/test/**",
  "packages/*/test/**",
  "**/__tests__/**",
];

function classifyTouchedRuntimeLayers(changedPaths) {
  const layers = new Set();
  for (const raw of changedPaths) {
    const p = normalizeRel(raw);
    if (!p) continue;
    if (RUNTIME_CORE_PATTERNS.some((pat) => matchesGlob(p, pat))) {
      layers.add("core");
    }
    if (TEST_FILE_RE.test(p) || NON_RUNTIME_LAYER_PATTERNS.some((pat) => matchesGlob(p, pat))) {
      continue;
    }
    if (RUNTIME_UI_PATTERNS.some((pat) => matchesGlob(p, pat))) {
      layers.add("ui");
    }
    if (RUNTIME_SERVER_PATTERNS.some((pat) => matchesGlob(p, pat))) {
      layers.add("server");
    }
  }
  return layers;
}

const LIGHT_THEME_WORD_RE = /(?:^|[^a-z0-9])light(?:[^a-z0-9]|$)/i;
const DARK_THEME_WORD_RE = /(?:^|[^a-z0-9])dark(?:[^a-z0-9]|$)/i;

function hasDistinctLightAndDarkImageProofs(e2eRaw, imageProofs) {
  if (imageProofs.length < 2) return false;
  const validSet = new Set(imageProofs);
  const lightImages = new Set();
  const darkImages = new Set();

  for (const line of String(e2eRaw || "").split(/\r?\n/)) {
    const cands = extractE2eProofCandidates(line);
    const lineImages = [];
    for (const raw of cands) {
      const norm = posix.normalize(raw.replaceAll("\\", "/"));
      if (validSet.has(norm) && !lineImages.includes(norm)) {
        lineImages.push(norm);
      }
    }
    if (lineImages.length === 0) continue;

    // Mask out proof path substrings so one path's filename doesn't taint another path's description.
    let lineText = line;
    for (const raw of cands) {
      lineText = lineText.replaceAll(raw, " ");
    }
    const lineHasLight = LIGHT_THEME_WORD_RE.test(lineText);
    const lineHasDark = DARK_THEME_WORD_RE.test(lineText);

    // For lines citing multiple images with both theme words, only assign a theme from a
    // clause that identifies a single screenshot (e.g. `a.png (light), b.png (dark)`),
    // never from a combined/ambiguous description (e.g. `a.png, b.png — light captured; dark pending`).
    const clauseThemes = new Map();
    if (lineHasLight && lineHasDark && lineImages.length >= 2) {
      for (const clause of line.split(/[,;|]/)) {
        const clauseCands = extractE2eProofCandidates(clause);
        const clauseImages = [];
        for (const raw of clauseCands) {
          const norm = posix.normalize(raw.replaceAll("\\", "/"));
          if (validSet.has(norm) && !clauseImages.includes(norm)) {
            clauseImages.push(norm);
          }
        }
        if (clauseImages.length !== 1) continue;
        let clauseText = clause;
        for (const raw of clauseCands) {
          clauseText = clauseText.replaceAll(raw, " ");
        }
        const cLight = LIGHT_THEME_WORD_RE.test(clauseText);
        const cDark = DARK_THEME_WORD_RE.test(clauseText);
        if (cLight && !cDark) clauseThemes.set(clauseImages[0], "light");
        else if (cDark && !cLight) clauseThemes.set(clauseImages[0], "dark");
      }
    }

    for (const img of lineImages) {
      const name = basename(img);
      const nameLight = LIGHT_THEME_WORD_RE.test(name);
      const nameDark = DARK_THEME_WORD_RE.test(name);
      if (nameLight && !nameDark) {
        lightImages.add(img);
      } else if (nameDark && !nameLight) {
        darkImages.add(img);
      } else if (lineHasLight && !lineHasDark) {
        lightImages.add(img);
      } else if (lineHasDark && !lineHasLight) {
        darkImages.add(img);
      } else if (clauseThemes.get(img) === "light") {
        lightImages.add(img);
      } else if (clauseThemes.get(img) === "dark") {
        darkImages.add(img);
      }
    }
  }

  for (const l of lightImages) {
    for (const d of darkImages) {
      if (l !== d) return true;
    }
  }
  return false;
}

function isGateOverridableTestViolation(v) {
  return v.kind === "test-file-deleted" || v.kind.startsWith("test-assertions-removed");
}

export function verifyEvidenceDetailed(repoRoot, { explicitBase = null, snapshot = null } = {}) {
  let evPath;
  try {
    evPath = assertSafeVerifyPath(repoRoot, EVIDENCE_REL);
  } catch (err) {
    return { ok: false, reason: err.message, meta: {} };
  }
  const st = safeLstat(evPath);
  if (st && st.isSymbolicLink()) {
    return { ok: false, reason: ".verify/evidence.md must not be a symlink", meta: {} };
  }
  if (!st || !st.isFile()) {
    return { ok: false, reason: "missing .verify/evidence.md (run dikw-web-verify)", meta: {} };
  }
  let text;
  try {
    text = readFileSync(evPath, "utf8");
  } catch (err) {
    return { ok: false, reason: `unreadable .verify/evidence.md: ${err.message}`, meta: {} };
  }

  // Reject malformed `.harness/manifest.json` so corrupting the manifest cannot bypass verification.
  const manifestPath = join(repoRoot, ".harness", "manifest.json");
  const manifestSt = safeLstat(manifestPath);
  if (manifestSt) {
    if (manifestSt.isSymbolicLink() || !manifestSt.isFile()) {
      return {
        ok: false,
        reason: "invalid .harness/manifest.json (must be a regular file)",
        meta: {},
      };
    }
    try {
      const parsedManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      if (!parsedManifest || typeof parsedManifest !== "object" || Array.isArray(parsedManifest)) {
        return {
          ok: false,
          reason: "invalid .harness/manifest.json (top-level must be a JSON object)",
          meta: {},
        };
      }
    } catch {
      return { ok: false, reason: "invalid .harness/manifest.json (malformed JSON)", meta: {} };
    }
  }

  const fields = parseEvidenceFields(text);
  const verdict = (fields.VERDICT || "").trim().toUpperCase();
  if (verdict !== "PASS") {
    return {
      ok: false,
      reason: `.verify/evidence.md VERDICT must be PASS (got ${JSON.stringify(verdict || "missing")})`,
      meta: {},
    };
  }

  const snap = snapshot ?? computeTreeFingerprint(repoRoot);

  // Inspect stamp first so stacked-branch `base_sha` recorded by `verify-check.mjs`
  // is honored consistently across `evidence-check`, `PreToolUse`, and `Stop`.
  const preStamp = verifyStamp(repoRoot, { snapshot: snap });
  if (!preStamp.ok) {
    return { ok: false, reason: preStamp.reason, meta: {} };
  }
  const stampBaseSha =
    typeof preStamp.stamp?.base_sha === "string" && preStamp.stamp.base_sha.trim()
      ? preStamp.stamp.base_sha.trim()
      : null;

  let effectiveBaseArg = explicitBase;
  if (explicitBase !== null) {
    let resolvedExplicit;
    try {
      resolvedExplicit = resolveBaseSha(repoRoot, explicitBase);
    } catch (err) {
      return { ok: false, reason: err.message, meta: {} };
    }
    if (stampBaseSha && resolvedExplicit !== stampBaseSha) {
      return {
        ok: false,
        reason:
          `--base ${JSON.stringify(explicitBase)} (${resolvedExplicit.slice(0, 12)}) does not match ` +
          `verification stamp base_sha (${stampBaseSha.slice(0, 12)}); re-run verify-check with --base`,
        meta: {},
      };
    }
  } else if (stampBaseSha && stampBaseSha !== "UNBORN") {
    effectiveBaseArg = stampBaseSha;
  }

  let report;
  try {
    report = evaluateTriggers(repoRoot, { explicitBase: effectiveBaseArg, snapshot: snap });
  } catch (err) {
    return { ok: false, reason: err.message, meta: {} };
  }

  const evHead = (fields["HEAD-SHA"] || "").trim().replace(/^`|`$/g, "");
  const evFp = (fields["TREE-FINGERPRINT"] || "").trim().replace(/^`|`$/g, "");
  if (evHead !== report.headSha) {
    return {
      ok: false,
      reason: `.verify/evidence.md HEAD-SHA mismatch (expected ${report.headSha}, got ${evHead || "missing"})`,
      meta: {},
    };
  }
  if (evFp !== report.treeFingerprint) {
    return {
      ok: false,
      reason:
        ".verify/evidence.md TREE-FINGERPRINT is stale (files changed since evidence was written)",
      meta: {},
    };
  }

  // Enforce tier eligibility (`full` required for non-doc diffs).
  const stampCheck = verifyStamp(repoRoot, {
    snapshot: snap,
    requireFull: !report.docsOnly,
  });
  if (!stampCheck.ok) {
    return { ok: false, reason: stampCheck.reason, meta: {} };
  }

  const testsVal = (fields.TESTS || "").trim();
  if (!testsVal) {
    return { ok: false, reason: ".verify/evidence.md missing TESTS summary", meta: {} };
  }
  for (const pat of TEST_FAILURE_PATTERNS) {
    if (pat.test(testsVal)) {
      return {
        ok: false,
        reason: `.verify/evidence.md TESTS reports failures/errors: ${JSON.stringify(testsVal)}`,
        meta: {},
      };
    }
  }

  const stampAllowGate = Boolean(stampCheck.stamp?.allow_gate_change);
  const blockingTestViolations = report.testViolations.filter(
    (v) => !(stampAllowGate && isGateOverridableTestViolation(v)),
  );
  if (blockingTestViolations.length > 0) {
    const sample = blockingTestViolations[0];
    return {
      ok: false,
      reason:
        `test integrity violation at ${sample.path}:${sample.line} (${sample.kind}); ` +
        "restore assertions/tests or annotate new skips with `// verify: allow-skip - <reason>` and disclose in NOT-CHECKED",
      meta: {},
    };
  }

  const notChecked = (fields["NOT-CHECKED"] || "").trim();
  if (!notChecked) {
    return { ok: false, reason: ".verify/evidence.md missing NOT-CHECKED field", meta: {} };
  }

  const stampSkipped = Number(stampCheck.stamp?.skipped_tests || 0);
  const skipMatches = [...testsVal.matchAll(/\b(\d+)\s+skipped\b/gi)].map((m) => Number(m[1]));
  if (stampSkipped > 0) {
    if (skipMatches.length === 0 || skipMatches[0] !== stampSkipped) {
      return {
        ok: false,
        reason:
          `.verify/evidence.md TESTS must accurately report ${stampSkipped} skipped test(s) ` +
          `(got ${skipMatches.length > 0 ? `${skipMatches[0]} skipped` : "no skip count"})`,
        meta: {},
      };
    }
    if (!isNonemptyExplanation(notChecked)) {
      return {
        ok: false,
        reason: `.verify/evidence.md NOT-CHECKED must disclose the ${stampSkipped} runtime skipped test(s) recorded by verify-check`,
        meta: {},
      };
    }
  } else if (skipMatches.some((n) => n > 0) && !isNonemptyExplanation(notChecked)) {
    return {
      ok: false,
      reason: ".verify/evidence.md NOT-CHECKED must explain skipped tests reported in TESTS",
      meta: {},
    };
  }

  if (report.newAllowSkips.length > 0) {
    if (!isNonemptyExplanation(notChecked)) {
      return {
        ok: false,
        reason:
          ".verify/evidence.md NOT-CHECKED must disclose newly added `// verify: allow-skip` entries",
        meta: {},
      };
    }
    const ncLower = notChecked.toLowerCase();
    for (const skip of report.newAllowSkips) {
      const reasonOk = skip.allowReason && ncLower.includes(skip.allowReason.toLowerCase());
      const pathOk =
        ncLower.includes(skip.path.toLowerCase()) ||
        ncLower.includes(basename(skip.path).toLowerCase());
      if (!reasonOk && !pathOk) {
        return {
          ok: false,
          reason: `.verify/evidence.md NOT-CHECKED must mention allow-skip in ${skip.path}`,
          meta: {},
        };
      }
    }
  }

  const requiredIds = report.triggeredChecks.map((c) => c.id);
  const needsGateChange = report.gateTouchedPaths.length > 0 || stampAllowGate;
  if (needsGateChange) {
    const gateChange = (fields["GATE-CHANGE"] || "").trim();
    if (!isNonemptyExplanation(gateChange)) {
      const why =
        report.gateTouchedPaths.length > 0
          ? `locked paths touched: ${report.gateTouchedPaths.slice(0, 3).join(", ")}`
          : "verification stamp was created with `--allow-gate-change`";
      return {
        ok: false,
        reason: `.verify/evidence.md requires a non-'none' GATE-CHANGE explanation (${why})`,
        meta: {},
      };
    }
    if (!requiredIds.includes("gate-machinery")) requiredIds.push("gate-machinery");
  }

  const triggeredRaw = fields.TRIGGERED || "";
  const triggeredStatuses = new Map();
  TRIGGER_ENTRY_RE.lastIndex = 0;
  let tm;
  while ((tm = TRIGGER_ENTRY_RE.exec(triggeredRaw)) !== null) {
    triggeredStatuses.set(tm[1].toLowerCase(), tm[2].toUpperCase());
  }
  const missingOrFailed = requiredIds.filter((cid) => triggeredStatuses.get(cid) !== "PASS");
  if (missingOrFailed.length > 0) {
    return {
      ok: false,
      reason: ".verify/evidence.md TRIGGERED missing PASS for: " + missingOrFailed.join(", "),
      meta: {},
    };
  }

  const e2eRaw = fields.E2E || "";
  const proofCandidates = extractE2eProofCandidates(e2eRaw);
  if (proofCandidates.length === 0) {
    return {
      ok: false,
      reason: `.verify/evidence.md E2E must cite at least one non-empty proof file inside .verify/proof/${report.fp12}/`,
      meta: {},
    };
  }
  const validatedNormalized = [];
  for (const cand of proofCandidates) {
    const res = validateProofPath(repoRoot, cand, report.fp12);
    if (!res.ok) return { ok: false, reason: res.reason, meta: {} };
    validatedNormalized.push(res.normalizedRel);
  }
  const uniqueProofs = [...new Set(validatedNormalized)];

  const touchedLayers = classifyTouchedRuntimeLayers(report.changedPaths);
  if (touchedLayers.has("ui")) {
    const imageProofs = uniqueProofs.filter((p) => IMAGE_PROOF_EXT_RE.test(p));
    if (!hasDistinctLightAndDarkImageProofs(e2eRaw, imageProofs)) {
      return {
        ok: false,
        reason:
          `.verify/evidence.md E2E must cite at least 2 distinct screenshot proof images (.png/.jpg/.jpeg/.webp) ` +
          `explicitly covering both light and dark themes under .verify/proof/${report.fp12}/ for UI runtime changes`,
        meta: {},
      };
    }
  }
  const requiredNonUiLayers = [...touchedLayers].filter((layer) => layer !== "ui");
  if (requiredNonUiLayers.length > 0) {
    const missingNonUiMarkers = requiredNonUiLayers.filter(
      (layer) => !LAYER_MARKER_RE[layer].test(e2eRaw),
    );
    if (missingNonUiMarkers.length > 0) {
      return {
        ok: false,
        reason:
          `.verify/evidence.md E2E must include layer-specific runtime proof markers for touched ` +
          `layer(s) (${requiredNonUiLayers.join(", ")}) — missing: ${missingNonUiMarkers.join(", ")}`,
        meta: {},
      };
    }
  }
  if (touchedLayers.size >= 2) {
    const nonImageProofs = uniqueProofs.filter((p) => !IMAGE_PROOF_EXT_RE.test(p));
    const nonUiLayerCount = touchedLayers.size - (touchedLayers.has("ui") ? 1 : 0);
    const hasDistinctPerLayer =
      uniqueProofs.length >= touchedLayers.size && nonImageProofs.length >= nonUiLayerCount;
    const missingMarkers = [...touchedLayers].filter(
      (layer) => !LAYER_MARKER_RE[layer].test(e2eRaw),
    );
    if (!hasDistinctPerLayer && missingMarkers.length > 0) {
      return {
        ok: false,
        reason:
          `.verify/evidence.md E2E must cover all touched runtime layers (${[...touchedLayers].join(", ")}) ` +
          `with distinct proof files or explicit layer markers (missing: ${missingMarkers.join(", ")})`,
        meta: {},
      };
    }
  }

  const verifiedBy = (fields["VERIFIED-BY"] || "").trim().replace(/^`|`$/g, "");
  const expectedSuffix = `,fp:${report.fp12}`;
  if (
    !verifiedBy ||
    verifiedBy.includes("\n") ||
    !verifiedBy.endsWith(expectedSuffix) ||
    verifiedBy.length <= expectedSuffix.length
  ) {
    return {
      ok: false,
      reason: `.verify/evidence.md VERIFIED-BY must be a single line ending with ${JSON.stringify(expectedSuffix)}`,
      meta: {},
    };
  }

  return {
    ok: true,
    reason: "evidence valid",
    meta: {
      headSha: report.headSha,
      treeFingerprint: report.treeFingerprint,
      fp12: report.fp12,
      verifiedBy,
      tier: stampCheck.stamp.tier,
    },
  };
}

export function verifyStopBlocked(repoRoot, { snapshot = null } = {}) {
  let evPath;
  let nhPath;
  try {
    evPath = assertSafeVerifyPath(repoRoot, EVIDENCE_REL);
    nhPath = assertSafeVerifyPath(repoRoot, NEEDS_HUMAN_REL);
  } catch (err) {
    return { ok: false, reason: err.message };
  }
  const evSt = safeLstat(evPath);
  const nhSt = safeLstat(nhPath);
  if (!evSt || evSt.isSymbolicLink() || !evSt.isFile()) {
    return { ok: false, reason: "missing .verify/evidence.md" };
  }
  if (!nhSt || nhSt.isSymbolicLink() || !nhSt.isFile()) {
    return { ok: false, reason: "missing .verify/NEEDS-HUMAN.md" };
  }
  let fields;
  let nhText;
  try {
    fields = parseEvidenceFields(readFileSync(evPath, "utf8"));
    nhText = readFileSync(nhPath, "utf8");
  } catch (err) {
    return { ok: false, reason: `unreadable escalation files: ${err.message}` };
  }

  const verdict = (fields.VERDICT || "").trim().toUpperCase();
  if (verdict !== "BLOCKED") {
    return { ok: false, reason: `VERDICT is ${JSON.stringify(verdict || "missing")}, not BLOCKED` };
  }
  const snap = snapshot ?? computeTreeFingerprint(repoRoot);
  if ((fields["HEAD-SHA"] || "").trim().replace(/^`|`$/g, "") !== snap.headSha) {
    return { ok: false, reason: "BLOCKED evidence HEAD-SHA mismatch" };
  }
  if ((fields["TREE-FINGERPRINT"] || "").trim().replace(/^`|`$/g, "") !== snap.treeFingerprint) {
    return { ok: false, reason: "BLOCKED evidence TREE-FINGERPRINT mismatch" };
  }
  if (!nhText.trim() || !nhText.includes(snap.fp12)) {
    return {
      ok: false,
      reason: ".verify/NEEDS-HUMAN.md must be non-empty and contain current fp12/TREE-FINGERPRINT",
    };
  }
  return { ok: true, reason: "blocked verdict with NEEDS-HUMAN.md recorded" };
}

// ---- commit message & Verified-by trailer extraction ---------------------

function unwrapMessageValue(raw) {
  const m = CAT_HEREDOC_RE.exec(raw);
  if (m) return { value: m[3], error: "" };
  const stripped = raw.trim();
  if (stripped.startsWith("$(") && stripped.endsWith(")")) {
    return {
      value: null,
      error: "dynamic command-substitution commit message cannot be statically verified",
    };
  }
  if (/^\$(?:\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*)$/.test(stripped)) {
    return { value: null, error: "dynamic variable commit message cannot be statically verified" };
  }
  return { value: raw, error: "" };
}

function parseTrailersViaGit(repoRoot, message, extraTrailers) {
  let effectiveMsg = message;
  if (extraTrailers.length > 0) {
    const args = ["interpret-trailers"];
    for (const t of extraTrailers) args.push("--trailer", t);
    const resAdd = spawnSync("git", args, {
      input: effectiveMsg,
      encoding: "utf8",
      cwd: repoRoot,
      env: cleanGitEnv(),
      stdio: ["pipe", "pipe", "pipe"],
    });
    if (resAdd.status !== 0) return null;
    effectiveMsg = resAdd.stdout;
  }
  const res = spawnSync("git", ["interpret-trailers", "--parse"], {
    input: effectiveMsg,
    encoding: "utf8",
    cwd: repoRoot,
    env: cleanGitEnv(),
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (res.status !== 0) return null;
  const trailers = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    const eq = line.indexOf("=");
    if (colon > 0 && (eq === -1 || colon < eq)) {
      trailers.push([line.slice(0, colon).trim(), line.slice(colon + 1).trim()]);
    } else if (eq > 0) {
      trailers.push([line.slice(0, eq).trim(), line.slice(eq + 1).trim()]);
    }
  }
  return trailers;
}

function readMessageFile(fileArg, cwd, heredocStdin, flagLabel) {
  if (fileArg === "-") {
    if (heredocStdin === null) {
      return {
        value: null,
        error: `dynamic \`${flagLabel}\` commit message without inline heredoc`,
      };
    }
    return { value: heredocStdin, error: "" };
  }
  const resolved = isAbsolute(fileArg) ? fileArg : join(cwd, fileArg);
  const st = safeLstat(resolved);
  if (!st || !st.isFile()) {
    return { value: null, error: `commit message file ${JSON.stringify(fileArg)} not readable` };
  }
  try {
    return { value: readFileSync(resolved, "utf8"), error: "" };
  } catch (err) {
    return {
      value: null,
      error: `commit message file ${JSON.stringify(fileArg)} unreadable: ${err.message}`,
    };
  }
}

function extractCommitMessage(targetRoot, subArgs, heredocStdin, { commandCwd = null } = {}) {
  const messages = [];
  const extraTrailers = [];
  let hasAmend = false;
  let hasNoEdit = false;
  let hasReedit = false;
  const cwd = commandCwd || targetRoot;

  let idx = 0;
  const n = subArgs.length;
  while (idx < n) {
    const tok = subArgs[idx];
    if (tok === "--") break;
    if (tok === "-m" || tok === "--message") {
      if (idx + 1 >= n)
        return { message: null, extraTrailers: [], error: "missing value for -m/--message" };
      const { value, error } = unwrapMessageValue(subArgs[idx + 1]);
      if (value === null) return { message: null, extraTrailers: [], error };
      messages.push(value);
      idx += 2;
      continue;
    }
    if (tok.startsWith("--message=")) {
      const { value, error } = unwrapMessageValue(tok.slice("--message=".length));
      if (value === null) return { message: null, extraTrailers: [], error };
      messages.push(value);
      idx += 1;
      continue;
    }
    if (tok === "-F" || tok === "--file") {
      if (idx + 1 >= n)
        return { message: null, extraTrailers: [], error: "missing value for -F/--file" };
      const { value, error } = readMessageFile(subArgs[idx + 1], cwd, heredocStdin, "-F -");
      if (value === null) return { message: null, extraTrailers: [], error };
      messages.push(value);
      idx += 2;
      continue;
    }
    if (tok.startsWith("--file=")) {
      const { value, error } = readMessageFile(
        tok.slice("--file=".length),
        cwd,
        heredocStdin,
        "--file=-",
      );
      if (value === null) return { message: null, extraTrailers: [], error };
      messages.push(value);
      idx += 1;
      continue;
    }
    if (tok === "-C" || tok === "--reuse-message") {
      if (idx + 1 >= n)
        return {
          message: null,
          extraTrailers: [],
          error: "missing revision for -C/--reuse-message",
        };
      const rev = subArgs[idx + 1];
      idx += 2;
      try {
        messages.push(gitText(targetRoot, ["log", "-1", "--format=%B", rev]));
      } catch {
        return {
          message: null,
          extraTrailers: [],
          error: `could not read commit message from revision ${JSON.stringify(rev)}`,
        };
      }
      continue;
    }
    if (tok.startsWith("--reuse-message=")) {
      const rev = tok.slice("--reuse-message=".length);
      idx += 1;
      try {
        messages.push(gitText(targetRoot, ["log", "-1", "--format=%B", rev]));
      } catch {
        return {
          message: null,
          extraTrailers: [],
          error: `could not read commit message from revision ${JSON.stringify(rev)}`,
        };
      }
      continue;
    }
    if (tok === "-c" || tok === "--reedit-message" || tok.startsWith("--reedit-message=")) {
      hasReedit = true;
      idx += tok === "-c" || tok === "--reedit-message" ? 2 : 1;
      continue;
    }
    if (tok === "--trailer") {
      if (idx + 1 >= n)
        return { message: null, extraTrailers: [], error: "missing value for --trailer" };
      extraTrailers.push(subArgs[idx + 1]);
      idx += 2;
      continue;
    }
    if (tok.startsWith("--trailer=")) {
      extraTrailers.push(tok.slice("--trailer=".length));
      idx += 1;
      continue;
    }
    if (tok === "--amend") {
      hasAmend = true;
      idx += 1;
      continue;
    }
    if (tok === "--no-edit") {
      hasNoEdit = true;
      idx += 1;
      continue;
    }
    if (tok === "--edit") {
      hasNoEdit = false;
      idx += 1;
      continue;
    }
    if (tok.startsWith("--")) {
      idx += COMMIT_LONG_VALUE_FLAGS.has(tok) ? 2 : 1;
      continue;
    }
    if (tok.startsWith("-") && tok.length > 1) {
      const flags = tok.slice(1);
      let consumedNext = false;
      for (let pos = 0; pos < flags.length; pos++) {
        const ch = flags[pos];
        if (ch === "m") {
          const tail = flags.slice(pos + 1);
          let rawVal;
          if (tail) {
            rawVal = tail;
          } else {
            if (idx + 1 >= n)
              return { message: null, extraTrailers: [], error: "missing value for -m" };
            rawVal = subArgs[idx + 1];
            consumedNext = true;
          }
          const { value, error } = unwrapMessageValue(rawVal);
          if (value === null) return { message: null, extraTrailers: [], error };
          messages.push(value);
          break;
        }
        if (ch === "F") {
          const tail = flags.slice(pos + 1);
          let fileArg = tail;
          if (!tail) {
            if (idx + 1 >= n)
              return { message: null, extraTrailers: [], error: "missing value for -F" };
            fileArg = subArgs[idx + 1];
            consumedNext = true;
          }
          const { value, error } = readMessageFile(fileArg, cwd, heredocStdin, "-F -");
          if (value === null) return { message: null, extraTrailers: [], error };
          messages.push(value);
          break;
        }
        if (ch === "C") {
          const tail = flags.slice(pos + 1);
          let rev = tail;
          if (!tail) {
            if (idx + 1 >= n)
              return { message: null, extraTrailers: [], error: "missing revision for -C" };
            rev = subArgs[idx + 1];
            consumedNext = true;
          }
          try {
            messages.push(gitText(targetRoot, ["log", "-1", "--format=%B", rev]));
          } catch {
            return {
              message: null,
              extraTrailers: [],
              error: `could not read commit message from revision ${JSON.stringify(rev)}`,
            };
          }
          break;
        }
        if (ch === "c") {
          hasReedit = true;
          if (pos === flags.length - 1) consumedNext = true;
          break;
        }
        if (ch === "t") {
          if (pos === flags.length - 1) consumedNext = true;
          break;
        }
        if (COMMIT_SHORT_OPTIONAL_VALUE_FLAGS.has(ch)) break;
      }
      idx += consumedNext ? 2 : 1;
      continue;
    }
    idx += 1;
  }

  if (hasReedit) {
    return {
      message: null,
      extraTrailers: [],
      error: "interactive `-c/--reedit-message` cannot be statically verified",
    };
  }
  if (messages.length === 0) {
    if (hasAmend && hasNoEdit) {
      try {
        messages.push(gitText(targetRoot, ["log", "-1", "--format=%B", "HEAD"]));
      } catch {
        return {
          message: null,
          extraTrailers: [],
          error: "could not read HEAD commit message for `--amend --no-edit`",
        };
      }
    } else {
      return {
        message: null,
        extraTrailers: [],
        error:
          "bare/interactive `git commit` without explicit `-m`/`-F`/`--trailer` cannot be verified",
      };
    }
  }
  return { message: messages.join("\n\n"), extraTrailers, error: "" };
}

function verifiedByValues(trailers) {
  return trailers
    .filter(([k, v]) => k.toLowerCase() === "verified-by" && v.trim())
    .map(([, v]) => v.trim());
}

function resolveCommitWindowsShell(windowsShell, command) {
  if (typeof windowsShell === "boolean") return windowsShell;
  if (command.includes("`r`n") || command.includes("`n")) return true;
  return process.platform === "win32";
}

// ---- commit gate evaluation ----------------------------------------------

export function evaluateCommitGate(
  repoRoot,
  {
    command,
    mode = null,
    sessionId = "default",
    commandCwd = null,
    windowsShell = false,
    cwdKnown = true,
    client = "claude",
  },
) {
  const effectiveMode = resolveMode(mode);
  const labelShellModes = windowsShell === null ? [false, true] : [Boolean(windowsShell)];

  // Mechanical block on Agent self-attaching `gate-change` PR label:
  // ALWAYS blocked (even in `observe` mode; only `off` disables the hook).
  if (effectiveMode !== "off") {
    for (const useWin of labelShellModes) {
      const labelErr = findGateChangeLabelAttempt(command, { windowsShell: useWin });
      if (labelErr !== null) {
        appendGateLog(repoRoot, {
          timestamp: utcNowIso(),
          event: "pretool-gate-change-label",
          mode: effectiveMode,
          session_id: sessionId,
          client,
          would_block: true,
          reason: labelErr,
        });
        return {
          allowed: false,
          exitCode: 2,
          message:
            `[verify-gate:${effectiveMode}] blocked: ${labelErr}. ` +
            "Only a human maintainer may apply the `gate-change` label on GitHub after review.",
        };
      }
    }
  }

  if (effectiveMode === "off") {
    return { allowed: true, exitCode: 0, message: "" };
  }

  const baseCwd = cwdKnown ? resolve(commandCwd || repoRoot) : ".";
  const commitWinShell = resolveCommitWindowsShell(windowsShell, command);
  const invocations = findCommitInvocations(command, baseCwd, { windowsShell: commitWinShell });
  if (invocations.length === 0) {
    return { allowed: true, exitCode: 0, message: "" };
  }

  const inFamilyRoots = [];
  const failures = [];
  let sawBypassReason = null;

  for (const inv of invocations) {
    if (!inv.targetDir || !isAbsolute(inv.targetDir)) {
      failures.push({
        root: repoRoot,
        reason: "hook lacks the execution directory; use git -C <absolute-worktree> commit",
      });
      continue;
    }
    const targetRoot = tryResolveRepoRoot(inv.targetDir);
    if (!targetRoot) {
      failures.push({
        root: inv.targetDir,
        reason: "could not resolve the commit's target worktree",
      });
      continue;
    }
    const familyRoot = sameRepoFamily(targetRoot, repoRoot);
    if (!familyRoot) {
      // Target belongs to another repository (e.g. dikw-core) — pass through.
      continue;
    }
    inFamilyRoots.push(familyRoot);

    const {
      message: msgText,
      extraTrailers,
      error: msgErr,
    } = extractCommitMessage(familyRoot, inv.subArgs, inv.heredocStdin, {
      commandCwd: inv.commandCwd,
    });

    let trailers = null;
    if (msgText !== null) {
      trailers = parseTrailersViaGit(familyRoot, msgText, extraTrailers);
      if (trailers !== null) {
        const vbVals = verifiedByValues(trailers);
        let noneBypass = null;
        for (const v of vbVals) {
          const m = VERIFIED_BY_NONE_RE.exec(v);
          if (m && m[1].trim()) {
            noneBypass = m[1].trim();
            break;
          }
        }
        if (noneBypass !== null) {
          // Keep VERDICT: BLOCKED authoritative for commits per AGENTS.md:
          // a `Verified-by: none` trailer cannot override a recorded BLOCKED verdict.
          try {
            const evPath = assertSafeVerifyPath(familyRoot, EVIDENCE_REL);
            const evSt = safeLstat(evPath);
            if (evSt && evSt.isFile()) {
              const evFields = parseEvidenceFields(readFileSync(evPath, "utf8"));
              if ((evFields.VERDICT || "").trim().toUpperCase() === "BLOCKED") {
                failures.push({
                  root: familyRoot,
                  reason:
                    "commits remain blocked while .verify/evidence.md records VERDICT: BLOCKED",
                });
                continue;
              }
            }
          } catch (err) {
            failures.push({ root: familyRoot, reason: err.message });
            continue;
          }
          sawBypassReason = `Verified-by: none - ${noneBypass}`;
          appendGateLog(familyRoot, {
            timestamp: utcNowIso(),
            event: "commit-bypass",
            mode: effectiveMode,
            session_id: sessionId,
            client,
            would_block: false,
            skip_reason: sawBypassReason,
          });
          continue;
        }
      }
    }

    if (inv.precededByMutator) {
      failures.push({
        root: familyRoot,
        reason:
          "compound command runs another step before `git commit` that may modify files; " +
          "run `node scripts/verify-check.mjs` and `git commit` in separate calls",
      });
      continue;
    }

    const snap = computeTreeFingerprint(familyRoot);
    const stampRes = verifyStamp(familyRoot, { snapshot: snap });
    if (!stampRes.ok) {
      failures.push({ root: familyRoot, reason: stampRes.reason });
      continue;
    }

    const parityRes = verifyCommitTreeParity(familyRoot, inv, snap.digests);
    if (!parityRes.ok) {
      let reason = parityRes.reason;
      if (inv.precededBySelectiveStage && reason.includes("staged index differs")) {
        reason +=
          "; run `git add` in a separate command before `git commit` so staged parity can be verified after staging";
      }
      failures.push({ root: familyRoot, reason });
      continue;
    }

    const evRes = verifyEvidenceDetailed(familyRoot, { snapshot: snap });
    if (!evRes.ok) {
      failures.push({ root: familyRoot, reason: evRes.reason });
      continue;
    }

    if (msgText === null) {
      failures.push({ root: familyRoot, reason: msgErr });
      continue;
    }
    if (trailers === null) {
      failures.push({
        root: familyRoot,
        reason: "failed to parse commit trailers via `git interpret-trailers`",
      });
      continue;
    }

    const expectedVb = String(evRes.meta.verifiedBy);
    const expectedFp12 = String(evRes.meta.fp12);
    const vbVals = verifiedByValues(trailers);
    if (vbVals.length === 0) {
      failures.push({
        root: familyRoot,
        reason:
          `commit message missing \`Verified-by: ${expectedVb}\` trailer ` +
          "(use multi `-m` or `--trailer`)",
      });
      continue;
    }
    if (!vbVals.includes(expectedVb) || !vbVals.some((v) => v.endsWith(`,fp:${expectedFp12}`))) {
      failures.push({
        root: familyRoot,
        reason:
          `commit \`Verified-by\` trailer (${JSON.stringify(vbVals.at(-1))}) does not match ` +
          `.verify/evidence.md (${JSON.stringify(expectedVb)})`,
      });
      continue;
    }
  }

  if (failures.length === 0) {
    for (const root of new Set(inFamilyRoots)) {
      const sess = loadSession(root, sessionId, client);
      const preCommitHead = gitHeadSha(root);
      if (sess.commit_blocks !== 0 || sess.last_approved_precommit_head !== preCommitHead) {
        sess.commit_blocks = 0;
        sess.last_approved_precommit_head = preCommitHead;
        saveSession(root, sess);
      }
    }
    if (sawBypassReason !== null && inFamilyRoots.length > 0) {
      return {
        allowed: true,
        exitCode: 0,
        message: `[verify-gate:${effectiveMode}] bypass accepted: ${sawBypassReason}`,
      };
    }
    return { allowed: true, exitCode: 0, message: "" };
  }

  const { root: targetRoot, reason } = failures[0];
  const stateRoot = sameRepoFamily(targetRoot, repoRoot) || repoRoot;
  const entry = {
    timestamp: utcNowIso(),
    event: "commit-gate",
    mode: effectiveMode,
    session_id: sessionId,
    client,
    target_repo: targetRoot,
    would_block: true,
    reason,
  };

  if (effectiveMode === "observe") {
    appendGateLog(stateRoot, entry);
    return {
      allowed: true,
      exitCode: 0,
      message:
        `[verify-gate:observe] would block commit: ${reason}. ` +
        "Run `node scripts/verify-check.mjs` and `dikw-web-verify` (`VERDICT: PASS`) before committing, " +
        "or stop via `VERDICT: BLOCKED` + `.verify/NEEDS-HUMAN.md`.",
    };
  }

  const sess = loadSession(stateRoot, sessionId, client);
  sess.commit_blocks += 1;
  saveSession(stateRoot, sess);
  appendGateLog(stateRoot, { ...entry, commit_blocks: sess.commit_blocks });
  return {
    allowed: false,
    exitCode: 2,
    message:
      `[verify-gate:enforce] commit blocked: ${reason}. ` +
      "Run `node scripts/verify-check.mjs` and `dikw-web-verify` (`VERDICT: PASS`) first, " +
      "or stop via `VERDICT: BLOCKED` + `.verify/NEEDS-HUMAN.md`.",
  };
}

// ---- PreToolUse attribution tagging & handlers ---------------------------

function ensureSessionBaseline(targetRoot, session, client) {
  if (!session.has_baseline) {
    const { headSha, digests } = computeTreeDigests(targetRoot);
    session.has_baseline = true;
    session.baseline_head_sha = headSha;
    session.baseline_digests = digests;
    session.baseline_created_at = utcNowIso();
  }
  if (session.client === "unknown" && client !== "unknown") {
    session.client = client;
  }
}

function collectCandidateRootsFromSegment(seg, redirTargets, cwd, repoRoot) {
  const roots = new Set();
  const seenDirs = new Set();
  const tryAdd = (rawPath) => {
    if (!rawPath || typeof rawPath !== "string") return;
    const candidate = isAbsolute(rawPath) ? rawPath : join(cwd, rawPath);
    const existing = nearestExistingDir(candidate);
    if (!existing || seenDirs.has(existing)) return;
    seenDirs.add(existing);
    const fam = sameRepoFamily(existing, repoRoot);
    if (fam) roots.add(fam);
  };

  for (const t of redirTargets) tryAdd(t);

  for (let i = 0; i < seg.length; i++) {
    const tok = seg[i];
    if ((tok === "--prefix" || tok === "-C") && i + 1 < seg.length) {
      tryAdd(seg[i + 1]);
      continue;
    }
    if (tok.startsWith("--prefix=")) {
      tryAdd(tok.slice("--prefix=".length));
      continue;
    }
    if (
      (tok.includes("/") || tok.includes("\\")) &&
      !tok.startsWith("http://") &&
      !tok.startsWith("https://") &&
      !tok.startsWith("-")
    ) {
      tryAdd(tok);
    }
  }
  return roots;
}

function tagShellCommandAttribution(
  repoRoot,
  { command, commandCwd, sessionId, client, windowsShell = false, depth = 0 },
) {
  if (depth > MAX_NESTED_SHELL_DEPTH) return;
  const windowsNames = windowsShell || process.platform === "win32";
  const { segments } = splitShellSegmentsWithOpsAndHeredocs(command, { windowsShell });
  if (segments === null) {
    const familyRoot = sameRepoFamily(commandCwd, repoRoot);
    if (familyRoot) {
      const sess = loadSession(familyRoot, sessionId, client);
      ensureSessionBaseline(familyRoot, sess, client);
      sess.ran_shell_mutator = true;
      saveSession(familyRoot, sess);
    }
    return;
  }

  let cwd = commandCwd;
  const cwdStack = [];
  const rootMutator = new Map();

  for (const { tokens: rawSeg } of segments) {
    if (rawSeg.length === 1 && rawSeg[0] === "(") {
      cwdStack.push(cwd);
      continue;
    }
    if (rawSeg.length === 1 && rawSeg[0] === ")") {
      if (cwdStack.length > 0) cwd = cwdStack.pop();
      continue;
    }
    const { cleanTokens: seg, hasOutputRedir, redirTargets } = stripSegmentRedirections(rawSeg);
    if (seg.length === 0) {
      if (hasOutputRedir) {
        const directFam = sameRepoFamily(cwd, repoRoot);
        if (directFam) rootMutator.set(directFam, true);
        for (const r of collectCandidateRootsFromSegment([], redirTargets, cwd, repoRoot)) {
          rootMutator.set(r, true);
        }
      }
      continue;
    }

    const nested = extractNestedShellScript(seg, { windowsNames });
    if (nested) {
      tagShellCommandAttribution(repoRoot, {
        command: nested.script,
        commandCwd: cwd,
        sessionId,
        client,
        windowsShell: nested.windowsShell,
        depth: depth + 1,
      });
      if (hasOutputRedir) {
        for (const r of collectCandidateRootsFromSegment(seg, redirTargets, cwd, repoRoot)) {
          rootMutator.set(r, true);
        }
      }
      continue;
    }

    const cmdName = segmentCommandName(seg, { windowsNames });
    if (cmdName === "cd" && seg.length >= 2) {
      cwd = resolveMaybeRelative(cwd, seg[1]);
      continue;
    }
    const { subcmd, targetDir } = parseGitSegment(seg, cwd, { windowsNames });
    const effDir = subcmd !== null ? targetDir : cwd;
    const isMutator = !isReadonlyShellSegment(seg, { windowsNames, hasOutputRedir });

    const directFamily = sameRepoFamily(effDir, repoRoot);
    if (directFamily) {
      rootMutator.set(directFamily, Boolean(rootMutator.get(directFamily)) || isMutator);
    }
    if (isMutator) {
      for (const extraRoot of collectCandidateRootsFromSegment(seg, redirTargets, cwd, repoRoot)) {
        rootMutator.set(extraRoot, true);
      }
    }
  }

  for (const [familyRoot, isMutator] of rootMutator.entries()) {
    const sess = loadSession(familyRoot, sessionId, client);
    let changed = !sess.has_baseline;
    ensureSessionBaseline(familyRoot, sess, client);
    if (isMutator && !sess.ran_shell_mutator) {
      sess.ran_shell_mutator = true;
      changed = true;
    }
    if (changed) saveSession(familyRoot, sess);
  }
}

function extractEditFilePaths(toolName, toolInput) {
  const paths = [];
  for (const key of ["Path", "TargetFile", "file_path", "notebook_path", "path"]) {
    const val = toolInput[key];
    if (typeof val === "string" && val.trim()) paths.push(val.trim());
  }
  if (Array.isArray(toolInput.edits)) {
    for (const item of toolInput.edits) {
      if (item && typeof item === "object") {
        for (const key of ["file_path", "Path", "TargetFile", "path"]) {
          const val = item[key];
          if (typeof val === "string" && val.trim()) paths.push(val.trim());
        }
      }
    }
  }
  if (toolName === "apply_patch") {
    for (const key of ["patch", "input", "diff", "command", "content"]) {
      const rawPatch = toolInput[key];
      if (typeof rawPatch === "string" && rawPatch) {
        PATCH_FILE_HEADER_RE.lastIndex = 0;
        let m;
        while ((m = PATCH_FILE_HEADER_RE.exec(rawPatch)) !== null) {
          paths.push(m[1].trim());
        }
        UNIFIED_DIFF_HEADER_RE.lastIndex = 0;
        while ((m = UNIFIED_DIFF_HEADER_RE.exec(rawPatch)) !== null) {
          const cand = m[1].trim();
          if (cand !== "/dev/null") paths.push(cand);
        }
      }
    }
  }
  return [...new Set(paths)];
}

function computeSingleFileDigest(familyRoot, rel) {
  const target = join(familyRoot, rel);
  const st = safeLstat(target);
  if (!st) return "DELETED";
  if (st.isSymbolicLink()) return `SYMLINK:${readlinkSync(target)}`;
  if (st.isFile()) {
    const executable = process.platform === "win32" ? false : Boolean(st.mode & 0o111);
    const tag = executable ? "EXEC:" : "FILE:";
    const normalized = normalizeBlobForFingerprint(readFileSync(target), rel);
    const hash = createHash("sha256").update(normalized).digest("hex");
    return tag + hash;
  }
  return "DELETED";
}

function predictEditDigest(familyRoot, rel, toolName, toolInput) {
  if (!toolInput || typeof toolInput !== "object") return null;
  const target = join(familyRoot, rel);
  const st = safeLstat(target);
  if (st && st.isSymbolicLink()) return null;
  const executable =
    st && st.isFile() && process.platform !== "win32" ? Boolean(st.mode & 0o111) : false;
  const tag = executable ? "EXEC:" : "FILE:";
  const digestText = (text) => {
    const normalized = normalizeBlobForFingerprint(Buffer.from(text, "utf8"), rel);
    return tag + createHash("sha256").update(normalized).digest("hex");
  };

  if (toolName === "write_file" || toolName === "Write") {
    const content =
      typeof toolInput.Content === "string"
        ? toolInput.Content
        : typeof toolInput.content === "string"
          ? toolInput.content
          : null;
    if (content === null) return null;
    if (toolInput.Append === true && st && st.isFile()) {
      try {
        return digestText(readFileSync(target, "utf8") + content);
      } catch {
        return null;
      }
    }
    return digestText(content);
  }

  if (toolName === "edit_file" || toolName === "Edit") {
    if (!st || !st.isFile()) return null;
    try {
      const existing = readFileSync(target, "utf8");
      if (typeof toolInput.Target === "string" && typeof toolInput.Replacement === "string") {
        if (!toolInput.Target || !existing.includes(toolInput.Target)) return null;
        return digestText(existing.replaceAll(toolInput.Target, toolInput.Replacement));
      }
      if (typeof toolInput.old_string === "string" && typeof toolInput.new_string === "string") {
        if (!toolInput.old_string || !existing.includes(toolInput.old_string)) return null;
        const next = toolInput.replace_all
          ? existing.replaceAll(toolInput.old_string, toolInput.new_string)
          : existing.replace(toolInput.old_string, toolInput.new_string);
        return digestText(next);
      }
    } catch {
      return null;
    }
    return null;
  }

  if (toolName === "MultiEdit" && Array.isArray(toolInput.edits)) {
    if (!st || !st.isFile()) return null;
    try {
      let current = readFileSync(target, "utf8");
      for (const edit of toolInput.edits) {
        if (!edit || typeof edit !== "object") return null;
        if (typeof edit.old_string !== "string" || typeof edit.new_string !== "string") return null;
        if (!edit.old_string || !current.includes(edit.old_string)) return null;
        current = edit.replace_all
          ? current.replaceAll(edit.old_string, edit.new_string)
          : current.replace(edit.old_string, edit.new_string);
      }
      return digestText(current);
    } catch {
      return null;
    }
  }
  return null;
}

function tagEditToolAttribution(repoRoot, { toolName, toolInput, baseCwd, sessionId, client }) {
  const rawPaths = extractEditFilePaths(toolName, toolInput);
  if (rawPaths.length === 0) return;

  const byRoot = new Map();
  const parentFamilyCache = new Map();
  for (const raw of rawPaths) {
    const full = isAbsolute(raw) ? resolve(raw) : resolve(baseCwd, raw);
    const existingParent = nearestExistingDir(dirname(full));
    if (!existingParent) continue;
    let familyRoot;
    if (parentFamilyCache.has(existingParent)) {
      familyRoot = parentFamilyCache.get(existingParent);
    } else {
      familyRoot = sameRepoFamily(existingParent, repoRoot);
      parentFamilyCache.set(existingParent, familyRoot);
    }
    if (!familyRoot) continue;
    const realParent = safeRealpath(existingParent);
    const relFromParent = relative(existingParent, full);
    const resolvedFull = join(realParent, relFromParent);
    const rel = relative(familyRoot, resolvedFull).replaceAll("\\", "/");
    if (!rel || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) continue;
    if (isInternalPath(rel)) continue;
    if (!byRoot.has(familyRoot)) byRoot.set(familyRoot, []);
    byRoot.get(familyRoot).push(rel);
  }

  for (const [familyRoot, rels] of byRoot.entries()) {
    const sess = loadSession(familyRoot, sessionId, client);
    ensureSessionBaseline(familyRoot, sess, client);
    if (!sess.touched_digests || typeof sess.touched_digests !== "object") {
      sess.touched_digests = {};
    }
    // Capture digests of any previously touched paths that were still pending on disk.
    for (const prev of sess.touched_paths) {
      if (!Object.hasOwn(sess.touched_digests, prev)) {
        try {
          const diskDigest = computeSingleFileDigest(familyRoot, prev);
          if (diskDigest !== sess.baseline_digests[prev]) {
            sess.touched_digests[prev] = diskDigest;
          }
        } catch {
          // ignore unreadable path
        }
      }
    }
    sess.touched_paths = [...new Set([...sess.touched_paths, ...rels])].sort();
    for (const rel of rels) {
      const predicted = predictEditDigest(familyRoot, rel, toolName, toolInput);
      if (predicted) {
        sess.touched_digests[rel] = predicted;
      } else {
        delete sess.touched_digests[rel];
      }
    }
    saveSession(familyRoot, sess);
  }
}

function readStdinSafe() {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function handleSessionStart(repoRoot, client) {
  try {
    const raw = readStdinSafe();
    let payload = {};
    if (raw.trim()) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) payload = parsed;
      } catch {
        // ignore invalid stdin JSON
      }
    }
    const selfRoot = tryResolveRepoRoot(repoRoot);
    const cwdRoot = resolveHookTargetRoot(repoRoot, payload);
    const rootsToInit = [...new Set([cwdRoot, selfRoot].filter(Boolean))];
    if (rootsToInit.length === 0) return 0;

    const rawSid =
      client === "antigravity" ? payload.conversationId || payload.session_id : payload.session_id;
    const sessionId = String(rawSid || "default");

    for (const targetRoot of rootsToInit) {
      const { headSha, digests } = computeTreeDigests(targetRoot);
      const sess = loadSession(targetRoot, sessionId, client);
      sess.client = client;
      sess.has_baseline = true;
      sess.baseline_head_sha = headSha;
      sess.baseline_digests = digests;
      sess.baseline_created_at = utcNowIso();
      sess.touched_paths = [];
      sess.touched_digests = {};
      sess.ran_shell_mutator = false;
      sess.last_approved_precommit_head = "";
      sess.stop_blocks = 0;
      saveSession(targetRoot, sess);
    }
    return 0;
  } catch (err) {
    process.stderr.write(`verify-hook: ${client}-session-start failed: ${err.message}\n`);
    return 1;
  }
}

function handlePretool(repoRoot, mode, client) {
  const raw = readStdinSafe();
  if (!raw.trim()) return 0;
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return 0;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return 0;

  let toolName;
  let toolInput;
  let sessionId;
  let shellTools;
  let editTools;

  if (client === "antigravity") {
    const call = payload.toolCall;
    if (!call || typeof call !== "object") return 0;
    toolName = String(call.name || "");
    toolInput = call.args;
    sessionId = String(payload.conversationId || payload.session_id || "default");
    shellTools = new Set(["run_command"]);
    editTools = new Set(["write_file", "edit_file"]);
  } else if (client === "codex") {
    toolName = String(payload.tool_name || "");
    toolInput = payload.tool_input;
    sessionId = String(payload.session_id || "default");
    shellTools = new Set(["Bash", "PowerShell", "powershell", "exec_command", "shell_command"]);
    editTools = new Set(["apply_patch", "Edit", "Write"]);
  } else {
    toolName = String(payload.tool_name || "");
    toolInput = payload.tool_input;
    sessionId = String(payload.session_id || "default");
    shellTools = new Set(["Bash", "PowerShell", "powershell", "exec_command", "shell_command"]);
    editTools = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
  }

  if (!toolInput || typeof toolInput !== "object" || Array.isArray(toolInput)) return 0;

  const hasPayloadCwd = typeof payload.cwd === "string" && Boolean(payload.cwd.trim());
  const baseCwd = hasPayloadCwd ? payload.cwd.trim() : repoRoot;

  // Edit tools: tag attribution only, always allow (Antigravity MUST emit 0 bytes stdout!).
  if (editTools.has(toolName)) {
    tagEditToolAttribution(repoRoot, {
      toolName,
      toolInput,
      baseCwd,
      sessionId,
      client,
    });
    return 0;
  }

  if (!shellTools.has(toolName)) return 0;

  const command =
    client === "antigravity" ? toolInput.CommandLine : (toolInput.command ?? toolInput.cmd);
  if (typeof command !== "string" || !command.trim()) return 0;

  const rawCwd = client === "antigravity" ? toolInput.Cwd : toolInput.workdir;
  const hasRawCwd = typeof rawCwd === "string" && Boolean(rawCwd.trim());
  const commandCwd = hasRawCwd
    ? isAbsolute(rawCwd.trim())
      ? rawCwd.trim()
      : join(baseCwd, rawCwd.trim())
    : baseCwd;

  let windowsShell = false;
  if (toolName.toLowerCase() === "powershell") {
    windowsShell = true;
  } else if (client !== "claude" && process.platform === "win32") {
    const shell = toolInput.shell;
    if (typeof shell === "string" && shell.trim()) {
      const stem = basename(shell.trim())
        .replace(/\.[^.]+$/, "")
        .toLowerCase();
      windowsShell = !["bash", "sh", "zsh"].includes(stem);
    } else {
      windowsShell = true;
    }
  }

  const decision = evaluateCommitGate(repoRoot, {
    command,
    mode,
    sessionId,
    commandCwd,
    windowsShell,
    cwdKnown: client !== "codex" || hasRawCwd,
    client,
  });

  if (decision.allowed) {
    tagShellCommandAttribution(repoRoot, {
      command,
      commandCwd,
      sessionId,
      client,
      windowsShell: Boolean(windowsShell),
    });
  }

  if (client === "antigravity") {
    // Antigravity iron rule: empty stdout (0 bytes) allows; `{}` denies!
    if (!decision.allowed) {
      process.stdout.write(JSON.stringify({ decision: "deny", reason: decision.message }) + "\n");
    } else if (decision.message) {
      process.stderr.write(decision.message + "\n");
    }
    return 0;
  }
  if (client === "codex" && !decision.allowed) {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: decision.message,
        },
      }) + "\n",
    );
    return 0;
  }
  if (decision.message) {
    process.stderr.write(decision.message + "\n");
  }
  return decision.exitCode;
}

// ---- Stop gate -----------------------------------------------------------

function stopAllow(client) {
  if (client === "antigravity") {
    process.stdout.write(JSON.stringify({ decision: "allow" }) + "\n");
  }
  return 0;
}

function stopBlock(client, reason) {
  if (client === "antigravity") {
    process.stdout.write(JSON.stringify({ decision: "continue", reason }) + "\n");
  } else {
    // Claude Code & Codex Stop hooks require flat {"decision":"block","reason":"..."}
    process.stdout.write(JSON.stringify({ decision: "block", reason }) + "\n");
  }
  return 0;
}

function otherCanAccountForDelta(sess, other) {
  const otherMs = parseIsoMs(other.updated_at);
  if (sess.has_baseline) {
    const baseMs = parseIsoMs(sess.baseline_created_at);
    if (baseMs !== null && otherMs !== null && otherMs <= baseMs) return false;
  }
  if (sess.ran_shell_mutator) {
    const selfMs = parseIsoMs(sess.updated_at);
    if (selfMs !== null && otherMs !== null && otherMs < selfMs) return false;
  }
  return true;
}

function refreshSessionBaseline(targetRoot, sess, client, headSha, currentDigests) {
  sess.client = client;
  sess.has_baseline = true;
  sess.baseline_head_sha = headSha;
  sess.baseline_digests = currentDigests;
  sess.baseline_created_at = utcNowIso();
  sess.touched_paths = [];
  sess.touched_digests = {};
  sess.ran_shell_mutator = false;
  sess.last_approved_precommit_head = "";
  sess.stop_blocks = 0;
  sess.total_stop_blocks = 0;
  sess.last_stop_signature = "";
  return saveSession(targetRoot, sess);
}

function classifyStopFailureSignature(reasons) {
  const first = (reasons[0] || "unknown").toLowerCase();
  if (first.includes("head advanced")) return "unverified-head-advance";
  if (first.includes("no verification stamp")) return "missing-stamp";
  if (first.includes("stamp is stale")) return "stale-stamp";
  if (first.includes("missing required")) return "invalid-stamp-stages";
  if (first.includes("missing .verify/evidence.md")) return "missing-evidence";
  if (first.includes("tree-fingerprint is stale")) return "stale-evidence";
  if (first.includes("head-sha mismatch")) return "evidence-head-mismatch";
  if (first.includes("verdict must be pass")) return "evidence-verdict";
  if (first.includes("triggered missing pass")) return "evidence-triggered";
  if (first.includes("gate-change")) return "evidence-gate-change";
  if (first.includes("screenshot") || first.includes("proof") || first.includes("runtime layers")) {
    return "evidence-proof";
  }
  if (first.includes("skipped") || first.includes("not-checked")) return "evidence-skips";
  if (first.includes("test integrity")) return "test-integrity";
  return first.slice(0, 64);
}

function isVerifiedOrApprovedHeadCommit(targetRoot, headSha, sess) {
  if (!sess.has_baseline) return true;
  if (headSha === sess.baseline_head_sha) return true;
  if (
    !sess.ran_shell_mutator &&
    sess.touched_paths.length === 0 &&
    !sess.last_approved_precommit_head
  ) {
    return true;
  }
  if (headSha === "UNBORN") return true;

  // Always verify the resulting HEAD commit directly (never trust parent-SHA-only
  // approval if an earlier approved commit aborted and an unverified commit landed).
  try {
    const msg = gitText(targetRoot, ["log", "-1", "--format=%B", headSha]);
    const trailers = parseTrailersViaGit(targetRoot, msg, []);
    if (trailers) {
      const vbVals = verifiedByValues(trailers);
      if (vbVals.some((v) => VERIFIED_BY_NONE_RE.test(v))) return true;
      const expectedFp12 = computeCommitFp12(targetRoot, headSha);
      if (expectedFp12 && /^[0-9a-f]{12}$/i.test(expectedFp12)) {
        const suffix = `,fp:${expectedFp12.toLowerCase()}`;
        if (vbVals.some((v) => v.toLowerCase().endsWith(suffix) && v.length > suffix.length)) {
          return true;
        }
      }
    }
  } catch {
    // fail closed below
  }
  return false;
}

function evaluateStopForWorktree(targetRoot, { effectiveMode, client, sessionId, payload }) {
  const { headSha, digests: currentDigests } = computeTreeDigests(targetRoot);
  const currentFp = fingerprintFromDigests(headSha, currentDigests);
  const snapshot = { headSha, treeFingerprint: currentFp, fp12: currentFp.slice(0, 12) };
  const sess = loadSession(targetRoot, sessionId, client);

  const contKey = client === "antigravity" ? "continuationActive" : "stop_hook_active";
  let effectiveDelta;
  let reasons = [];

  if (Object.keys(currentDigests).length === 0) {
    // Clean working tree: allow immediately ONLY when HEAD did not advance unexpectedly,
    // session made no mutations, or HEAD is an approved / Verified-by-bound commit.
    if (isVerifiedOrApprovedHeadCommit(targetRoot, headSha, sess)) {
      refreshSessionBaseline(targetRoot, sess, client, headSha, currentDigests);
      return { blocked: false, reason: "" };
    }
    if (payload[contKey] === false) {
      sess.stop_blocks = 0;
      sess.total_stop_blocks = 0;
      sess.last_stop_signature = "";
    }
    const blockedRes = verifyStopBlocked(targetRoot, { snapshot });
    if (blockedRes.ok) {
      const post = computeTreeDigests(targetRoot);
      const postFp = fingerprintFromDigests(post.headSha, post.digests);
      if (post.headSha === headSha && postFp === currentFp) {
        sess.stop_blocks = 0;
        saveSession(targetRoot, sess);
        appendGateLog(targetRoot, {
          timestamp: utcNowIso(),
          event: "stop-blocked-escalation",
          mode: effectiveMode,
          session_id: sessionId,
          client,
        });
        return { blocked: false, reason: "" };
      }
    }
    const baseShort = sess.baseline_head_sha ? sess.baseline_head_sha.slice(0, 12) : "UNBORN";
    const headShort = headSha.slice(0, 12);
    effectiveDelta = new Set([`HEAD:${headShort}`]);
    reasons = [
      `HEAD advanced from ${baseShort} to ${headShort} with an unverified commit ` +
        "(missing approved pre-commit verification or matching Verified-by fp trailer)",
    ];
  } else {
    const others = loadActiveOtherSessions(targetRoot, sessionId);
    const accountableOthers = others.filter((o) => otherCanAccountForDelta(sess, o));
    const selfTouchedSet = new Set(sess.touched_paths);

    // Record exact digests for any paths this session touched so peer sessions can distinguish
    // this session's written version from later edits to the same path.
    if (!sess.touched_digests || typeof sess.touched_digests !== "object") {
      sess.touched_digests = {};
    }
    for (const p of sess.touched_paths) {
      if (Object.hasOwn(currentDigests, p)) {
        sess.touched_digests[p] = currentDigests[p];
      }
    }

    // Peer exclusion is content-bound:
    // - `peerMatchedPaths`: an accountable peer recorded `touched_digests[p] === currentDigests[p]`
    //   (safe to exclude AND safe to absorb into baseline).
    // - `peerPendingPaths`: an accountable peer tagged `p` in `PreToolUse` without full content
    //   (e.g., `apply_patch` or a test stub before its own next hook), allowed ONLY when this
    //   session did not touch `p` or run a shell mutator, and NEVER absorbed into `baseline_digests`!
    // - If a peer recorded `touched_digests[p]` and `currentDigests[p]` DIFFERS, `p` is NOT excluded.
    const peerMatchedPaths = new Set();
    const peerPendingPaths = new Set();
    for (const other of accountableOthers) {
      const otherDigests =
        other.touched_digests && typeof other.touched_digests === "object"
          ? other.touched_digests
          : {};
      for (const p of other.touched_paths) {
        if (selfTouchedSet.has(p)) continue;
        if (Object.hasOwn(otherDigests, p)) {
          if (otherDigests[p] === currentDigests[p]) {
            peerMatchedPaths.add(p);
          }
        } else if (!sess.ran_shell_mutator) {
          peerPendingPaths.add(p);
        }
      }
    }
    const isPeerExcluded = (p) => peerMatchedPaths.has(p) || peerPendingPaths.has(p);

    const isReadonlyVerifiedClient =
      sess.touched_paths.length === 0 &&
      !sess.ran_shell_mutator &&
      VERIFIED_EDIT_HOOK_CLIENTS.has(client);

    let rawDelta = null;
    if (sess.has_baseline) {
      // Compare only currently dirty/deleted files against baseline_digests so
      // reverting a pre-existing dirty file back to HEAD is NOT treated as an unverified edit.
      // Exclude only changes whose current digest matches an accountable peer's recorded version
      // (or a pending peer write when this session is read-only).
      rawDelta = new Set();
      for (const p of Object.keys(currentDigests)) {
        if (currentDigests[p] !== sess.baseline_digests[p]) rawDelta.add(p);
      }
      effectiveDelta = new Set([...rawDelta].filter((p) => !isPeerExcluded(p)));
    } else if (isReadonlyVerifiedClient) {
      effectiveDelta = new Set();
    } else if (sess.ran_shell_mutator || !VERIFIED_EDIT_HOOK_CLIENTS.has(client)) {
      effectiveDelta = new Set(Object.keys(currentDigests).filter((p) => !isPeerExcluded(p)));
    } else {
      effectiveDelta = new Set(sess.touched_paths.filter((p) => Object.hasOwn(currentDigests, p)));
    }

    if (effectiveDelta.size === 0) {
      if (isVerifiedOrApprovedHeadCommit(targetRoot, headSha, sess)) {
        // Never advance `baseline_digests[p]` over an unattested pending peer edit whose digest
        // has not been recorded by the peer.
        const nextBaselineDigests = { ...currentDigests };
        for (const p of peerPendingPaths) {
          if (peerMatchedPaths.has(p)) continue;
          if (rawDelta && !rawDelta.has(p)) continue;
          if (Object.hasOwn(sess.baseline_digests, p)) {
            nextBaselineDigests[p] = sess.baseline_digests[p];
          } else {
            delete nextBaselineDigests[p];
          }
        }
        refreshSessionBaseline(targetRoot, sess, client, headSha, nextBaselineDigests);
        return { blocked: false, reason: "" };
      }
      if (payload[contKey] === false) {
        sess.stop_blocks = 0;
        sess.total_stop_blocks = 0;
        sess.last_stop_signature = "";
      }
      const blockedRes = verifyStopBlocked(targetRoot, { snapshot });
      if (blockedRes.ok) {
        const post = computeTreeDigests(targetRoot);
        const postFp = fingerprintFromDigests(post.headSha, post.digests);
        if (post.headSha === headSha && postFp === currentFp) {
          sess.stop_blocks = 0;
          saveSession(targetRoot, sess);
          appendGateLog(targetRoot, {
            timestamp: utcNowIso(),
            event: "stop-blocked-escalation",
            mode: effectiveMode,
            session_id: sessionId,
            client,
          });
          return { blocked: false, reason: "" };
        }
      }
      const baseShort = sess.baseline_head_sha ? sess.baseline_head_sha.slice(0, 12) : "UNBORN";
      const headShort = headSha.slice(0, 12);
      effectiveDelta = new Set([`HEAD:${headShort}`]);
      reasons = [
        `HEAD advanced from ${baseShort} to ${headShort} with an unverified commit ` +
          "(missing approved pre-commit verification or matching Verified-by fp trailer)",
      ];
    } else {
      // New user turn resets stop_blocks counters.
      if (payload[contKey] === false) {
        sess.stop_blocks = 0;
        sess.total_stop_blocks = 0;
        sess.last_stop_signature = "";
      }

      const headOk = isVerifiedOrApprovedHeadCommit(targetRoot, headSha, sess);
      let stampRes = verifyStamp(targetRoot, { snapshot });
      const evRes = verifyEvidenceDetailed(targetRoot, { snapshot });
      if (headOk && stampRes.ok && evRes.ok) {
        const post = computeTreeDigests(targetRoot);
        const postFp = fingerprintFromDigests(post.headSha, post.digests);
        if (post.headSha === headSha && postFp === currentFp) {
          refreshSessionBaseline(targetRoot, sess, client, headSha, currentDigests);
          appendGateLog(targetRoot, {
            timestamp: utcNowIso(),
            event: "stop-pass",
            mode: effectiveMode,
            session_id: sessionId,
            client,
          });
          return { blocked: false, reason: "" };
        }
        stampRes = {
          ok: false,
          reason: "working tree changed during Stop verification; re-run dikw-web-verify",
          stamp: null,
        };
      }

      const blockedRes = verifyStopBlocked(targetRoot, { snapshot });
      if (blockedRes.ok) {
        const post = computeTreeDigests(targetRoot);
        const postFp = fingerprintFromDigests(post.headSha, post.digests);
        if (post.headSha === headSha && postFp === currentFp) {
          sess.stop_blocks = 0;
          saveSession(targetRoot, sess);
          appendGateLog(targetRoot, {
            timestamp: utcNowIso(),
            event: "stop-blocked-escalation",
            mode: effectiveMode,
            session_id: sessionId,
            client,
          });
          return { blocked: false, reason: "" };
        }
        stampRes = {
          ok: false,
          reason: "working tree changed during Stop escalation check",
          stamp: null,
        };
      }

      if (!headOk) {
        const baseShort = sess.baseline_head_sha ? sess.baseline_head_sha.slice(0, 12) : "UNBORN";
        const headShort = headSha.slice(0, 12);
        reasons.push(
          `HEAD advanced from ${baseShort} to ${headShort} with an unverified commit ` +
            "(missing approved pre-commit verification or matching Verified-by fp trailer)",
        );
      }
      if (!stampRes.ok) reasons.push(stampRes.reason);
      if (!evRes.ok && evRes.reason !== stampRes.reason) reasons.push(evRes.reason);
    }
  }

  const deltaSorted = [...effectiveDelta].sort();
  let deltaPreview = deltaSorted.slice(0, 5).join(", ");
  if (deltaSorted.length > 5) deltaPreview += ` (+${deltaSorted.length - 5} more)`;
  const summary = reasons.join("; ");

  appendGateLog(targetRoot, {
    timestamp: utcNowIso(),
    event: "stop-gate",
    mode: effectiveMode,
    session_id: sessionId,
    client,
    would_block: true,
    reasons,
    delta_preview: deltaPreview,
  });

  if (effectiveMode === "observe") {
    process.stderr.write(`[verify-stop:observe] would block stop (${deltaPreview}): ${summary}\n`);
    return { blocked: false, reason: "" };
  }

  const failureSignature = classifyStopFailureSignature(reasons);
  const repeatedSame = sess.last_stop_signature === failureSignature;
  const sameCount = repeatedSame ? sess.stop_blocks : 0;
  const shouldTripBreaker =
    sameCount >= MAX_STOP_BLOCKS || sess.total_stop_blocks >= MAX_TOTAL_STOP_BLOCKS;

  if (shouldTripBreaker) {
    const savedNh = writeNeedsHuman(targetRoot, {
      headSha,
      fingerprint: currentFp,
      reasons,
      effectiveDelta,
      failureSignature,
    });
    const savedEv = writeBlockedEvidence(targetRoot, {
      headSha,
      fingerprint: currentFp,
      reasons,
    });
    const allSaved = savedNh && savedEv;
    const failedArtifacts = [];
    if (!savedNh) failedArtifacts.push(".verify/NEEDS-HUMAN.md");
    if (!savedEv) failedArtifacts.push(".verify/evidence.md (VERDICT: BLOCKED)");
    sess.stop_blocks = 0;
    sess.total_stop_blocks = 0;
    sess.last_stop_signature = "";
    saveSession(targetRoot, sess);
    appendGateLog(targetRoot, {
      timestamp: utcNowIso(),
      event: allSaved ? "stop-circuit-breaker" : "stop-circuit-breaker-write-failed",
      mode: effectiveMode,
      session_id: sessionId,
      client,
      failure_signature: failureSignature,
      needs_human_saved: savedNh,
      blocked_evidence_saved: savedEv,
    });
    process.stderr.write(
      allSaved
        ? `[verify-stop:enforce] circuit breaker tripped (${failureSignature}); wrote .verify/NEEDS-HUMAN.md and VERDICT: BLOCKED in .verify/evidence.md and allowing stop.\n`
        : `[verify-stop:enforce] circuit breaker tripped (${failureSignature}); FAILED to save ${failedArtifacts.join(" and ")} (allowing stop fail-open).\n`,
    );
    return { blocked: false, reason: "" };
  }

  sess.stop_blocks = sameCount + 1;
  sess.total_stop_blocks += 1;
  sess.last_stop_signature = failureSignature;
  if (!saveSession(targetRoot, sess)) {
    process.stderr.write(
      `[verify-stop:enforce] unable to persist session state under ${SESSIONS_DIR_REL} (read-only sandbox?); failing open to prevent infinite Stop loop.\n`,
    );
    return { blocked: false, reason: "" };
  }
  const msg =
    `[verify-stop:enforce] stop blocked (${sess.stop_blocks}/${MAX_STOP_BLOCKS}) for unverified ` +
    `changes (${deltaPreview}): ${summary}. Complete \`dikw-web-verify\` (\`node scripts/verify-check.mjs\`, ` +
    "`triggers`, `.verify/evidence.md` with `VERDICT: PASS`) or escalate via " +
    "`VERDICT: BLOCKED` + `.verify/NEEDS-HUMAN.md`.";
  return { blocked: true, reason: msg };
}

function handleStopInner(repoRoot, mode, client) {
  const effectiveMode = resolveMode(mode);
  if (effectiveMode === "off") return stopAllow(client);

  const raw = readStdinSafe();
  let payload = {};
  if (raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) payload = parsed;
    } catch {
      return stopAllow(client);
    }
  }

  if (client === "antigravity") {
    const term = payload.terminationReason;
    if (term !== undefined && term !== null && term !== "NO_TOOL_CALL") {
      return stopAllow(client);
    }
    if (payload.fullyIdle === false) return stopAllow(client);
  } else if (client === "claude" && payload.agent_type === "reviewer") {
    return stopAllow(client);
  }

  const selfRoot = tryResolveRepoRoot(repoRoot);
  if (!selfRoot) return stopAllow(client);

  const rawSid =
    client === "antigravity" ? payload.conversationId || payload.session_id : payload.session_id;
  const sessionId = String(rawSid || "default");

  const rawCwd = typeof payload.cwd === "string" ? payload.cwd.trim() : "";
  const cwdRoot = rawCwd ? sameRepoFamily(rawCwd, selfRoot) : null;
  const familyWorktrees = listFamilyWorktrees(selfRoot);

  const targets = [];
  const seen = new Set();
  const addTarget = (wt) => {
    if (wt && !seen.has(wt)) {
      seen.add(wt);
      targets.push(wt);
    }
  };

  if (!rawCwd || cwdRoot !== null) {
    addTarget(cwdRoot || selfRoot);
    for (const wt of familyWorktrees) {
      const existing = loadSessionFile(sessionFilePath(wt, sessionId), wt);
      if (existing && (existing.touched_paths.length > 0 || existing.ran_shell_mutator)) {
        addTarget(wt);
      }
    }
  } else {
    // Foreign cwd (e.g., dual-workspace `dikw-core`): inspect any family worktree
    // that recorded a session for `sessionId` (baseline or touched/mutated files).
    for (const wt of familyWorktrees) {
      const existing = loadSessionFile(sessionFilePath(wt, sessionId), wt);
      if (
        existing &&
        (existing.has_baseline || existing.touched_paths.length > 0 || existing.ran_shell_mutator)
      ) {
        addTarget(wt);
      }
    }
    if (targets.length === 0) return stopAllow(client);
  }

  for (const wt of targets) {
    const res = evaluateStopForWorktree(wt, { effectiveMode, client, sessionId, payload });
    if (res.blocked) return stopBlock(client, res.reason);
  }
  return stopAllow(client);
}

function handleStop(repoRoot, mode, client) {
  try {
    return handleStopInner(repoRoot, mode, client);
  } catch (err) {
    appendGateLog(repoRoot, {
      timestamp: utcNowIso(),
      event: "stop-error-failopen",
      client,
      error: `${err?.name || "Error"}: ${err?.message || String(err)}`,
    });
    return stopAllow(client);
  }
}

// ---- CLI printing & argument parsing -------------------------------------

function printTriggerReport(report, { asJson, blocked }) {
  if (asJson) {
    const payload = {
      head_sha: report.headSha,
      tree_fingerprint: report.treeFingerprint,
      fp12: report.fp12,
      proof_dir: report.proofDir,
      base_sha: report.baseSha,
      docs_only: report.docsOnly,
      changed_paths: report.changedPaths,
      triggered_checks: report.triggeredChecks.map((c) => ({
        id: c.id,
        check: c.check,
        why: c.why,
        matched_paths: c.matchedPaths,
      })),
      gate_touched: report.gateTouchedPaths.length > 0,
      gate_touched_paths: report.gateTouchedPaths,
      test_violations: report.testViolations.map((v) => ({
        path: v.path,
        line: v.line,
        kind: v.kind,
      })),
      new_allow_skips: report.newAllowSkips.map((s) => ({
        path: s.path,
        line: s.line,
        kind: s.kind,
        reason: s.allowReason,
      })),
      bootstrap_fallback: report.bootstrapFallback,
      warnings: report.warnings,
      blocked,
    };
    process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
    return;
  }

  for (const warn of report.warnings) {
    process.stderr.write(`[WARN] ${warn}\n`);
  }
  process.stdout.write(`HEAD-SHA: ${report.headSha}\n`);
  process.stdout.write(`TREE-FINGERPRINT: ${report.treeFingerprint}\n`);
  process.stdout.write(`PROOF-DIR: ${report.proofDir}\n`);
  process.stdout.write(`BASE-SHA: ${report.baseSha}\n`);
  process.stdout.write(`DOCS-ONLY: ${report.docsOnly}\n`);
  process.stdout.write(`CHANGED-FILES: ${report.changedPaths.length}\n`);
  process.stdout.write("TRIGGERED-CHECKS:\n");
  if (report.triggeredChecks.length === 0 && report.gateTouchedPaths.length === 0) {
    process.stdout.write("  (none)\n");
  }
  for (const chk of report.triggeredChecks) {
    process.stdout.write(`  - ${chk.id} (${chk.matchedPaths.length} file(s)): ${chk.check}\n`);
  }
  if (report.gateTouchedPaths.length > 0) {
    process.stdout.write(
      "  - gate-machinery: locked verification-gate paths modified -> " +
        report.gateTouchedPaths.join(", ") +
        "\n",
    );
  }
  if (report.newAllowSkips.length > 0) {
    process.stdout.write("NEW-ALLOW-SKIPS (must disclose in NOT-CHECKED):\n");
    for (const skip of report.newAllowSkips) {
      process.stdout.write(`  - ${skip.path}:${skip.line} (${skip.kind}) - ${skip.allowReason}\n`);
    }
  }
  if (report.testViolations.length > 0) {
    process.stderr.write("TEST-INTEGRITY-VIOLATIONS:\n");
    for (const v of report.testViolations) {
      process.stderr.write(`  - ${v.path}:${v.line}: ${v.kind}\n`);
    }
  }
}

function defaultRepoRoot() {
  return resolve(dirname(realpathSync.native(fileURLToPath(import.meta.url))), "..");
}

function parseCliArgs(argv) {
  const opts = {
    repoRoot: defaultRepoRoot(),
    mode: null,
    cmd: null,
    allowGateChange: false,
    base: null,
    asJson: false,
  };

  let i = 0;
  while (i < argv.length) {
    const arg = argv[i];
    if (arg === "--repo-root") {
      if (i + 1 >= argv.length) throw new Error("missing value for --repo-root");
      opts.repoRoot = safeRealpath(argv[++i]);
    } else if (arg.startsWith("--repo-root=")) {
      opts.repoRoot = safeRealpath(arg.slice("--repo-root=".length));
    } else if (arg === "--mode") {
      if (i + 1 >= argv.length) throw new Error("missing value for --mode");
      const m = argv[++i];
      if (!["off", "observe", "enforce"].includes(m)) throw new Error(`invalid --mode: ${m}`);
      opts.mode = m;
    } else if (arg.startsWith("--mode=")) {
      const m = arg.slice("--mode=".length);
      if (!["off", "observe", "enforce"].includes(m)) throw new Error(`invalid --mode: ${m}`);
      opts.mode = m;
    } else if (arg === "--allow-gate-change") {
      opts.allowGateChange = true;
    } else if (arg === "--base") {
      if (i + 1 >= argv.length) throw new Error("missing value for --base");
      opts.base = argv[++i];
    } else if (arg.startsWith("--base=")) {
      opts.base = arg.slice("--base=".length);
    } else if (arg === "--json") {
      opts.asJson = true;
    } else if (!arg.startsWith("-") && opts.cmd === null) {
      opts.cmd = arg;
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
    process.stderr.write(`verify-hook: ${err.message}\n`);
    return 2;
  }

  const { repoRoot, mode, cmd } = opts;
  if (!cmd) {
    process.stderr.write("verify-hook: missing subcommand\n");
    return 2;
  }

  if (
    cmd === "claude-session-start" ||
    cmd === "codex-session-start" ||
    cmd === "antigravity-session-start"
  ) {
    return handleSessionStart(repoRoot, cmd.replace(/-session-start$/, ""));
  }
  if (cmd === "claude-pretool" || cmd === "codex-pretool" || cmd === "antigravity-pretool") {
    return handlePretool(repoRoot, mode, cmd.replace(/-pretool$/, ""));
  }
  if (cmd === "claude-stop" || cmd === "codex-stop" || cmd === "antigravity-stop") {
    return handleStop(repoRoot, mode, cmd.replace(/-stop$/, ""));
  }
  if (cmd === "fingerprint") {
    const { headSha, treeFingerprint, fp12 } = computeTreeFingerprint(repoRoot);
    process.stdout.write(
      JSON.stringify({ head_sha: headSha, tree_fingerprint: treeFingerprint, fp12 }) + "\n",
    );
    return 0;
  }
  if (cmd === "check") {
    const res = verifyStamp(repoRoot);
    if (res.ok) {
      process.stdout.write("verify-hook: stamp is valid.\n");
      return 0;
    }
    process.stderr.write(`verify-hook: ${res.reason}\n`);
    return 1;
  }
  if (cmd === "triggers") {
    let report;
    try {
      report = evaluateTriggers(repoRoot, { explicitBase: opts.base });
    } catch (err) {
      process.stderr.write(`verify-hook: ${err.message}\n`);
      return 1;
    }
    const gateBlocked = report.gateTouchedPaths.length > 0 && !opts.allowGateChange;
    const blockingTestViolations = report.testViolations.filter(
      (v) => !(opts.allowGateChange && isGateOverridableTestViolation(v)),
    );
    const blocked = gateBlocked || blockingTestViolations.length > 0;
    printTriggerReport(report, { asJson: opts.asJson, blocked });
    if (gateBlocked) {
      process.stderr.write(
        "verify-hook: locked gate paths modified without `--allow-gate-change`: " +
          report.gateTouchedPaths.join(", ") +
          "\n",
      );
    }
    return blocked ? 1 : 0;
  }
  if (cmd === "evidence-check") {
    const res = verifyEvidenceDetailed(repoRoot, { explicitBase: opts.base });
    if (res.ok) {
      process.stdout.write("verify-hook: evidence is valid.\n");
      return 0;
    }
    process.stderr.write(`verify-hook: ${res.reason}\n`);
    return 1;
  }

  process.stderr.write(`verify-hook: unknown subcommand ${JSON.stringify(cmd)}\n`);
  return 2;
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
