---
trigger: glob
globs: "**/src/pages/ImportPage.tsx,**/src/pages/import/**,**/src/state/import-pipeline.ts,**/packages/web-server/src/web/**,**/packages/web-client/src/core/import-safety.ts,**/packages/web-client/src/core/client.ts,**/packages/web-client/src/import/**,**/packages/web-client/src/convert/**,**/packages/web-client/src/translate/**,**/packages/web-ui/src/hooks/useBilingualReader.ts,**/packages/web-ui/src/hooks/usePreviewTranslation.ts,**/docs/adr/0003-bilingual-reading.md,**/docs/adr/0004-source-import-normalization.md"
---

# Import pipeline (`#import`) and `/web/*` detached jobs

Refs: `docs/adr/0003-bilingual-reading.md`, `docs/adr/0004-source-import-normalization.md`, `docs/core-contract.md#import`.

- **Sidecar `/web/*` & wire shapes**:
  - `/web/*` (`packages/web-server/src/web/`, `webApiPlugin()`) hosts browser helpers never calling `dikw-core` (keep new conversion/OCR helpers here, not `/agent/*`), detached in `JobStore` (16-job cap).
  - **MinerU (`DIKW_WEB_MINERU_API_KEY`)**: `GET /web/mineru/health` → `{ enabled }`; `POST /web/mineru/convert?inputSha=<hex>&originalFilename=<name>` (multipart; `503 mineru_disabled`) → `202 { jobId }`.
  - **MinerU jobs**: `GET /web/mineru/jobs/{id}` (status); `GET /web/mineru/jobs/{id}/result` (retry-safe `tar.gz`); `POST /web/mineru/jobs/{id}/cancel`.
  - **Translate** (`DIKW_AGENT_API_KEY`/`_BASE_URL`/`_MODEL`, `DIKW_WEB_TRANSLATOR_MAX_TOKENS`): `GET /web/translate/health` → `{ enabled }`; `POST /web/translate/submit` (`{ blocks, targetLang }`, ≤ 4 MB / 2000 blocks; `503 translate_disabled`) → `202 { jobId }`.
  - **Translate jobs**: `GET /web/translate/jobs/{id}` (`progress: { done, total, blocks }`); `GET /web/translate/jobs/{id}/result` → `{ blocks: [{ i, tr }] }`; `POST /web/translate/jobs/{id}/cancel`.
- **`#import` (`ImportPage`)**:
  - File-only multi-select (filters unsupported types; PDF/Office if MinerU enabled). Failed rows offer **Retry**/**Skip**; bundle once all rows resolve with ≥ 1 success.
  - Bundle `.md` + assets (`tar.gz` + manifest) for `POST /v1/import`, then **ingest only** (`synth`/`lint` live in `#tasks`; Core locks imports during synth).
  - Polling resumes via `sessionStorage["dikw-web.importPipeline"]`; conversion/upload non-resumable (`dikw-mineru-cache` IDB sweeps > 7d via `requestIdleCallback`).
- **Normalization & preflight**:
  - Unicode-kebab keeping CJK (`< 32` code points incl. `.md`, `≤ 100` UTF-8 bytes; MinerU `<kebab-stem>/<kebab-stem>.md`, never `<stem>-<sha12>/`; MinerU collisions → `duplicate_path`, plain `.md` → `-2`/`-3`).
  - **Flat** deterministic frontmatter (`original_filename`, `converter: mineru`; never `title`, timestamps, `original_sha256`, nested objects, or clobbering author keys). `DikwClient.importBundle` preflights collisions, warns on duplicate hashes.
- **Translation reliability**:
  - Stream MiniMax batches (`splitIntoBatches`) via `BLOCK_SEP` **delimiter** protocol (never JSON — breaks LaTeX/quotes); retries in `translatorClient.ts`.
  - Halve count mismatches to singletons; `repairBlocks` re-asks untranslated (≥ 6 EN words, no CJK), verbatim-echoed, or `> 2×` oversized (> 60 chars) blocks once, else source fallback.
  - `repinWikilinks` preserves `[[target|label]]` targets by order; bump `TRANSLATE_VERSION` (`dikw-translate-cache`, 7d TTL) on logic changes.
