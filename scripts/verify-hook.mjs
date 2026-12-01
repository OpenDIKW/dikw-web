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
//   stamp [--tier <full|docs>] [--allow-gate-change] [--stage <name>]...
//         [--expect-head <sha>] [--expect-fingerprint <fp>]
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
import { countAssertions } from "./check-gate-integrity.mjs";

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
const SKIP_REASON_RE = /\[skip-verify:\s*([^\]\r\n]+?)\s*\]/i;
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

export function isInternalPath(rel) {
  const norm = normalizeRel(rel);
  if (norm === ".verify" || norm.startsWith(".verify/")) return true;
  if (norm === ".loop-log.jsonl") return true;
  if (norm === ".claude/delivery" || norm.startsWith(".claude/delivery/")) return true;
  if (norm.startsWith(".claude/.verify-")) return true;
  return norm === ".claude/verify-gate-observe.jsonl";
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

export function extractSkipReason(command) {
  const match = String(command || "").match(SKIP_REASON_RE);
  if (!match) return null;
  const reason = match[1].trim();
  return reason || null;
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
  "AGENTS.md",
  "README.md",
  "CHANGELOG.md",
  "CONTEXT.md",
  "DESIGN.md",
  "docs/**",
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
      if (ch === "#" && (i === 0 || " \t\r\n;&|".includes(line[i - 1]))) {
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
    if (ch === "#" && (i === 0 || " \t\r\n;&|".includes(command[i - 1]))) {
      while (i < n && command[i] !== "\n") i += 1;
      continue;
    }
    out += ch;
    atWordStart = " \t\r\n;&|<>".includes(ch);
    i += 1;
  }
  return out;
}

/**
 * POSIX/PowerShell-compatible shell tokenizer returning null on unclosed quotes.
 * Punctuation chars (`;`, `&`, `|`, `<`, `>`, `\n`) emit separate operator tokens.
 */
function tokenizeShell(input, escape = "\\") {
  const tokens = [];
  let current = "";
  let hasToken = false;
  let inSingle = false;
  let inDouble = false;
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
          // POSIX double-quote escape rules: \, ", $, `, newline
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
    if (punct.has(ch)) {
      flush();
      if (ch === "\n") {
        tokens.push("\n");
        i += 1;
        continue;
      }
      let op = ch;
      i += 1;
      while (i < n && punct.has(input[i]) && input[i] !== "\n") {
        // Keep redirections/operators like &&, ||, <<, >>, &>, &>> grouped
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
          pair === ";;"
        ) {
          op = pair;
          i += 1;
        } else {
          break;
        }
      }
      tokens.push(op);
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

  if (inSingle || inDouble) return null;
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
  for (const tok of tokens) {
    if (isSeparator(tok)) {
      const normOp = tok.replaceAll("\n", "") || "\n";
      if (current.length > 0) {
        segments.push({ op: pendingOp, tokens: current });
        current = [];
        pendingOp = normOp;
      } else if (pendingOp === null || normOp !== "\n") {
        pendingOp = normOp;
      }
    } else {
      current.push(tok);
    }
  }
  if (current.length > 0) {
    segments.push({ op: pendingOp, tokens: current });
  }
  return { segments, heredocBodies: bodies };
}

function segmentHasOutputRedirection(tokens) {
  return tokens.some((tok) => tok.startsWith(">") || tok === "&>" || tok === "&>>");
}

function segmentHasInputRedirection(tokens) {
  return tokens.some((tok) => tok.startsWith("<"));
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
  let hasInclude = false;
  let hasPatch = false;
  let hasInteractive = false;
  let hasPathspec = false;
  let hasUnknownFlag = false;

  let idx = 0;
  const n = args.length;
  while (idx < n) {
    const tok = args[idx];
    if (tok === "--") {
      if (args.slice(idx + 1).some(isLiteralPathspec)) hasPathspec = true;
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
      hasPathspec = true;
    } else if (tok.includes("$") || tok.includes("`")) {
      hasUnknownFlag = true;
    }
    idx += 1;
  }

  const isPreview = (dryRun || statusFormat !== null || useNull) && !hasUnknownFlag;
  const confirmedPathspec = hasPathspec && !hasShellRedirection;
  const commitsWorktree =
    !hasUnknownFlag &&
    !hasPatch &&
    !hasInteractive &&
    (hasAll || (confirmedPathspec && !hasInclude));
  return { readOnly: isHelp || isPreview, commitsWorktree };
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

function gitAddStagesAllTracked(args, targetDir) {
  let hasAllFlag = false;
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
      if (!ADD_SAFE_LONG_FLAGS.has(tok)) return false;
      if (tok === "--all" || tok === "--update") hasAllFlag = true;
      continue;
    }
    if (tok.startsWith("-") && tok.length > 1) {
      const flags = tok.slice(1);
      for (const ch of flags) {
        if (!ADD_SAFE_SHORT_FLAGS.has(ch)) return false;
        if (ch === "A" || ch === "u") hasAllFlag = true;
      }
      continue;
    }
    positional.push(tok);
  }
  if (hasAllFlag && positional.length === 0) return true;
  if (positional.length > 0 && positional.every((p) => p === "." || p === "./") && targetDir) {
    const repoRoot = tryResolveRepoRoot(targetDir);
    return repoRoot !== null && safeRealpath(targetDir) === repoRoot;
  }
  return false;
}

