---
trigger: glob
globs: "**/packages/web-ui/src/reader/**,**/packages/web-client/src/document/**,**/src/pages/WikiPage.tsx,**/src/pages/WisdomPage.tsx,**/docs/adr/0002-source-inline-references.md"
---

# Markdown reader (`packages/web-ui/src/reader/MarkdownView.tsx`)

Ref: `docs/adr/0002-source-inline-references.md`.

- **Sanitization & scientific HTML (Tier-L)**:
  - Support pipe tables, sanitized raw HTML table subset, safe `<details>/<summary>`, KaTeX math, strict Mermaid, image embeds, and chart blocks (`<details><summary>bar|line|scatter|heatmap</summary>`).
  - Inline `sup`/`sub`: allow only single-line, attribute-free, non-nested pairs (multiline, unclosed, or nested raw tags stay literal); strip accepted tags from heading outline text/ids; keep code literal.
  - Table cells: allow attribute-free `sup`/`sub`/`i`/`em`/`b`/`strong` (strip all attributes on them), unwrapping unsupported tags while preserving text.
  - Never allow arbitrary HTML, `<script>`, event attributes, or inline `style` into live DOM.
- **Assets & authenticated images**:
  - Resolve `![alt](path)` and `![[path]]` via `PageReadResult.assets[]` (`original_paths` or SHA-256 segment; retry standard links with `decodeURIComponent` for CJK) via Settings-owned `GET /v1/assets/{asset_id}`.
  - Hydrate via authenticated `fetch` + `URL.createObjectURL` when token active; render `.md-broken-image` if missing (collapse `![]()`); pass `http(s)://` and `data:` through with `.markdown-image`.
- **Charts & source inline refs**:
  - Lazy-import Apache ECharts per module (`"dark"` in dark mode); fall back to `<details>` source pipe table (`data-chart-spec`) on load/spec/render failure.
  - Source Read tabs only: run `injectInlineRefs` (`packages/web-client/src/document/source-inline-refs.ts`) to link first mentions of back-referencing K-page titles; keep raw `page.body` on Source tab.
