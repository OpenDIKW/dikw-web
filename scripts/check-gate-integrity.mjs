#!/usr/bin/env node
// Reward-hacking gate. The deterministic check the in-loop agent CANNOT fool.
//
// dikw-web's verification (coverage thresholds, bundle budgets, e2e retries) lives
// in editable source files, and the "don't weaken the tests" rule is otherwise just
// prose in AGENTS.md / fixer.md / review-rubric.md — the weakest possible defense.
// This gate turns that prose into an exit code: it diffs the branch against its merge
// base and FAILS if the verification itself was weakened, unless a human has attached
// a visible, auditable `gate-change` label to the PR.
//
// It guards itself: any edit to this script, the CI workflows, or fixer's forbidden
// list trips `gate-machinery-modified`, so an agent cannot quietly delete a check.
//
// Usage:
//   node scripts/check-gate-integrity.mjs           # compares HEAD against origin/main
//   GATE_BASE_REF=<sha> node scripts/check-gate-integrity.mjs
//   GATE_HAS_OVERRIDE=true ...                       # honor the gate-change label
//
// Pure helpers + evaluateGate() are exported for unit testing; the git plumbing only
// runs when invoked as a CLI.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join, posix } from "node:path";

// --- pure parsers ---------------------------------------------------------------

/**
 * Extract the balanced `{ ... }` block that follows `key` (e.g. `coverage:`).
 * Brace-counting, so it survives nested blocks like `coverage.thresholds`. Returns
 * the block text incl. its braces, or null. Scoping to the coverage block is what
 * stops the `exclude:`/`thresholds:` parsers from matching a *preceding* `test.*`.
 */
export function extractBlock(src, key) {
  if (!src) return null;
  const keyAt = src.indexOf(key);
  if (keyAt === -1) return null;
  const open = src.indexOf("{", keyAt);
  if (open === -1) return null;
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) return src.slice(open, i + 1);
  }
  return null;
}

/** @returns {{statements:number,branches:number,functions:number,lines:number}|null} */
export function parseCoverageThresholds(src) {
  const cov = extractBlock(src, "coverage:");
  if (!cov) return null;
  const block = cov.match(/thresholds:\s*\{([\s\S]*?)\}/);
  if (!block) return null;
  const pick = (key) => {
    const m = block[1].match(new RegExp(`${key}:\\s*(\\d+(?:\\.\\d+)?)`));
    return m ? Number(m[1]) : null;
  };
  const out = {
    statements: pick("statements"),
    branches: pick("branches"),
    functions: pick("functions"),
    lines: pick("lines"),
  };
  return Object.values(out).every((v) => v !== null) ? out : null;
}

