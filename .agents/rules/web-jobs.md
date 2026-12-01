---
trigger: glob
globs: "**/src/pages/ImportPage.tsx,**/src/pages/import/**,**/src/state/import-pipeline.ts,**/packages/web-server/src/web/**,**/packages/web-client/src/core/import-safety.ts,**/packages/web-client/src/core/client.ts,**/packages/web-client/src/import/**,**/packages/web-client/src/convert/**,**/packages/web-client/src/translate/**,**/packages/web-ui/src/hooks/useBilingualReader.ts,**/packages/web-ui/src/hooks/usePreviewTranslation.ts,**/docs/adr/0003-bilingual-reading.md,**/docs/adr/0004-source-import-normalization.md"
---

# Import pipeline (`#import`) and `/web/*` detached jobs

Refs: `docs/adr/0003-bilingual-reading.md`, `docs/adr/0004-source-import-normalization.md`, `docs/core-contract.md#import`.

- **Sidecar `/web/*` & wire shapes**:
  - `/web/*` (`packages/web-server/src/web/`, `webApiPlugin()`): browser helpers never calling `dikw-core` (keep conversion/OCR here, not `/agent/*`), detached in `JobStore` (cap: 16 live `pending`/`running` jobs across families/owners; terminal records excluded).
  - **MinerU** (`DIKW_WEB_MINERU_API_KEY`): `GET /web/mineru/health` → `{ enabled, hasKey }`;
    `POST /web/mineru/convert?inputSha=<hex>[&originalFilename=<name>]` (multipart; optional `originalFilename` falls back to multipart filename; `503 mineru_disabled`) → `202 { jobId, status: "pending" }`.
  - **MinerU jobs** (`/web/mineru/jobs/{id}`): `GET` → `{ jobId, status, phase?, error? }`; `GET /result` (retry-safe `tar.gz`); `POST /cancel` → `{ jobId, ok: true }`.
  - **Translate** (`DIKW_AGENT_API_KEY`/`_BASE_URL`/`_MODEL`, `DIKW_WEB_TRANSLATOR_MAX_TOKENS`): `GET /web/translate/health` → `{ enabled }`;
    `POST /web/translate/submit` (`{ blocks, targetLang }`, ≤ 4 MB / 2000 blocks; `503 translate_disabled`) → `202 { jobId, status: "pending" }`.
  - **Translate jobs** (`/web/translate/jobs/{id}`): `GET` → `{ jobId, status, progress?: { done, total, blocks }, error? }`; `GET /result` → `{ blocks: [{ i, tr }] }`; `POST /cancel` → `{ jobId, ok: true }`.
- **`#import` (`ImportPage`)**:
  - Multi-select files (`.md`/images/`.pdf` always selectable; Office & standalone PDF conversion need MinerU). Failed rows offer **Retry**/**Skip**; bundle once all resolve with ≥ 1 success.
  - Bundle `.md` + assets (`tar.gz` + manifest) for `POST /v1/import` (skipped if preflight rejects all); run **ingest only** if `committed` non-empty (`synth`/`lint` in `#tasks`; Core locks imports during synth).
  - Polling resumes via `sessionStorage["dikw-web.importPipeline"]`: discards mismatched non-empty `coreUrl`, never retags saved state (OIDC saves `""`, so an OIDC→token switch in the same tab is not filtered).
  - Conversion and upload are non-resumable (`dikw-mineru-cache` IDB sweeps > 7d via `requestIdleCallback`).
- **Normalization & preflight**:
  - Unicode-kebab keeping CJK (`< 32` code points incl. `.md`, `≤ 100` UTF-8 B; MinerU `<kebab-stem>/<kebab-stem>.md`, no `<stem>-<sha12>/`; MinerU collision → `duplicate_path`, plain `.md` → `-2`/`-3`).
  - **Flat** deterministic injected frontmatter (`original_filename` always; `converter: mineru` only when converted, never plain `.md`; never inject `title`/timestamps/`original_sha256`/nesting or clobber author keys).
  - `DikwClient.importBundle` preflights source/attachment collisions and warns on duplicate body hashes.
- **Translation reliability**:
  - Stream MiniMax batches (`splitIntoBatches`) via `BLOCK_SEP` **delimiter** protocol (never JSON — breaks LaTeX/quotes); retries in `translatorClient.ts`.
  - Halve count mismatches to singletons (any target); for **Chinese targets only**, `repairBlocks` re-asks untranslated (≥ 6 EN words, no CJK) or `≥ 60`-char trimmed-source blocks that verbatim-echo source or expand `> 2×` once, falling back to source if still failing.
  - `repinWikilinks` preserves `[[target|label]]` targets by order; bump `TRANSLATE_VERSION` (`dikw-translate-cache`, 7d TTL) on logic changes.