export function findCommitInvocations(command, baseDir, { windowsShell = false } = {}) {
  const windowsNames = windowsShell || process.platform === "win32";
  const hay = windowsNames ? command.toLowerCase() : command;
  if (!hay.includes("git") || !command.includes("commit")) return [];

  const { segments, heredocBodies } = splitShellSegmentsWithOpsAndHeredocs(command, {
    windowsShell,
  });
  if (segments === null) {
    const pattern = windowsNames
      ? /(?:^|[;&|\n]|[/\\])\s*["']?git(?:\.exe)?["']?(?:\s+\S+)*\s+commit\b/i
      : /(?:^|[;&|\n]\s*)git(?:\s+\S+)*\s+commit\b/;
    if (pattern.test(command)) {
      return [
        {
          targetDir: baseDir,
          commitAll: false,
          precededByMutator: false,
          precededByFullStage: false,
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
  let sawMutator = false;
  const fullStagedDirs = new Set();
  const selectiveStagedDirs = new Set();

  for (const { op: precedingOp, tokens: rawSeg } of segments) {
    if (precedingOp !== "&&") fullStagedDirs.clear();
    const { tokens: seg, heredocStdin } = extractSegmentHeredoc(rawSeg, heredocBodies);
    if (segmentHasOutputRedirection(seg)) {
      sawMutator = true;
      continue;
    }
    const hasInputRedir = segmentHasInputRedirection(seg);
    const cmdName = segmentCommandName(seg, { windowsNames });
    if (cmdName === "cd" && seg.length >= 2) {
      cwd = resolveMaybeRelative(cwd, seg[1]);
      continue;
    }
    const { subcmd, targetDir, subArgs, usesCustomGitEnv, gitCwd } = parseGitSegment(seg, cwd, {
      windowsNames,
    });
    const resolvedTarget = targetDir && isAbsolute(targetDir) ? resolve(targetDir) : targetDir;
    const resolvedGitCwd = gitCwd && isAbsolute(gitCwd) ? resolve(gitCwd) : gitCwd;

    if (subcmd === "commit") {
      const parsed = parseCommitArgs(subArgs, { hasShellRedirection: hasInputRedir });
      if (parsed.readOnly) continue;
      invocations.push({
        targetDir: resolvedTarget,
        commitAll: parsed.commitsWorktree,
        precededByMutator: sawMutator,
        precededByFullStage: !usesCustomGitEnv && fullStagedDirs.has(resolvedTarget),
        precededBySelectiveStage: selectiveStagedDirs.has(resolvedTarget),
        subArgs,
        heredocStdin,
        commandCwd: resolvedGitCwd,
      });
      continue;
    }
    if (subcmd === "add" || subcmd === "stage") {
      if (gitAddMayForceStageIgnored(subArgs)) {
        fullStagedDirs.delete(resolvedTarget);
        sawMutator = true;
        continue;
      }
      if (
        !usesCustomGitEnv &&
        !hasInputRedir &&
        precedingOp !== "||" &&
        precedingOp !== "|" &&
        gitAddStagesAllTracked(subArgs, resolvedTarget)
      ) {
        fullStagedDirs.add(resolvedTarget);
      } else {
        fullStagedDirs.delete(resolvedTarget);
        selectiveStagedDirs.add(resolvedTarget);
      }
      continue;
    }
    if (
      (subcmd && BENIGN_PRE_COMMIT_GIT.has(subcmd)) ||
      (cmdName && BENIGN_PRE_COMMIT_CMDS.has(cmdName))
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

export function findGateChangeLabelAttempt(command, { windowsShell = false } = {}) {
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

  for (const { tokens: seg } of segments) {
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
      const joined = args.slice(1).join(" ").toLowerCase();
      if (
        joined.includes("gate-change") &&
        (joined.includes("label") ||
          args.slice(1).some((f) => ["-f", "-F", "--field", "--raw-field", "--input"].includes(f)))
      ) {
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

function isReadonlyShellSegment(tokens, { windowsNames = false } = {}) {
  if (!tokens.length || segmentHasOutputRedirection(tokens)) return false;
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
    // Allow `npm [--prefix <dir>] run <readonly-script>`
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
    if (args[i] === "run" && args[i + 1] && READONLY_NPM_RUN_SCRIPTS.has(args[i + 1])) {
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
    if (args[i] === "vitest" && args[i + 1] === "run") return true;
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

function tryResolveRepoRoot(targetDir) {
  if (!targetDir) return null;
  try {
    if (!statSync(targetDir).isDirectory()) return null;
  } catch {
    return null;
  }
  try {
    const top = gitText(targetDir, ["rev-parse", "--show-toplevel"]).trim();
    return top ? safeRealpath(top) : null;
  } catch {
    return null;
  }
}

function gitCommonDir(repoRoot) {
  try {
    const out = gitText(repoRoot, [
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ]).trim();
    if (out) return safeRealpath(out);
  } catch {
    // fall through
  }
  try {
    const out = gitText(repoRoot, ["rev-parse", "--git-common-dir"]).trim();
    if (out) return safeRealpath(isAbsolute(out) ? out : join(repoRoot, out));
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
    for (const p of gitNameSet(repoRoot, [
      "diff",
      "--no-renames",
      "--name-only",
      "-z",
      `${baseSha}...HEAD`,
    ])) {
      paths.add(p);
    }
    for (const p of gitNameSet(repoRoot, ["diff", "--no-renames", "--name-only", "-z", "HEAD"])) {
      paths.add(p);
    }
  }
  for (const p of gitNameSet(repoRoot, ["diff", "--cached", "--no-renames", "--name-only", "-z"])) {
    paths.add(p);
  }
  for (const p of gitNameSet(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"])) {
    paths.add(p);
  }
  return [...paths].sort();
}

// ---- working-tree digests, fingerprint & stamp ---------------------------

export function computeTreeDigests(repoRoot) {
  const headSha = gitHeadSha(repoRoot);
  const paths = new Set();
  if (headSha !== "UNBORN") {
    for (const p of gitNameSet(repoRoot, ["diff", "--no-renames", "--name-only", "-z", "HEAD"])) {
      paths.add(p);
    }
  }
  for (const p of gitNameSet(repoRoot, ["diff", "--cached", "--no-renames", "--name-only", "-z"])) {
    paths.add(p);
  }
  for (const p of gitNameSet(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"])) {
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
    const st = lstatSync(target, { throwIfNoEntry: false });
    if (!st) {
      digests[rel] = "DELETED";
    } else if (st.isSymbolicLink()) {
      digests[rel] = `SYMLINK:${readlinkSync(target)}`;
    } else if (st.isFile()) {
      const executable =
        process.platform === "win32" ? execIndexPaths.has(rel) : Boolean(st.mode & 0o111);
      const tag = executable ? "EXEC:" : "FILE:";
      const hash = createHash("sha256").update(readFileSync(target)).digest("hex");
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

function partiallyStagedPaths(repoRoot) {
  try {
    const staged = gitNameSet(repoRoot, ["diff", "--cached", "--no-renames", "--name-only", "-z"], {
      strict: true,
    });
    if (staged.size === 0) return [];
    const unstaged = gitNameSet(repoRoot, ["diff", "--no-renames", "--name-only", "-z"], {
      strict: true,
    });
    return [...staged].filter((p) => unstaged.has(p)).sort();
  } catch {
    return null;
  }
}

export function writeStamp(
  repoRoot,
  {
    tier = "full",
    allowGateChange = false,
    stages = ["check"],
    expectedHeadSha = null,
    expectedFingerprint = null,
  } = {},
) {
  if (tier !== "full" && tier !== "docs") {
    throw new Error(`invalid stamp tier: ${tier}`);
  }
  const { headSha, treeFingerprint } = computeTreeFingerprint(repoRoot);
  if (expectedHeadSha !== null && headSha !== expectedHeadSha) return null;
  if (expectedFingerprint !== null && treeFingerprint !== expectedFingerprint) return null;

  const payload = {
    head_sha: headSha,
    tree_fingerprint: treeFingerprint,
    tier,
    allow_gate_change: Boolean(allowGateChange),
    stages: [...stages],
    created_at: utcNowIso(),
  };
  atomicWriteText(join(repoRoot, STAMP_REL), JSON.stringify(payload, null, 2) + "\n");
  return payload;
}

export function verifyStamp(
  repoRoot,
  { checkStagedParity = true, snapshot = null, requireFull = false } = {},
) {
  const stampPath = join(repoRoot, STAMP_REL);
  const st = lstatSync(stampPath, { throwIfNoEntry: false });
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
  if (checkStagedParity) {
    const partial = partiallyStagedPaths(repoRoot);
    if (partial === null) {
      return {
        ok: false,
        reason: "could not verify staged index parity (git diff failed)",
        stamp: data,
      };
    }
    if (partial.length > 0) {
      const preview = partial.slice(0, 3).join(", ");
      const suffix = partial.length > 3 ? ` (+${partial.length - 3} more)` : "";
      return {
        ok: false,
        reason:
          `staged index differs from verified working tree for: ${preview}${suffix} ` +
          "(stage the tested files in a separate command before committing)",
        stamp: data,
      };
    }
  }
  return { ok: true, reason: "verified", stamp: data };
}

// ---- session store & audit log -------------------------------------------

function sessionFilePath(repoRoot, sessionId) {
  const sidHash = createHash("sha256")
    .update(String(sessionId || "default"), "utf8")
    .digest("hex")
    .slice(0, 16);
  return join(repoRoot, SESSIONS_DIR_REL, `${sidHash}.json`);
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
    ran_shell_mutator: false,
    commit_blocks: 0,
    stop_blocks: 0,
    updated_at: "",
  };
}

function loadSessionFile(filePath) {
  const st = lstatSync(filePath, { throwIfNoEntry: false });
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
  return {
    session_id: String(raw.session_id || "default"),
    client: String(raw.client || "unknown"),
    has_baseline: Boolean(raw.has_baseline),
    baseline_head_sha: String(raw.baseline_head_sha || ""),
    baseline_digests: digests,
    baseline_created_at: String(raw.baseline_created_at || ""),
    touched_paths: touched,
    ran_shell_mutator: Boolean(raw.ran_shell_mutator),
    commit_blocks: Number.isInteger(raw.commit_blocks) ? raw.commit_blocks : 0,
    stop_blocks: Number.isInteger(raw.stop_blocks) ? raw.stop_blocks : 0,
    updated_at: String(raw.updated_at || ""),
  };
}

function loadSession(repoRoot, sessionId, client = "unknown") {
  return (
    loadSessionFile(sessionFilePath(repoRoot, sessionId)) ?? defaultSessionState(sessionId, client)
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
    ran_shell_mutator: session.ran_shell_mutator,
    commit_blocks: session.commit_blocks,
    stop_blocks: session.stop_blocks,
    updated_at: session.updated_at,
  };
  try {
    atomicWriteText(
      sessionFilePath(repoRoot, session.session_id),
      JSON.stringify(payload, null, 2) + "\n",
    );
  } catch {
    // best effort
  }
}

function loadActiveOtherSessions(repoRoot, currentSessionId) {
  const sessionsDir = join(repoRoot, SESSIONS_DIR_REL);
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
    const state = loadSessionFile(full);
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
  const logPath = join(repoRoot, GATE_LOG_REL);
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    appendFileSync(logPath, JSON.stringify(entry) + "\n", "utf8");
  } catch {
    // best effort
  }
}

function writeNeedsHuman(repoRoot, { headSha, fingerprint, reasons, effectiveDelta }) {
  const fp12 = fingerprint.slice(0, 12);
  const deltaLines =
    [...effectiveDelta]
      .sort()
      .map((p) => `- \`${p}\``)
      .join("\n") || "- (none)";
  const reasonLines =
    reasons.map((r) => `- ${r}`).join("\n") || "- verification gate circuit breaker";
  const content =
    "# NEEDS HUMAN REVIEW\n\n" +
    `- **HEAD-SHA**: \`${headSha}\`\n` +
    `- **TREE-FINGERPRINT**: \`${fingerprint}\` (\`${fp12}\`)\n` +
    `- **TIMESTAMP**: \`${utcNowIso()}\`\n\n` +
    "## Why the Stop gate escalated\n\n" +
    "The verification gate blocked 3 consecutive stop attempts in this session.\n\n" +
    `${reasonLines}\n\n` +
    "## Unverified working-tree delta\n\n" +
    `${deltaLines}\n`;
  try {
    atomicWriteText(join(repoRoot, NEEDS_HUMAN_REL), content);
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
  const wtStat = lstatSync(wtPath, { throwIfNoEntry: false });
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

  // Merge base + working tree so no base check `id` or `when` glob can be dropped.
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
      check: baseSpec.check,
      why: baseSpec.why,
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
    const st = lstatSync(target, { throwIfNoEntry: false });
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
 * Scan a JS/TS test file line-by-line for skip/only/todo markers outside comments,
 * attributing `// verify: allow-skip - <reason>` on the same or immediately preceding line.
 */
function scanJsTestSkips(relPath, source) {
  const lines = source.split(/\r?\n/);
  const findings = [];
  let inBlockComment = false;
  let pendingPrevAllowReason = null;

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx];
    const lineNo = idx + 1;
    let code = "";
    let lineComment = "";
    let inSingle = false;
    let inDouble = false;
    let inTemplate = false;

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
      // Standalone comment line can annotate the immediately following test line.
      pendingPrevAllowReason = sameLineReason;
      continue;
    }

    const effectiveReason = sameLineReason || pendingPrevAllowReason;
    pendingPrevAllowReason = null;

    SKIP_MARKER_RE.lastIndex = 0;
    let m;
    while ((m = SKIP_MARKER_RE.exec(code)) !== null) {
      findings.push({
        path: relPath,
        line: lineNo,
        kind: m[0],
        allowReason: effectiveReason,
      });
    }
  }
  return findings;
}

export function scanTestIntegrity(repoRoot, baseSha, changedPaths, { headRef = null } = {}) {
  const violations = [];
  const newAllowSkips = [];

  for (const rel of changedPaths) {
    if (!TEST_FILE_RE.test(rel)) continue;
    const baseSrc = readTextAtRef(repoRoot, rel, baseSha);
    const curSrc = readTextAtRef(repoRoot, rel, headRef);

    // Brand-new test file (no base) cannot weaken existing tests.
    if (baseSrc === null) continue;

    if (curSrc === null) {
      violations.push({
        path: rel,
        line: 1,
        kind: "test-file-deleted",
        allowReason: null,
      });
      continue;
    }

    const baseAssertions = countAssertions(baseSrc);
    const curAssertions = countAssertions(curSrc);
    if (curAssertions < baseAssertions) {
      violations.push({
        path: rel,
        line: 1,
        kind: `test-assertions-removed (${baseAssertions} -> ${curAssertions})`,
        allowReason: null,
      });
    }

    const baseFindings = scanJsTestSkips(rel, baseSrc);
    const curFindings = scanJsTestSkips(rel, curSrc);

    const baseUnannotated = new Map();
    const baseAnnotated = new Map();
    for (const f of baseFindings) {
      const targetMap = f.allowReason === null ? baseUnannotated : baseAnnotated;
      targetMap.set(f.kind, (targetMap.get(f.kind) || 0) + 1);
    }

    const seenUnannotated = new Map();
    const seenAnnotated = new Map();
    for (const f of curFindings) {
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
    .replace(/[^a-z0-9]+/g, "");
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
    const st = lstatSync(cur, { throwIfNoEntry: false });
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
  const st = lstatSync(target, { throwIfNoEntry: false });
  if (!st || !st.isFile()) {
    return { ok: false, reason: `proof file ${JSON.stringify(rawPath)} does not exist` };
  }
  if (st.size <= 0) {
    return { ok: false, reason: `proof file ${JSON.stringify(rawPath)} is empty` };
  }
  return { ok: true, reason: "" };
}

export function verifyEvidenceDetailed(repoRoot, { explicitBase = null, snapshot = null } = {}) {
  const evPath = join(repoRoot, EVIDENCE_REL);
  const st = lstatSync(evPath, { throwIfNoEntry: false });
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

  const fields = parseEvidenceFields(text);
  const verdict = (fields.VERDICT || "").trim().toUpperCase();
  if (verdict !== "PASS") {
    return {
      ok: false,
      reason: `.verify/evidence.md VERDICT must be PASS (got ${JSON.stringify(verdict || "missing")})`,
      meta: {},
    };
  }

  let report;
  try {
    report = evaluateTriggers(repoRoot, { explicitBase, snapshot });
  } catch (err) {
    return { ok: false, reason: err.message, meta: {} };
  }

  const snap = {
    headSha: report.headSha,
    treeFingerprint: report.treeFingerprint,
    fp12: report.fp12,
  };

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

  // Validate stamp matches current tree and tier eligibility (`full` required for non-doc diffs).
  const stampCheck = verifyStamp(repoRoot, {
    checkStagedParity: false,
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

  if (report.testViolations.length > 0) {
    const sample = report.testViolations[0];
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
  const stampAllowGate = Boolean(stampCheck.stamp?.allow_gate_change);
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
  for (const cand of proofCandidates) {
    const res = validateProofPath(repoRoot, cand, report.fp12);
    if (!res.ok) return { ok: false, reason: res.reason, meta: {} };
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
  const evPath = join(repoRoot, EVIDENCE_REL);
  const nhPath = join(repoRoot, NEEDS_HUMAN_REL);
  const evSt = lstatSync(evPath, { throwIfNoEntry: false });
  const nhSt = lstatSync(nhPath, { throwIfNoEntry: false });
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
  const st = lstatSync(resolved, { throwIfNoEntry: false });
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
  const shellModes = windowsShell === null ? [false, true] : [Boolean(windowsShell)];

  // Mechanical block on Agent self-attaching `gate-change` PR label:
  // ALWAYS blocked (even in `observe` mode; only `off` disables the hook).
  if (effectiveMode !== "off") {
    for (const useWin of shellModes) {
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
          command_preview: command.slice(0, 160),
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
  const invocations = [];
  const seenKeys = new Set();
  for (const useWin of shellModes) {
    for (const inv of findCommitInvocations(command, baseCwd, { windowsShell: useWin })) {
      const key = JSON.stringify([inv.targetDir, inv.commitAll, inv.subArgs]);
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        invocations.push(inv);
      }
    }
  }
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

    const skipReason = extractSkipReason(msgText ?? command);
    if (skipReason !== null) {
      sawBypassReason = skipReason;
      appendGateLog(familyRoot, {
        timestamp: utcNowIso(),
        event: "commit-bypass",
        mode: effectiveMode,
        session_id: sessionId,
        client,
        would_block: false,
        skip_reason: skipReason,
      });
      continue;
    }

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

    const checkStaged = !(inv.commitAll || inv.precededByFullStage);
    const stampRes = verifyStamp(familyRoot, { checkStagedParity: checkStaged });
    if (!stampRes.ok) {
      let reason = stampRes.reason;
      if (inv.precededBySelectiveStage && reason.includes("staged index differs")) {
        reason +=
          "; run `git add` in a separate command before `git commit` so staged parity can be verified after staging";
      }
      failures.push({ root: familyRoot, reason });
      continue;
    }

    const evRes = verifyEvidenceDetailed(familyRoot);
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
      if (sess.commit_blocks !== 0) {
        sess.commit_blocks = 0;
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
    command_preview: command.slice(0, 160),
  };

  if (effectiveMode === "observe") {
    appendGateLog(stateRoot, entry);
    return {
      allowed: true,
      exitCode: 0,
      message:
        `[verify-gate:observe] would block commit: ${reason}. ` +
        "Run `node scripts/verify-check.mjs` and `dikw-web-verify` before committing " +
        "(or add `Verified-by: none - <reason>` / `[skip-verify: <reason>]`).",
    };
  }

  const sess = loadSession(stateRoot, sessionId, client);
  const priorBlocks = sess.commit_blocks;
  if (priorBlocks >= MAX_SESSION_BLOCKS) {
    sess.commit_blocks = 0;
    saveSession(stateRoot, sess);
    entry.escape_hatch = true;
    appendGateLog(stateRoot, entry);
    return {
      allowed: true,
      exitCode: 0,
      message:
        `[verify-gate:enforce] escape hatch activated after ${priorBlocks} prior blocks in ` +
        `session ${JSON.stringify(sessionId)}; allowing commit through (${reason}).`,
    };
  }

  sess.commit_blocks = priorBlocks + 1;
  saveSession(stateRoot, sess);
  appendGateLog(stateRoot, entry);
  return {
    allowed: false,
    exitCode: 2,
    message:
      `[verify-gate:enforce] commit blocked (${priorBlocks + 1}/${MAX_SESSION_BLOCKS}): ` +
      `${reason}. Run \`node scripts/verify-check.mjs\` and \`dikw-web-verify\` first, ` +
      "or include `Verified-by: none - <reason>` / `[skip-verify: <reason>]`.",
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

function tagShellCommandAttribution(
  repoRoot,
  { command, commandCwd, sessionId, client, windowsShell = false },
) {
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
  const rootMutator = new Map();
  for (const { tokens: seg } of segments) {
    const cmdName = segmentCommandName(seg, { windowsNames });
    if (cmdName === "cd" && seg.length >= 2) {
      cwd = resolveMaybeRelative(cwd, seg[1]);
      continue;
    }
    const { subcmd, targetDir } = parseGitSegment(seg, cwd, { windowsNames });
    const effDir = subcmd !== null ? targetDir : cwd;
    const familyRoot = sameRepoFamily(effDir, repoRoot);
    if (!familyRoot) continue;
    const isMutator = !isReadonlyShellSegment(seg, { windowsNames });
    rootMutator.set(familyRoot, Boolean(rootMutator.get(familyRoot)) || isMutator);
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

function tagEditToolAttribution(repoRoot, { toolName, toolInput, baseCwd, sessionId, client }) {
  const rawPaths = extractEditFilePaths(toolName, toolInput);
  if (rawPaths.length === 0) return;

  const byRoot = new Map();
  for (const raw of rawPaths) {
    const full = isAbsolute(raw) ? resolve(raw) : resolve(baseCwd, raw);
    const existingParent = nearestExistingDir(dirname(full));
    if (!existingParent) continue;
    const familyRoot = sameRepoFamily(existingParent, repoRoot);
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
    sess.touched_paths = [...new Set([...sess.touched_paths, ...rels])].sort();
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
    const targetRoot = resolveHookTargetRoot(repoRoot, payload);
    if (!targetRoot) return 0;

    const rawSid =
      client === "antigravity" ? payload.conversationId || payload.session_id : payload.session_id;
    const sessionId = String(rawSid || "default");
    const { headSha, digests } = computeTreeDigests(targetRoot);
    const sess = loadSession(targetRoot, sessionId, client);
    sess.client = client;
    sess.has_baseline = true;
    sess.baseline_head_sha = headSha;
    sess.baseline_digests = digests;
    sess.baseline_created_at = utcNowIso();
    sess.touched_paths = [];
    sess.ran_shell_mutator = false;
    sess.stop_blocks = 0;
    saveSession(targetRoot, sess);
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
    shellTools = new Set(["Bash", "exec_command", "shell_command"]);
    editTools = new Set(["apply_patch", "Edit", "Write"]);
  } else {
    toolName = String(payload.tool_name || "");
    toolInput = payload.tool_input;
    sessionId = String(payload.session_id || "default");
    shellTools = new Set(["Bash", "exec_command", "shell_command"]);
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
  if (client !== "claude" && process.platform === "win32") {
    const shell = toolInput.shell;
    if (typeof shell === "string" && shell.trim()) {
      const stem = basename(shell.trim())
        .replace(/\.[^.]+$/, "")
        .toLowerCase();
      windowsShell = !["bash", "sh", "zsh"].includes(stem);
    } else {
      windowsShell = client === "antigravity" ? true : null;
    }
  }

  const decision = evaluateCommitGate(repoRoot, {
    command,
    mode,
    sessionId,
    commandCwd,
    windowsShell,
    cwdKnown: client !== "codex" || hasRawCwd || hasPayloadCwd,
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
  sess.ran_shell_mutator = false;
  sess.stop_blocks = 0;
  saveSession(targetRoot, sess);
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

  const targetRoot = resolveHookTargetRoot(repoRoot, payload);
  if (!targetRoot) return stopAllow(client);

  const rawSid =
    client === "antigravity" ? payload.conversationId || payload.session_id : payload.session_id;
  const sessionId = String(rawSid || "default");

  const { headSha, digests: currentDigests } = computeTreeDigests(targetRoot);
  const currentFp = fingerprintFromDigests(headSha, currentDigests);
  const snapshot = { headSha, treeFingerprint: currentFp, fp12: currentFp.slice(0, 12) };
  const sess = loadSession(targetRoot, sessionId, client);

  // Clean working tree (e.g. right after `git commit` advanced HEAD):
  // refresh baseline atomically and allow stop immediately.
  if (Object.keys(currentDigests).length === 0) {
    refreshSessionBaseline(targetRoot, sess, client, headSha, currentDigests);
    return stopAllow(client);
  }

  const others = loadActiveOtherSessions(targetRoot, sessionId);
  const accountableOthers = others.filter((o) => otherCanAccountForDelta(sess, o));

  const otherTouched = new Set();
  for (const other of accountableOthers) {
    for (const p of other.touched_paths) otherTouched.add(p);
  }
  for (const p of sess.touched_paths) otherTouched.delete(p);
  const anyOtherShellMutator = accountableOthers.some((o) => o.ran_shell_mutator);

  const isReadonlyVerifiedClient =
    sess.touched_paths.length === 0 &&
    !sess.ran_shell_mutator &&
    VERIFIED_EDIT_HOOK_CLIENTS.has(client);

  let effectiveDelta;
  if (isReadonlyVerifiedClient) {
    effectiveDelta = new Set();
  } else if (sess.has_baseline) {
    // Compare only currently dirty/deleted files against baseline_digests so
    // reverting a pre-existing dirty file back to HEAD is NOT treated as an unverified edit.
    const rawDelta = new Set();
    for (const p of Object.keys(currentDigests)) {
      if (currentDigests[p] !== sess.baseline_digests[p]) rawDelta.add(p);
    }
    const rem = new Set([...rawDelta].filter((p) => !otherTouched.has(p)));
    if (
      rem.size > 0 &&
      sess.touched_paths.length === 0 &&
      !sess.ran_shell_mutator &&
      anyOtherShellMutator
    ) {
      effectiveDelta = new Set();
    } else {
      effectiveDelta = rem;
    }
  } else if (sess.ran_shell_mutator || !VERIFIED_EDIT_HOOK_CLIENTS.has(client)) {
    effectiveDelta = new Set(Object.keys(currentDigests).filter((p) => !otherTouched.has(p)));
  } else {
    effectiveDelta = new Set(sess.touched_paths.filter((p) => Object.hasOwn(currentDigests, p)));
  }

  if (effectiveDelta.size === 0) {
    refreshSessionBaseline(targetRoot, sess, client, headSha, currentDigests);
    return stopAllow(client);
  }

  // New user turn resets stop_blocks counter.
  const contKey = client === "antigravity" ? "continuationActive" : "stop_hook_active";
  if (payload[contKey] === false) {
    sess.stop_blocks = 0;
  }

  let stampRes = verifyStamp(targetRoot, { checkStagedParity: false, snapshot });
  const evRes = verifyEvidenceDetailed(targetRoot, { snapshot });
  if (stampRes.ok && evRes.ok) {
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
      return stopAllow(client);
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
      return stopAllow(client);
    }
    stampRes = {
      ok: false,
      reason: "working tree changed during Stop escalation check",
      stamp: null,
    };
  }

  const reasons = [];
  if (!stampRes.ok) reasons.push(stampRes.reason);
  if (!evRes.ok && evRes.reason !== stampRes.reason) reasons.push(evRes.reason);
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
    return stopAllow(client);
  }

  if (sess.stop_blocks >= MAX_STOP_BLOCKS) {
    const saved = writeNeedsHuman(targetRoot, {
      headSha,
      fingerprint: currentFp,
      reasons,
      effectiveDelta,
    });
    sess.stop_blocks = 0;
    saveSession(targetRoot, sess);
    appendGateLog(targetRoot, {
      timestamp: utcNowIso(),
      event: saved ? "stop-circuit-breaker" : "stop-circuit-breaker-write-failed",
      mode: effectiveMode,
      session_id: sessionId,
      client,
      needs_human_saved: saved,
    });
    process.stderr.write(
      saved
        ? `[verify-stop:enforce] circuit breaker tripped after ${MAX_STOP_BLOCKS} blocks; wrote .verify/NEEDS-HUMAN.md and allowing stop.\n`
        : `[verify-stop:enforce] circuit breaker tripped after ${MAX_STOP_BLOCKS} blocks; FAILED to save .verify/NEEDS-HUMAN.md (allowing stop fail-open).\n`,
    );
    return stopAllow(client);
  }

  sess.stop_blocks += 1;
  saveSession(targetRoot, sess);
  const msg =
    `[verify-stop:enforce] stop blocked (${sess.stop_blocks}/${MAX_STOP_BLOCKS}) for unverified ` +
    `changes (${deltaPreview}): ${summary}. Complete \`dikw-web-verify\` (\`node scripts/verify-check.mjs\`, ` +
    "`triggers`, `.verify/evidence.md` with `VERDICT: PASS`) or escalate via " +
    "`VERDICT: BLOCKED` + `.verify/NEEDS-HUMAN.md`.";
  return stopBlock(client, msg);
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
    tier: "full",
    allowGateChange: false,
    stages: [],
    expectHead: null,
    expectFingerprint: null,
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
    } else if (arg === "--tier") {
      if (i + 1 >= argv.length) throw new Error("missing value for --tier");
      opts.tier = argv[++i];
    } else if (arg.startsWith("--tier=")) {
      opts.tier = arg.slice("--tier=".length);
    } else if (arg === "--allow-gate-change") {
      opts.allowGateChange = true;
    } else if (arg === "--stage") {
      if (i + 1 >= argv.length) throw new Error("missing value for --stage");
      opts.stages.push(argv[++i]);
    } else if (arg.startsWith("--stage=")) {
      opts.stages.push(arg.slice("--stage=".length));
    } else if (arg === "--expect-head") {
      if (i + 1 >= argv.length) throw new Error("missing value for --expect-head");
      opts.expectHead = argv[++i];
    } else if (arg.startsWith("--expect-head=")) {
      opts.expectHead = arg.slice("--expect-head=".length);
    } else if (arg === "--expect-fingerprint") {
      if (i + 1 >= argv.length) throw new Error("missing value for --expect-fingerprint");
      opts.expectFingerprint = argv[++i];
    } else if (arg.startsWith("--expect-fingerprint=")) {
      opts.expectFingerprint = arg.slice("--expect-fingerprint=".length);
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
  if (cmd === "stamp") {
    const stages = opts.stages.length > 0 ? opts.stages : ["check"];
    let stamped;
    try {
      stamped = writeStamp(repoRoot, {
        tier: opts.tier,
        allowGateChange: opts.allowGateChange,
        stages,
        expectedHeadSha: opts.expectHead,
        expectedFingerprint: opts.expectFingerprint,
      });
    } catch (err) {
      process.stderr.write(`verify-hook: ${err.message}\n`);
      return 1;
    }
    if (!stamped) {
      process.stderr.write(
        "verify-hook: working tree changed while checks ran; stamp NOT recorded.\n",
      );
      return 1;
    }
    process.stdout.write("verify-hook: stamp recorded.\n");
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
    const blocked = gateBlocked || report.testViolations.length > 0;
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