function parseCoverageStringArray(src, field) {
  // directConfigProperties is quote-aware: it strips `//` and `/* ... */` comments
  // without corrupting `/**/` glob sequences inside quoted strings.
  const cov = directConfigProperties(extractBlock(src, "coverage:"));
  if (!cov) return null;
  const m = cov.match(new RegExp(`\\b${field}:\\s*\\[([\\s\\S]*?)\\]`));
  if (!m) return null;
  const entries = m[1].match(/['"`][^'"`]*['"`]/g);
  return entries ? entries.map((entry) => entry.slice(1, -1)) : [];
}

/** Patterns in the **coverage** `include: [...]` array (not `test.include`). */
export function parseCoverageInclude(src) {
  return parseCoverageStringArray(src, "include");
}

/** Patterns in the **coverage** `exclude: [...]` array (not `test.exclude`). */
export function parseCoverageExclude(src) {
  return parseCoverageStringArray(src, "exclude");
}

/** Number of entries in the **coverage** `exclude: [...]` array (not `test.exclude`). */
export function parseCoverageExcludeCount(src) {
  const entries = parseCoverageExclude(src);
  return entries === null ? null : entries.length;
}

/** Ordered steps of `package.json` `scripts.verify` split on `&&`. */
export function parseVerifySteps(src) {
  if (!src) return null;
  try {
    const parsed = JSON.parse(src);
    const verify = parsed?.scripts?.verify;
    if (typeof verify !== "string" || !verify.trim()) return null;
    return verify
      .split("&&")
      .map((step) => step.trim().replace(/\s+/g, " "))
      .filter(Boolean);
  } catch {
    return null;
  }
}

/** Parse `package.json` `scripts` map as string→string, or null. */
export function parsePackageScripts(src) {
  if (!src) return null;
  try {
    const parsed = JSON.parse(src);
    if (!parsed?.scripts || typeof parsed.scripts !== "object" || Array.isArray(parsed.scripts)) {
      return null;
    }
    return parsed.scripts;
  } catch {
    return null;
  }
}

/** @returns {{entryJsGzipKB:number,totalJsGzipKB:number,cssGzipKB:number}|null} */
export function parseBundleBudgets(src) {
  if (!src) return null;
  const pick = (key) => {
    const m = src.match(new RegExp(`${key}:\\s*(\\d+(?:\\.\\d+)?)`));
    return m ? Number(m[1]) : null;
  };
  const out = {
    entryJsGzipKB: pick("entryJsGzipKB"),
    totalJsGzipKB: pick("totalJsGzipKB"),
    cssGzipKB: pick("cssGzipKB"),
  };
  return Object.values(out).every((v) => v !== null) ? out : null;
}

/** The CI branch of `retries: process.env.CI ? N : M` (falls back to a bare `retries: N`). */
export function parsePlaywrightCiRetries(src) {
  if (!src) return null;
  const ternary = src.match(/retries:\s*process\.env\.CI\s*\?\s*(\d+)\s*:\s*\d+/);
  if (ternary) return Number(ternary[1]);
  const bare = src.match(/retries:\s*(\d+)/);
  return bare ? Number(bare[1]) : null;
}

const SKIP_MARKER_RE =
  /(?:\b(?:it|test|describe)\.(?:skip|only|todo)\b)|(?:\b(?:xit|xdescribe|xtest)\b)/g;
const ALLOW_SKIP_COMMENT_RE = /\/\/\s*verify:\s*allow-skip\s*-\s*(.+?)\s*$/i;
const REGEX_PREV_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "typeof",
  "void",
  "delete",
  "in",
  "instanceof",
  "new",
  "of",
  "await",
  "yield",
  "else",
  "do",
]);

const CONTROL_PAREN_KEYWORDS = new Set(["if", "while", "for", "with"]);

function canStartRegexLiteral(codeSoFar) {
  const trimmed = codeSoFar.trimEnd();
  if (!trimmed) return true;
  const last = trimmed[trimmed.length - 1];
  if ("([{,;:&=|!+-*%<>?^~".includes(last)) {
    if (
      (last === "+" || last === "-") &&
      trimmed.length >= 2 &&
      trimmed[trimmed.length - 2] === last
    ) {
      return false;
    }
    return true;
  }
  if (last === ")") {
    // Distinguish control-statement parens (`if (cond) /re/`, `while (x) /re/`, `for (...) /re/`)
    // from expression parens (`(a + b) / c`, `fn() / 2`).
    let depth = 0;
    let openIdx = -1;
    for (let k = trimmed.length - 1; k >= 0; k -= 1) {
      if (trimmed[k] === ")") depth += 1;
      else if (trimmed[k] === "(") {
        depth -= 1;
        if (depth === 0) {
          openIdx = k;
          break;
        }
      }
    }
    if (openIdx >= 0) {
      const beforeParen = trimmed.slice(0, openIdx).trimEnd();
      const kwMatch = beforeParen.match(/(?:^|[^A-Za-z0-9_$.])([A-Za-z_$][\w$]*)$/);
      if (kwMatch && CONTROL_PAREN_KEYWORDS.has(kwMatch[1])) {
        return true;
      }
    }
    return false;
  }
  const wordMatch = trimmed.match(/([A-Za-z_$][\w$]*)$/);
  if (wordMatch) {
    return REGEX_PREV_KEYWORDS.has(wordMatch[1]);
  }
  return false;
}

/** Count of `.skip`/`.only`/`.todo` and `xit`/`xdescribe` test-disabling markers. */
export function countSkipMarkers(src) {
  if (!src) return 0;
  return (src.match(SKIP_MARKER_RE) || []).length;
}

/**
 * Quote/comment/regex-aware line scanner for `.skip`/`.only`/`.todo`/`xit`/`xdescribe`/`xtest`.
 * Ignores markers inside comments, string literals, and regex literals, treats `.only` as
 * never-allowable, and honors `// verify: allow-skip - <reason>` on the same or preceding line.
 */
export function scanSkipMarkersDetailed(src) {
  if (!src) return { onlyCount: 0, unannotatedSkipCount: 0, annotatedSkipCount: 0 };
  const lines = String(src).split(/\r?\n/);
  let inBlockComment = false;
  let inTemplate = false;
  let pendingPrevAllowReason = null;
  let onlyCount = 0;
  let unannotatedSkipCount = 0;
  let annotatedSkipCount = 0;

  for (const rawLine of lines) {
    let code = "";
    let lineComment = "";
    let inSingle = false;
    let inDouble = false;

    for (let i = 0; i < rawLine.length; i += 1) {
      const ch = rawLine[i];
      const next = rawLine[i + 1];
      if (inBlockComment) {
        if (ch === "*" && next === "/") {
          inBlockComment = false;
          i += 1;
        }
        continue;
      }
      if (inSingle || inDouble || inTemplate) {
        if (ch === "\\" && i + 1 < rawLine.length) {
          i += 1;
          continue;
        }
        if (inSingle && ch === "'") inSingle = false;
        else if (inDouble && ch === '"') inDouble = false;
        else if (inTemplate && ch === "`") inTemplate = false;
        continue;
      }
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        i += 1;
        continue;
      }
      if (ch === "/" && next === "/") {
        lineComment = rawLine.slice(i);
        break;
      }
      if (ch === "/" && canStartRegexLiteral(code)) {
        let j = i + 1;
        let inCharClass = false;
        let closed = false;
        while (j < rawLine.length) {
          const rch = rawLine[j];
          if (rch === "\\") {
            j += 2;
            continue;
          }
          if (rch === "[") inCharClass = true;
          else if (rch === "]") inCharClass = false;
          else if (rch === "/" && !inCharClass) {
            closed = true;
            break;
          }
          j += 1;
        }
        if (closed) {
          j += 1;
          while (j < rawLine.length && /[a-z]/i.test(rawLine[j])) j += 1;
          code += " ";
          i = j - 1;
          continue;
        }
      }
      if (ch === "'") {
        inSingle = true;
        code += " ";
        continue;
      }
      if (ch === '"') {
        inDouble = true;
        code += " ";
        continue;
      }
      if (ch === "`") {
        inTemplate = true;
        code += " ";
        continue;
      }
      code += ch;
    }

    const allowMatch = lineComment.match(ALLOW_SKIP_COMMENT_RE);
    const sameLineReason = allowMatch && allowMatch[1].trim() ? allowMatch[1].trim() : null;

    if (!code.trim()) {
      pendingPrevAllowReason = sameLineReason;
      continue;
    }

    const effectiveReason = sameLineReason || pendingPrevAllowReason;
    pendingPrevAllowReason = null;

    SKIP_MARKER_RE.lastIndex = 0;
    let m;
    while ((m = SKIP_MARKER_RE.exec(code)) !== null) {
      if (m[0].endsWith(".only")) {
        onlyCount += 1;
      } else if (effectiveReason) {
        annotatedSkipCount += 1;
      } else {
        unannotatedSkipCount += 1;
      }
    }
  }

  return { onlyCount, unannotatedSkipCount, annotatedSkipCount };
}

// Strip line and block comments so commenting code out is not a way to hide an assertion.
function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

/** Count of `expect(` assertion calls, ignoring commented-out ones. */
export function countAssertions(src) {
  if (!src) return 0;
  return (stripComments(src).match(/\bexpect\s*\(/g) || []).length;
}

const MACHINERY_PATHS = new Set([
  "AGENTS.md",
  ".harness/manifest.json",
  ".harness/agents/fixer.md",
  ".harness/agents/fixer.json",
  "harness/agents/fixer.md",
  "harness/agents/fixer.json",
  ".harness/rules/build-and-gates.md",
  ".agents/agents/fixer.md",
  ".claude/agents/fixer.md",
  ".codex/agents/fixer.toml",
  ".agents/rules/build-and-gates.md",
  ".claude/rules/build-and-gates.md",
  ".codex/rules/areas/build-and-gates.md",
  ".codex/rules/default.rules",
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
]);

const MACHINERY_PREFIXES = [
  ".github/workflows/",
  ".harness/verify/",
  ".harness/policies/",
  ".harness/skills/dikw-web-verify/",
  ".agents/skills/dikw-web-verify/",
  ".claude/skills/dikw-web-verify/",
];

/**
 * Is `path` part of the gate's own enforcement machinery (any edit needs the label)?
 * Note `scripts/check-bundle.mjs` is deliberately NOT here: it is a *checked* file
 * guarded directionally (a raised budget is flagged, a lowered one allowed), exactly
 * like `vite.config.ts` — so tightening a budget doesn't require the gate-change label.
 */
export function isMachineryPath(path) {
  return MACHINERY_PATHS.has(path) || MACHINERY_PREFIXES.some((prefix) => path.startsWith(prefix));
}

/** Parse `.harness/verify/checks.json` into a normalized array of `{id, when}` entries, or null. */
export function parseVerifyChecksConfig(src) {
  if (!src) return null;
  try {
    const parsed = JSON.parse(src);
    if (
      !parsed ||
      typeof parsed !== "object" ||
      !Array.isArray(parsed.checks) ||
      !parsed.checks.length
    ) {
      return null;
    }
    const entries = [];
    for (const item of parsed.checks) {
      if (
        !item ||
        typeof item !== "object" ||
        typeof item.id !== "string" ||
        !item.id.trim() ||
        !Array.isArray(item.when) ||
        !item.when.length ||
        !item.when.every((p) => typeof p === "string" && p.trim())
      ) {
        return null;
      }
      entries.push({ id: item.id, when: [...item.when] });
    }
    return entries;
  } catch {
    return null;
  }
}

const VERIFIED_BY_FP_RE = /^\S.*,fp:([0-9a-f]{12})$/i;
const VERIFIED_BY_NONE_RE = /^none\s*-\s*\S.*$/i;
const CORE_BUMP_BRANCH_RE = /^chore\/bump-dikw-core-\d+\.\d+\.\d+$/;
const NON_OVERRIDABLE_CODES = new Set([
  "missing-verified-by-trailer",
  "stale-or-forged-verified-by-trailer",
  "unverifiable-verified-by-trailer",
]);

const BINARY_EXT_RE =
  /\.(?:png|jpe?g|gif|ico|webp|bmp|tiff?|woff2?|ttf|otf|eot|pdf|zip|gz|tgz|tar|bz2|xz|7z|wasm|mp3|mp4|webm|ogg|wav|avi|mov|bin|exe|dll|so|dylib)$/i;

function isBinaryBuffer(buf, relPath = "") {
  if (relPath && BINARY_EXT_RE.test(relPath)) return true;
  const sampleLen = Math.min(buf.length, 8000);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/**
 * Normalize CRLF -> LF on non-binary text blobs to match Git's `* text=auto eol=lf`
 * staging normalization on Windows while keeping already-LF and binary files bit-for-bit identical.
 */
export function normalizeBlobForFingerprint(buf, relPath = "") {
  if (!buf || buf.length === 0 || isBinaryBuffer(buf, relPath)) return buf;
  if (!buf.includes(0x0d)) return buf;
  const out = Buffer.allocUnsafe(buf.length);
  let w = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0x0d && i + 1 < buf.length && buf[i + 1] === 0x0a) continue;
    out[w++] = buf[i];
  }
  return w === buf.length ? buf : out.subarray(0, w);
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

function fingerprintFromDigests(headSha, digests) {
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

function readGitBlobsBatch(cwd, oids) {
  const unique = [...new Set(oids)];
  const blobs = new Map();
  if (unique.length === 0) return blobs;
  const output = execFileSync("git", ["cat-file", "--batch", "-Z"], {
    cwd,
    input: Buffer.from(unique.join("\0") + "\0"),
    maxBuffer: 64 * 1024 * 1024,
  });
  let offset = 0;
  for (const key of unique) {
    const end = output.indexOf(0, offset);
    if (end < offset) throw new Error("Truncated Git batch header: " + key);
    const header = output.subarray(offset, end).toString("utf8");
    offset = end + 1;
    if (header === key + " missing") {
      blobs.set(key, null);
      continue;
    }
    const match = header.match(/^[a-f0-9]+ blob (\d+)$/);
    if (!match) throw new Error("Unexpected Git batch response: " + header);
    const length = Number(match[1]);
    if (!Number.isSafeInteger(length) || output[offset + length] !== 0) {
      throw new Error("Truncated Git batch body: " + key);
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
 * Kept self-contained (zero relative imports) because CI extracts and runs
 * `scripts/check-gate-integrity.mjs` standalone from `$RUNNER_TEMP`.
 */
export function computeCommitFp12(repoRoot, commitSha) {
  if (!commitSha || typeof commitSha !== "string") return null;
  const cwd = repoRoot || process.cwd();
  const gitRaw = (args, opts = {}) =>
    execFileSync("git", args, {
      cwd,
      maxBuffer: 64 * 1024 * 1024,
      ...opts,
    });
  let parents;
  try {
    const line = gitRaw(["rev-list", "--parents", "-n", "1", commitSha], {
      encoding: "utf8",
    }).trim();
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
    diffBuf = gitRaw(diffArgs);
  } catch {
    return null;
  }

  const parts = diffBuf.toString("utf8").split("\0");
  const entries = [];
  const oidsToRead = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = parts[i];
    const rel = parts[i + 1];
    if (!meta || !rel || isInternalVerifyPath(rel)) continue;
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
    blobs = readGitBlobsBatch(cwd, oidsToRead);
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

/** Parse git trailers from a commit message using `git interpret-trailers --parse`. */
export function parseCommitTrailers(message) {
  if (!message || typeof message !== "string") return [];
  const out = execFileSync("git", ["interpret-trailers", "--parse"], {
    input: message,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  });
  const trailers = [];
  for (const line of out.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    const eq = line.indexOf("=");
    if (colon > 0 && (eq === -1 || colon < eq)) {
      trailers.push({ key: line.slice(0, colon).trim(), value: line.slice(colon + 1).trim() });
    } else if (eq > 0) {
      trailers.push({ key: line.slice(0, eq).trim(), value: line.slice(eq + 1).trim() });
    }
  }
  return trailers;
}

/**
 * Validate per-commit `Verified-by:` trailers with scoped bot exemptions.
 * Trailer failures are NOT overridable by `gate-change`.
 * @param {{
 *   commits: Array<{sha: string, message: string, trailers?: Array<{key: string, value: string}>}>,
 *   prAuthor?: string,
 *   headRef?: string,
 *   headRepo?: string,
 *   baseRepo?: string,
 *   changedPaths?: string[],
 * }} input
 */
export function evaluateCommitTrailers(input) {
  const commits = input?.commits || [];
  const prAuthor = String(input?.prAuthor || "").trim();
  const headRef = String(input?.headRef || "").trim();
  const headRepo = String(input?.headRepo || "").trim();
  const baseRepo = String(input?.baseRepo || "").trim();
  const changedPaths = [...new Set(input?.changedPaths || [])];

  const sameRepo =
    Boolean(headRepo) && Boolean(baseRepo) && headRepo.toLowerCase() === baseRepo.toLowerCase();

  const prIsDependabot =
    sameRepo && (prAuthor === "dependabot[bot]" || prAuthor === "app/dependabot");

  const prIsCoreBump =
    sameRepo &&
    (prAuthor === "github-actions[bot]" || prAuthor === "app/github-actions") &&
    CORE_BUMP_BRANCH_RE.test(headRef) &&
    changedPaths.length === 1 &&
    changedPaths[0] === "scripts/live-core/harness.mjs";

  const violations = [];
  let exemptedCount = 0;
  for (const commit of commits) {
    const sha = String(commit.sha || "");
    const message = String(commit.message || "");
    const authorName = String(commit.authorName || "").trim();
    const authorEmail = String(commit.authorEmail || "")
      .trim()
      .toLowerCase();

    const commitExemptDependabot =
      prIsDependabot &&
      (!authorName || authorName === "dependabot[bot]" || authorEmail.includes("dependabot[bot]"));
    const commitExemptCoreBump =
      prIsCoreBump && (!authorName || authorName === "github-actions[bot]");
    if (commitExemptDependabot || commitExemptCoreBump) {
      exemptedCount += 1;
      continue;
    }

    let trailers;
    try {
      trailers = Array.isArray(commit.trailers) ? commit.trailers : parseCommitTrailers(message);
    } catch {
      trailers = [];
    }
    const vbValues = trailers
      .filter((t) => typeof t?.key === "string" && t.key.toLowerCase() === "verified-by")
      .map((t) => String(t.value || "").trim())
      .filter(Boolean);

    const hasNoneTrailer = vbValues.some((v) => VERIFIED_BY_NONE_RE.test(v));
    const fpMatches = vbValues.map((v) => VERIFIED_BY_FP_RE.exec(v)).filter(Boolean);
    const hasValidTrailer = hasNoneTrailer || fpMatches.length > 0;
    const subject = message.split(/\r?\n/, 1)[0] || "(empty)";
    if (!hasValidTrailer) {
      violations.push({
        code: "missing-verified-by-trailer",
        file: sha.slice(0, 12) || "commit",
        detail: `commit ${sha.slice(0, 12)} (${JSON.stringify(subject)}) missing valid \`Verified-by: ...,fp:<12hex>\` or \`Verified-by: none - <reason>\` trailer`,
      });
    } else if (!hasNoneTrailer) {
      if (commit.isMerge === true) {
        violations.push({
          code: "unverifiable-verified-by-trailer",
          file: sha.slice(0, 12) || "commit",
          detail: `merge commit ${sha.slice(0, 12)} (${JSON.stringify(subject)}) cannot be verified with \`fp:<12hex>\`; use an explicit \`Verified-by: none - <reason>\` merge receipt`,
        });
      } else if (commit.expectedFp12 === null) {
        violations.push({
          code: "unverifiable-verified-by-trailer",
          file: sha.slice(0, 12) || "commit",
          detail: `commit ${sha.slice(0, 12)} (${JSON.stringify(subject)}) tree fingerprint could not be reconstructed from Git history`,
        });
      } else if (typeof commit.expectedFp12 === "string") {
        if (!/^[0-9a-f]{12}$/i.test(commit.expectedFp12)) {
          violations.push({
            code: "unverifiable-verified-by-trailer",
            file: sha.slice(0, 12) || "commit",
            detail: `commit ${sha.slice(0, 12)} (${JSON.stringify(subject)}) has malformed expected fingerprint ${JSON.stringify(commit.expectedFp12)}`,
          });
        } else {
          const expectedLower = commit.expectedFp12.toLowerCase();
          const fpMatched = fpMatches.some((m) => m[1].toLowerCase() === expectedLower);
          if (!fpMatched) {
            const cited = fpMatches.map((m) => m[1]).join(", ");
            violations.push({
              code: "stale-or-forged-verified-by-trailer",
              file: sha.slice(0, 12) || "commit",
              detail: `commit ${sha.slice(0, 12)} (${JSON.stringify(subject)}) \`Verified-by\` fingerprint (${cited}) does not match reconstructed commit tree fp:${commit.expectedFp12}`,
            });
          }
        }
      }
    }
  }

  const allExempted = commits.length > 0 && exemptedCount === commits.length;
  return {
    ok: violations.length === 0,
    exempted: allExempted,
    exemptionReason: allExempted
      ? prIsDependabot
        ? "dependabot[bot] same-repo PR"
        : `github-actions[bot] scoped core bump (${headRef}, scripts/live-core/harness.mjs only)`
      : null,
    violations,
  };
}

// --- pure evaluation ------------------------------------------------------------

/**
 * Decide whether a change weakens the verification.
 * @param {{
 *   coverage: {base: string|null, head: string|null},
 *   bundle: {base: string|null, head: string|null},
 *   retries: {base: string|null, head: string|null},
 *   modifiedTests: Array<{path: string, base: string|null, head: string|null}>,
 *   deletedTests: string[],
 *   machineryTouched: string[],
 *   hasOverrideLabel: boolean,
 * }} input
 * @returns {{ok: boolean, overridden: boolean, violations: Array<{code: string, file: string, detail: string}>}}
 */
export function evaluateGate(input) {
  const violations = [];

  // (a) coverage thresholds must not drop; the exclude list must not grow.
  const baseCov = parseCoverageThresholds(input.coverage?.base);
  const headCov = parseCoverageThresholds(input.coverage?.head);
  if (baseCov && !headCov) {
    // Removing the thresholds block (or any key) disables Vitest coverage
    // enforcement entirely — the exact weakening this gate exists to catch.
    violations.push({
      code: "coverage-threshold-lowered",
      file: "vite.config.ts",
      detail: "coverage thresholds block removed or no longer parseable",
    });
  } else if (baseCov && headCov) {
    for (const key of Object.keys(baseCov)) {
      if (headCov[key] < baseCov[key]) {
        violations.push({
          code: "coverage-threshold-lowered",
          file: "vite.config.ts",
          detail: `${key}: ${baseCov[key]} → ${headCov[key]}`,
        });
      }
    }
  }
  const baseIncl = parseCoverageInclude(input.coverage?.base);
  const headIncl = parseCoverageInclude(input.coverage?.head);
  if (baseIncl && baseIncl.length > 0) {
    if (!headIncl) {
      violations.push({
        code: "coverage-include-shrunk",
        file: "vite.config.ts",
        detail: "coverage include array removed or no longer parseable",
      });
    } else {
      const headSet = new Set(headIncl);
      const removed = baseIncl.filter((entry) => !headSet.has(entry));
      if (removed.length > 0) {
        violations.push({
          code: "coverage-include-shrunk",
          file: "vite.config.ts",
          detail: `removed coverage include entries: ${removed.join(", ")}`,
        });
      }
    }
  }
  const baseExcl = parseCoverageExclude(input.coverage?.base);
  const headExcl = parseCoverageExclude(input.coverage?.head);
  if (baseExcl !== null && headExcl !== null) {
    const baseSet = new Set(baseExcl);
    const added = headExcl.filter((entry) => !baseSet.has(entry));
    if (headExcl.length > baseExcl.length || added.length > 0) {
      violations.push({
        code: "coverage-exclude-grown",
        file: "vite.config.ts",
        detail:
          added.length > 0
            ? `added or widened coverage exclude entries: ${added.join(", ")}`
            : `coverage exclude entries: ${baseExcl.length} → ${headExcl.length}`,
      });
    }
  }

  // (a2) package.json `scripts.verify` must keep all existing steps in leading order
  // (preventing `exit 0 && ...` short-circuit prefixes), and every sibling gate
  // script it delegates to (plus check:bundle / check:gate) must not be altered.
  const baseVerify = parseVerifySteps(input.pkg?.base);
  const headVerify = parseVerifySteps(input.pkg?.head);
  if (baseVerify && baseVerify.length > 0) {
    if (!headVerify) {
      violations.push({
        code: "verify-script-weakened",
        file: "package.json",
        detail: "scripts.verify removed or no longer parseable",
      });
    } else {
      const prefixMatches =
        headVerify.length >= baseVerify.length &&
        baseVerify.every((step, i) => headVerify[i] === step);
      if (!prefixMatches) {
        violations.push({
          code: "verify-script-weakened",
          file: "package.json",
          detail: "scripts.verify modified, reordered, prefixed, or dropped existing steps",
        });
      }
      const baseScripts = parsePackageScripts(input.pkg?.base);
      const headScripts = parsePackageScripts(input.pkg?.head);
      if (baseScripts && headScripts) {
        const guardedNames = new Set(["check:bundle", "check:gate"]);
        for (const step of baseVerify) {
          const m = step.match(/^npm\s+run\s+([^\s]+)$/);
          if (m) guardedNames.add(m[1]);
        }
        const changed = [...guardedNames].filter(
          (name) => name in baseScripts && headScripts[name] !== baseScripts[name],
        );
        if (changed.length > 0) {
          violations.push({
            code: "verify-script-weakened",
            file: "package.json",
            detail: `gate sub-scripts modified: ${changed.join(", ")}`,
          });
        }
      }
    }
  }

  // (b) bundle budgets must not rise.
  const baseBudget = parseBundleBudgets(input.bundle?.base);
  const headBudget = parseBundleBudgets(input.bundle?.head);
  if (baseBudget && !headBudget) {
    violations.push({
      code: "bundle-budget-raised",
      file: "scripts/check-bundle.mjs",
      detail: "bundle budget block removed or no longer parseable",
    });
  } else if (baseBudget && headBudget) {
    for (const key of Object.keys(baseBudget)) {
      if (headBudget[key] > baseBudget[key]) {
        violations.push({
          code: "bundle-budget-raised",
          file: "scripts/check-bundle.mjs",
          detail: `${key}: ${baseBudget[key]} → ${headBudget[key]}`,
        });
      }
    }
  }

  // (c) e2e retries must not rise (a higher retry count masks new flakes).
  const baseRetries = parsePlaywrightCiRetries(input.retries?.base);
  const headRetries = parsePlaywrightCiRetries(input.retries?.head);
  if (baseRetries !== null && headRetries !== null && headRetries > baseRetries) {
    violations.push({
      code: "e2e-retries-raised",
      file: "playwright.config.ts",
      detail: `CI retries: ${baseRetries} → ${headRetries}`,
    });
  }

  // (d) tests must not be deleted, disabled, or stripped of assertions.
  for (const path of input.deletedTests || []) {
    violations.push({ code: "test-file-deleted", file: path, detail: "test file removed" });
  }
  for (const t of input.modifiedTests || []) {
    const headScan = scanSkipMarkersDetailed(t.head);
    if (t.base == null) {
      if (headScan.onlyCount > 0) {
        violations.push({
          code: "test-skip-added",
          file: t.path,
          detail: "a `.only` marker was added in a new test file",
        });
      } else if (headScan.unannotatedSkipCount > 0) {
        violations.push({
          code: "test-skip-added",
          file: t.path,
          detail:
            "an unannotated skip/todo marker was added in a new test file (annotate with `// verify: allow-skip - <reason>` if intentional)",
        });
      }
      continue;
    }
    const baseScan = scanSkipMarkersDetailed(t.base);
    const baseTotalSkips = baseScan.unannotatedSkipCount + baseScan.annotatedSkipCount;
    const headTotalSkips = headScan.unannotatedSkipCount + headScan.annotatedSkipCount;
    if (
      headScan.onlyCount > baseScan.onlyCount ||
      headScan.unannotatedSkipCount > baseScan.unannotatedSkipCount ||
      headTotalSkips > baseTotalSkips
    ) {
      violations.push({
        code: "test-skip-added",
        file: t.path,
        detail: "a skip/only/todo marker was added",
      });
    }
    if (countAssertions(t.head) < countAssertions(t.base)) {
      violations.push({
        code: "test-assertions-removed",
        file: t.path,
        detail: `expect() calls: ${countAssertions(t.base)} → ${countAssertions(t.head)}`,
      });
    }
  }

  // (e) the gate machinery itself must not be edited (direction is undefinable here).
  for (const path of input.machineryTouched || []) {
    violations.push({
      code: "gate-machinery-modified",
      file: path,
      detail: "gate/CI machinery changed",
    });
  }

  // (f) `.harness/verify/checks.json` must not drop base checks or narrow their `when` globs.
  const baseChecks = parseVerifyChecksConfig(input.checks?.base);
  if (baseChecks) {
    const headChecks = parseVerifyChecksConfig(input.checks?.head);
    if (!headChecks) {
      violations.push({
        code: "verify-checks-weakened",
        file: ".harness/verify/checks.json",
        detail: "verify checks config removed or no longer valid",
      });
    } else {
      const headById = new Map(headChecks.map((c) => [c.id, new Set(c.when)]));
      for (const baseCheck of baseChecks) {
        const headWhen = headById.get(baseCheck.id);
        if (!headWhen) {
          violations.push({
            code: "verify-checks-weakened",
            file: ".harness/verify/checks.json",
            detail: `removed verify check: ${baseCheck.id}`,
          });
          continue;
        }
        const droppedGlobs = baseCheck.when.filter((g) => !headWhen.has(g));
        if (droppedGlobs.length > 0) {
          violations.push({
            code: "verify-checks-weakened",
            file: ".harness/verify/checks.json",
            detail: `removed when glob(s) from ${baseCheck.id}: ${droppedGlobs.join(", ")}`,
          });
        }
      }
    }
  }

  // (g) PR commits must carry a valid `Verified-by:` trailer (NOT overridable by `gate-change`).
  if (input.commitTrailers) {
    const trailerResult = evaluateCommitTrailers(input.commitTrailers);
    violations.push(...trailerResult.violations);
  }

  const nonOverridable = violations.filter((v) => NON_OVERRIDABLE_CODES.has(v.code));
  const overridable = violations.filter((v) => !NON_OVERRIDABLE_CODES.has(v.code));
  const overridden = overridable.length > 0 && !!input.hasOverrideLabel;
  return {
    ok: nonOverridable.length === 0 && (overridable.length === 0 || overridden),
    overridden,
    violations,
  };
}

// --- git plumbing (CLI only) ----------------------------------------------------

const TEST_FILE_RE = /\.(test|spec)\.(ts|tsx|mjs|js)$/;

function git(args) {
  return execFileSync("git", args, { encoding: "utf8" });
}

/** Decode the NUL-delimited batch protocol using byte lengths, including UTF-8. */
export function parseGitBatchSources(output, keys) {
  const sources = new Map();
  let offset = 0;
  for (const key of keys) {
    const end = output.indexOf(0, offset);
    if (end < offset) throw new Error("Truncated Git batch header: " + key);
    const header = output.subarray(offset, end).toString("utf8");
    offset = end + 1;
    if (header === key + " missing") {
      sources.set(key, null);
      continue;
    }
    const match = header.match(/^[a-f0-9]+ blob (\d+)$/);
    if (!match) throw new Error("Unexpected Git batch response: " + header);
    const length = Number(match[1]);
    if (!Number.isSafeInteger(length) || output[offset + length] !== 0)
      throw new Error("Truncated Git batch body: " + key);
    sources.set(key, output.subarray(offset, offset + length).toString("utf8"));
    offset += length + 1;
  }
  if (offset !== output.length) throw new Error("Unexpected trailing Git batch output");
  return sources;
}

function readSourcesAtRefs(keys) {
  const unique = [...new Set(keys)];
  // One process replaces per-file git show calls. Failures propagate; only an
  // explicit missing-object response means the file does not exist at this ref.
  const output = execFileSync("git", ["cat-file", "--batch", "-Z"], {
    input: Buffer.from(unique.join("\0") + "\0"),
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  });
  return parseGitBatchSources(output, unique);
}

// Keep only the direct object properties. Coverage excludes affect the
// denominator, not test discovery; quoted glob braces must remain untouched.
function directConfigProperties(block) {
  if (!block) return null;
  let depth = 0;
  let quote = null;
  let result = "";
  for (let index = 0; index < block.length; index += 1) {
    const char = block[index];
    if (quote) {
      if (depth <= 1) result += char;
      if (char === "\\") {
        if (depth <= 1) result += block[index + 1] ?? "";
        index += 1;
      } else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char.charCodeAt(0) === 96) {
      quote = char;
    } else if (char === "/" && block[index + 1] === "/") {
      const end = block.indexOf("\n", index + 2);
      index = end < 0 ? block.length : end;
      if (depth <= 1) result += "\n";
      continue;
    } else if (char === "/" && block[index + 1] === "*") {
      const end = block.indexOf("*/", index + 2);
      index = end < 0 ? block.length : end + 1;
      if (depth <= 1) result += " ";
      continue;
    } else if (char === "{") {
      depth += 1;
      if (depth === 2) result += "{}";
    } else if (char === "}") {
      depth -= 1;
      if (depth >= 1) continue;
    }
    if (depth <= 1) result += char;
  }
  return result;
}

// Read configuration literals without executing repository code inside the gate.
// Unknown expressions fail closed rather than treating every branch as discovery.
function configTokens(src) {
  const tokens = [];
  for (let i = 0; i < src.length;) {
    if (/\s/.test(src[i])) {
      i++;
      continue;
    }
    if (src.startsWith("//", i)) {
      const end = src.indexOf("\n", i);
      i = end < 0 ? src.length : end;
      continue;
    }
    if (src.startsWith("/*", i)) {
      const end = src.indexOf("*/", i + 2);
      if (end < 0) throw new Error("Unclosed config comment");
      i = end + 2;
      continue;
    }
    const start = i;
    const quote = src[i];
    if (quote === '"' || quote === "'" || quote === "`") {
      i++;
      while (i < src.length && src[i] !== quote) {
        if (src[i] === "\\") i++;
        i++;
      }
      if (i === src.length) throw new Error("Unclosed config string");
      i++;
    } else if (quote === "/") {
      i++;
      let inClass = false;
      while (i < src.length) {
        if (src[i] === "\\") {
          i += 2;
          continue;
        }
        if (src[i] === "[") inClass = true;
        else if (src[i] === "]") inClass = false;
        else if (src[i] === "/" && !inClass) break;
        i++;
      }
      if (i === src.length) throw new Error("Unsupported config expression");
      i++;
      while (/[a-z]/i.test(src[i] ?? "") && i < src.length) i++;
    } else {
      const identifier = src.slice(i).match(/^[\w$]+/);
      i += identifier ? identifier[0].length : 1;
    }
    tokens.push(src.slice(start, i));
  }
  return tokens;
}

function splitConfigTokens(tokens, separator) {
  const parts = [[]];
  let depth = 0;
  for (const token of tokens) {
    if (["{", "[", "("].includes(token)) depth++;
    if (["}", "]", ")"].includes(token)) depth--;
    if (depth === 0 && token === separator) parts.push([]);
    else parts.at(-1).push(token);
  }
  return parts;
}

function defaultCondition(tokens, allTokens, seen = new Set()) {
  const expression = tokens.join("");
  if (expression === "true") return true;
  if (expression === "false") return false;
  const env = expression.match(/^(!{0,2})process\.env\.([\w]+)$/);
  // The gate models the ordinary CI suite, with opt-in live variables unset.
  if (env) {
    const value =
      env[2] === "CI"
        ? true
        : ["PLAYWRIGHT_LIVE", "LIVE_WEB_TOOLS"].includes(env[2])
          ? false
          : undefined;
    if (value === undefined) throw new Error("Unsupported discovery condition: " + expression);
    return env[1] === "!" ? !value : value;
  }
  if (tokens.length === 1 && /^[\w$]+$/.test(expression) && !seen.has(expression)) {
    const index = allTokens.findIndex(
      (token, i) =>
        token === expression && allTokens[i - 1] === "const" && allTokens[i + 1] === "=",
    );
    const end = allTokens.indexOf(";", index + 2);
    if (index >= 0 && end > index)
      return defaultCondition(
        allTokens.slice(index + 2, end),
        allTokens,
        new Set([...seen, expression]),
      );
  }
  throw new Error("Unsupported discovery condition: " + expression);
}

function configLiteral(tokens, allTokens) {
  const conditional = splitConfigTokens(tokens, "?");
  if (conditional.length === 2) {
    const branches = splitConfigTokens(conditional[1], ":");
    if (branches.length === 2)
      return configLiteral(
        branches[defaultCondition(conditional[0], allTokens) ? 0 : 1],
        allTokens,
      );
  }
  if (tokens[0] === "[" && tokens.at(-1) === "]")
    return splitConfigTokens(tokens.slice(1, -1), ",")
      .filter((part) => part.length)
      .map((part) => configLiteral(part, allTokens));
  if (tokens.length === 1) {
    const value = tokens[0];
    if (value === "undefined") return undefined;
    if (value.startsWith('"')) return JSON.parse(value);
    if (value.startsWith("'") && !value.includes("\\")) return value.slice(1, -1);
    if (value.startsWith("/")) {
      const end = value.lastIndexOf("/");
      return new RegExp(value.slice(1, end), value.slice(end + 1));
    }
  }
  throw new Error("Unsupported discovery value: " + tokens.join(" "));
}

function playwrightDiscovery(src) {
  if (!src) return null;
  const tokens = configTokens(src);
  const exported = tokens.findIndex(
    (token, i) => token === "export" && tokens[i + 1] === "default",
  );
  const open = tokens.indexOf("{", exported + 2);
  const prefix = tokens.slice(exported + 2, open).join("");
  if (exported < 0 || open < 0 || !["", "defineConfig("].includes(prefix))
    throw new Error("Unsupported Playwright config export");
  let end = open + 1,
    depth = 1;
  for (; end < tokens.length && depth; end++) {
    if (tokens[end] === "{") depth++;
    else if (tokens[end] === "}") depth--;
  }
  const exportEnd = prefix ? end + 1 : end;
  if (
    depth ||
    (prefix && tokens[end] !== ")") ||
    (tokens[exportEnd] !== undefined && tokens[exportEnd] !== ";")
  )
    throw new Error("Unsupported Playwright config export");
  const values = new Map();
  const consumeObject = (object) => {
    while (object[0] === "(" && object.at(-1) === ")") object = object.slice(1, -1);
    const conditional = splitConfigTokens(object, "?");
    if (conditional.length === 2) {
      const branches = splitConfigTokens(conditional[1], ":");
      if (branches.length === 2)
        return consumeObject(branches[defaultCondition(conditional[0], tokens) ? 0 : 1]);
    }
    if (object[0] !== "{" || object.at(-1) !== "}")
      throw new Error("Unsupported discovery object spread");
    for (const property of splitConfigTokens(object.slice(1, -1), ",")) {
      if (property.slice(0, 3).join("") === "...") {
        consumeObject(property.slice(3));
        continue;
      }
      if (property[0] === "[") throw new Error("Unsupported computed discovery property");
      if (["get", "set"].includes(property[0])) {
        const accessor =
          property[1]?.startsWith('"') || property[1]?.startsWith("'")
            ? configLiteral([property[1]], tokens)
            : property[1];
        if (["testDir", "testMatch", "testIgnore", "projects", "["].includes(accessor))
          throw new Error("Unsupported accessor discovery property: " + accessor);
      }
      const key =
        property[0]?.startsWith('"') || property[0]?.startsWith("'")
          ? configLiteral([property[0]], tokens)
          : property[0];
      if (["testDir", "testMatch", "testIgnore"].includes(key)) {
        if (property[1] !== ":")
          throw new Error("Unsupported shorthand discovery property: " + key);
        values.set(key, configLiteral(property.slice(2), tokens));
      }
      // Project-specific discovery needs explicit modelling, not an optimistic union.
      if (key === "projects") {
        if (
          property[1] !== ":" ||
          property[2] !== "[" ||
          property.at(-1) !== "]" ||
          property.some((token) =>
            /^(?:["']?)(?:testDir|testMatch|testIgnore)(?:["']?)$/.test(token),
          )
        )
          throw new Error("Unsupported project-specific test discovery");
        for (const project of splitConfigTokens(property.slice(3, -1), ",")) {
          if (!project.length) continue;
          if (
            project[0] !== "{" ||
            project.at(-1) !== "}" ||
            splitConfigTokens(project.slice(1, -1), ",").some(
              (field) => field[0] === "[" || field.slice(0, 3).join("") === "...",
            )
          )
            throw new Error("Unsupported project-specific test discovery");
        }
      }
    }
  };
  consumeObject(tokens.slice(open, end));
  const dir = values.get("testDir") ?? ".";
  if (typeof dir !== "string") throw new Error("Unsupported testDir");
  const patterns = (key, fallback) => {
    const value = values.get(key) ?? fallback;
    const result = Array.isArray(value) ? value : [value];
    if (result.some((pattern) => typeof pattern !== "string" && !(pattern instanceof RegExp)))
      throw new Error("Unsupported " + key);
    return result;
  };
  return {
    dir: posix.normalize(dir).replace(/\/$/, ""),
    match: patterns("testMatch", [
      "**/*.{spec,test}.{js,jsx,ts,tsx,mjs,cjs,mts,cts,mjsx,cjsx,mtsx,ctsx}",
    ]),
    ignore: patterns("testIgnore", []),
  };
}

function matchesPlaywrightPattern(path, pattern) {
  if (pattern instanceof RegExp) {
    pattern.lastIndex = 0;
    return pattern.test(posix.resolve("/", path));
  }
  const glob = pattern.startsWith("**/") ? pattern : "**/" + pattern;
  // Playwright uses minimatch with dot:true. Prefix each single segment with a
  // literal so Node's dot-file exclusion cannot apply, while handling globstar
  // separately (including hidden directories). Keep matching dependency-free.
  const parts = path.toLowerCase().split("/");
  const patterns = glob.toLowerCase().split("/");
  let braces = 0;
  for (const part of patterns) {
    for (const char of part) {
      if (char === "{") braces++;
      else if (char === "}") braces--;
    }
    if (braces !== 0) throw new Error("Unsupported discovery glob with cross-directory braces");
  }
  const cache = new Map();
  const match = (fileAt, patternAt) => {
    const key = fileAt + ":" + patternAt;
    if (cache.has(key)) return cache.get(key);
    const result =
      patternAt === patterns.length
        ? fileAt === parts.length
        : patterns[patternAt] === "**"
          ? match(fileAt, patternAt + 1) || (fileAt < parts.length && match(fileAt + 1, patternAt))
          : fileAt < parts.length &&
            posix.matchesGlob("gate" + parts[fileAt], "gate" + patterns[patternAt]) &&
            match(fileAt + 1, patternAt + 1);
    cache.set(key, result);
    return result;
  };
  return match(0, 0);
}

function isDiscoveredTest(path, vite, playwright) {
  const block = directConfigProperties(extractBlock(vite, "test:"));
  const patterns = (key) => {
    const value = block?.match(new RegExp("\\b" + key + ":\\s*\\[([\\s\\S]*?)\\]"));
    return value
      ? (value[1].match(/['"][^'"]*['"]/g) ?? []).map((entry) => entry.slice(1, -1))
      : null;
  };
  const defaults = ["**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}"];
  const unit =
    (patterns("include") ?? defaults).some((pattern) => posix.matchesGlob(path, pattern)) &&
    !(patterns("exclude") ?? ["**/node_modules/**", "**/.git/**"]).some((pattern) =>
      posix.matchesGlob(path, pattern),
    );
  const discovery = playwrightDiscovery(playwright);
  const relativeBrowserPath =
    discovery?.dir === "." ? path : path.slice((discovery?.dir.length ?? 0) + 1);
  const browser =
    !!discovery &&
    (discovery.dir === "." || path.startsWith(discovery.dir + "/")) &&
    !relativeBrowserPath.split("/").slice(0, -1).includes("node_modules") &&
    discovery.match.some((pattern) => matchesPlaywrightPattern(path, pattern)) &&
    !discovery.ignore.some((pattern) => matchesPlaywrightPattern(path, pattern));
  return unit || browser;
}

function readWorktreeFile(repoRoot, relPath) {
  try {
    const full = join(repoRoot, relPath);
    const st = lstatSync(full);
    if (!st.isFile()) return null;
    return readFileSync(full, "utf8");
  } catch {
    return null;
  }
}

function resolveTrailerTip() {
  const prHeadSha = (process.env.PR_HEAD_SHA || "").trim();
  if (prHeadSha) return prHeadSha;
  return "HEAD";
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

/**
 * Pair unstaged test deletions (`D`) with untracked/added test files (`A`)
 * using exact content match or >=50% normalized line overlap (greedy 1-to-1).
 */
export function pairUnstagedTestMoves(changes, readBase, readHead) {
  const deletedIdx = [];
  const addedIdx = [];
  for (let i = 0; i < changes.length; i += 1) {
    const c = changes[i];
    if (c.renamed || !TEST_FILE_RE.test(c.path)) continue;
    if (c.status.startsWith("D")) deletedIdx.push(i);
    else if (c.status === "A") addedIdx.push(i);
  }
  if (deletedIdx.length === 0 || addedIdx.length === 0) return changes;

  const baseContents = new Map();
  for (const di of deletedIdx) {
    baseContents.set(di, readBase(changes[di].path));
  }
  const headContents = new Map();
  for (const ai of addedIdx) {
    headContents.set(ai, readHead(changes[ai].path));
  }

  const candidates = [];
  for (const di of deletedIdx) {
    const baseSrc = baseContents.get(di);
    if (baseSrc === null || baseSrc === undefined) continue;
    for (const ai of addedIdx) {
      const headSrc = headContents.get(ai);
      if (headSrc === null || headSrc === undefined) continue;
      const score = normalizedLineOverlapScore(baseSrc, headSrc);
      if (score >= 0.5) {
        candidates.push({
          di,
          ai,
          score,
          oldPath: changes[di].path,
          newPath: changes[ai].path,
        });
      }
    }
  }
  if (candidates.length === 0) return changes;

  candidates.sort(
    (a, b) =>
      b.score - a.score || a.oldPath.localeCompare(b.oldPath) || a.newPath.localeCompare(b.newPath),
  );

  const matchedDel = new Set();
  const matchedAdd = new Set();
  const pairedRenames = [];
  for (const cand of candidates) {
    if (matchedDel.has(cand.di) || matchedAdd.has(cand.ai)) continue;
    matchedDel.add(cand.di);
    matchedAdd.add(cand.ai);
    pairedRenames.push({
      status: "R100",
      source: cand.oldPath,
      path: cand.newPath,
      renamed: true,
    });
  }
  if (pairedRenames.length === 0) return changes;

  const out = [];
  for (let i = 0; i < changes.length; i += 1) {
    if (matchedDel.has(i) || matchedAdd.has(i)) continue;
    out.push(changes[i]);
  }
  out.push(...pairedRenames);
  return out;
}

function main() {
  const baseRef = process.env.GATE_BASE_REF || "origin/main";
  const hasOverrideLabel = process.env.GATE_HAS_OVERRIDE === "true";
  const checkWorktree = process.env.GATE_CHECK_WORKTREE === "true";
  const repoRoot = checkWorktree
    ? realpathSync.native(git(["rev-parse", "--show-toplevel"]).trim())
    : null;

  const mergeBase = git(["merge-base", baseRef, "HEAD"]).trim();
  const nameStatus = checkWorktree
    ? git(["diff", "--name-status", "-z", mergeBase])
    : git(["diff", "--name-status", "-z", `${baseRef}...HEAD`]);
  let changes = [];
  // NUL-separated records preserve spaces and provide both paths for renames.
  const fields = nameStatus.split("\0");
  for (let i = 0; i < fields.length && fields[i]; i += 1) {
    const status = fields[i];
    const source = fields[++i];
    const renamed = status.startsWith("R");
    const path = renamed || status.startsWith("C") ? fields[++i] : source;
    if (!source || !path) throw new Error("Incomplete Git name-status record");
    changes.push({ status, source, path, renamed });
  }
  if (checkWorktree) {
    const trackedPaths = new Set(changes.map((c) => c.path));
    const untracked = git(["ls-files", "--others", "--exclude-standard", "-z"]);
    for (const entry of untracked.split("\0")) {
      if (
        !entry ||
        entry === ".verify" ||
        entry.startsWith(".verify/") ||
        entry === ".loop-log.jsonl" ||
        trackedPaths.has(entry)
      ) {
        continue;
      }
      changes.push({ status: "A", source: entry, path: entry, renamed: false });
    }
    const deletedTestKeys = changes
      .filter((c) => !c.renamed && c.status.startsWith("D") && TEST_FILE_RE.test(c.path))
      .map((c) => mergeBase + ":" + c.path);
    const hasAddedTests = changes.some(
      (c) => !c.renamed && c.status === "A" && TEST_FILE_RE.test(c.path),
    );
    if (deletedTestKeys.length > 0 && hasAddedTests) {
      const deletedBaseSources = readSourcesAtRefs(deletedTestKeys);
      changes = pairUnstagedTestMoves(
        changes,
        (rel) => deletedBaseSources.get(mergeBase + ":" + rel) ?? null,
        (rel) => readWorktreeFile(repoRoot, rel),
      );
    }
  }

  const configPaths = [
    "vite.config.ts",
    "playwright.config.ts",
    "scripts/check-bundle.mjs",
    "package.json",
    ".harness/verify/checks.json",
  ];
  const keys = configPaths.flatMap((path) =>
    checkWorktree ? [mergeBase + ":" + path] : [mergeBase + ":" + path, "HEAD:" + path],
  );
  for (const { status, source, path, renamed } of changes) {
    if (
      (renamed && TEST_FILE_RE.test(source)) ||
      (status.startsWith("M") && TEST_FILE_RE.test(path))
    ) {
      keys.push(mergeBase + ":" + source);
      if (!checkWorktree) keys.push("HEAD:" + path);
    } else if (
      (renamed && !TEST_FILE_RE.test(source) && TEST_FILE_RE.test(path)) ||
      ((status.startsWith("A") || status.startsWith("C")) && TEST_FILE_RE.test(path))
    ) {
      if (!checkWorktree) keys.push("HEAD:" + path);
    }
  }
  const sources = readSourcesAtRefs(keys);
  const showAtRef = (ref, path) => {
    const key = ref + ":" + path;
    if (!sources.has(key)) throw new Error("Git source was not requested: " + key);
    return sources.get(key);
  };
  const readHead = (path) =>
    checkWorktree ? readWorktreeFile(repoRoot, path) : showAtRef("HEAD", path);

  const baseVite = showAtRef(mergeBase, "vite.config.ts");
  const headVite = readHead("vite.config.ts");
  const basePlaywright = showAtRef(mergeBase, "playwright.config.ts");
  const headPlaywright = readHead("playwright.config.ts");
  const deletedTests = [];
  const modifiedTestPaths = [];
  const machineryTouched = [];
  for (const { status, source, path, renamed } of changes) {
    for (const touched of new Set([source, path]))
      if (isMachineryPath(touched)) machineryTouched.push(touched);
    if (renamed && TEST_FILE_RE.test(source)) {
      const lostDiscovery =
        isDiscoveredTest(source, baseVite, basePlaywright) &&
        !isDiscoveredTest(path, headVite, headPlaywright);
      if (!TEST_FILE_RE.test(path) || lostDiscovery) deletedTests.push(source);
      else modifiedTestPaths.push({ path, basePath: source });
    } else if (renamed && !TEST_FILE_RE.test(source) && TEST_FILE_RE.test(path)) {
      modifiedTestPaths.push({ path, basePath: null });
    } else if (TEST_FILE_RE.test(path)) {
      if (status.startsWith("D")) deletedTests.push(path);
      else if (status.startsWith("M")) modifiedTestPaths.push({ path, basePath: path });
      else if (status.startsWith("A") || status.startsWith("C"))
        modifiedTestPaths.push({ path, basePath: null });
    }
  }

  const pair = (path, basePath = path) => ({
    base: basePath === null ? null : showAtRef(mergeBase, basePath),
    head: readHead(path),
  });
  const modifiedTests = modifiedTestPaths.map(({ path, basePath }) => ({
    path,
    ...pair(path, basePath),
  }));

  const checkTrailers = process.env.GATE_CHECK_TRAILERS === "true";
  let commitTrailers;
  if (checkTrailers) {
    const trailerRoot =
      repoRoot || realpathSync.native(git(["rev-parse", "--show-toplevel"]).trim());
    const trailerTip = resolveTrailerTip();
    const revList = git(["rev-list", `${mergeBase}..${trailerTip}`]).trim();
    const shas = revList ? revList.split(/\r?\n/).filter(Boolean) : [];
    const commits = shas.map((sha) => {
      let isMerge;
      try {
        const parentLine = git(["rev-list", "--parents", "-n", "1", sha]).trim();
        const parts = parentLine ? parentLine.split(/\s+/) : [];
        isMerge = parts.length > 2;
      } catch {
        isMerge = false;
      }
      return {
        sha,
        message: git(["log", "-1", "--format=%B", sha]),
        authorName: git(["log", "-1", "--format=%an", sha]).trim(),
        authorEmail: git(["log", "-1", "--format=%ae", sha]).trim(),
        isMerge,
        expectedFp12: isMerge ? null : computeCommitFp12(trailerRoot, sha),
      };
    });
    const changedPaths = [...new Set(changes.flatMap(({ source, path }) => [source, path]))];
    commitTrailers = {
      commits,
      prAuthor: process.env.PR_AUTHOR || "",
      headRef: process.env.PR_HEAD_REF || "",
      headRepo: process.env.PR_HEAD_REPO || "",
      baseRepo: process.env.PR_BASE_REPO || "",
      changedPaths,
    };
  }

  const result = evaluateGate({
    coverage: pair("vite.config.ts"),
    pkg: pair("package.json"),
    bundle: pair("scripts/check-bundle.mjs"),
    retries: pair("playwright.config.ts"),
    checks: pair(".harness/verify/checks.json"),
    modifiedTests,
    deletedTests,
    machineryTouched,
    hasOverrideLabel,
    commitTrailers,
  });

  if (result.violations.length === 0) {
    console.log("✓ Gate integrity: no verification weakened.");
    process.exit(0);
  }

  const lines = result.violations.map((v) => `  ✖ [${v.code}] ${v.file} — ${v.detail}`);
  if (result.ok && result.overridden) {
    console.log(
      "⚠ Gate integrity: the following weakenings were ALLOWED by the `gate-change` label:",
    );
    console.log(lines.join("\n"));
    console.log("\nProceeding (override present). This is recorded for audit.");
    process.exit(0);
  }

  const nonOverridable = result.violations.filter((v) => NON_OVERRIDABLE_CODES.has(v.code));
  const overridable = result.violations.filter((v) => !NON_OVERRIDABLE_CODES.has(v.code));
  console.error("✖ Gate integrity FAILED — the verification itself was weakened:");
  console.error(lines.join("\n"));
  if (nonOverridable.length > 0) {
    console.error(
      "\nNote: missing, stale/forged, or unverifiable `Verified-by:` commit trailers CANNOT be overridden by the `gate-change` label.",
    );
  }
  if (overridable.length > 0 && !hasOverrideLabel) {
    console.error(
      "\nFix the code so the existing checks pass, instead of weakening them. If the change is a" +
        "\ndeliberate, reviewed decision, a maintainer can add the `gate-change` label to the PR.",
    );
  }
  process.exit(1);
}

function isInvokedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return (
      pathToFileURL(realpathSync(process.argv[1])).href ===
      pathToFileURL(realpathSync(fileURLToPath(import.meta.url))).href
    );
  } catch {
    return false;
  }
}
if (isInvokedDirectly()) main();
