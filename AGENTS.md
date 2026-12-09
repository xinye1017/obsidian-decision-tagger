# Decision Tagger — Project Rules & Release Guide

## 1. Current State (`v1.5.5`)

- **Plugin ID / Name**: `decision-tagger` / `Decision Tagger`
- **Version / Min Obsidian**: `1.5.5` / `minAppVersion: "1.4.16"` (`isDesktopOnly: false`)
- **Plugin & Repo Descriptions**:
  - `manifest.json` & `package.json`: `"Automatically classify your notes with decision models."`
  - GitHub Repository: `"Automatically classify your notes in Obsidian with decision models."`
- **Core Modules & Capabilities**:
  - **Model Providers & Catalog** (`src/modelClient.ts`, `src/keyPool.ts`, `src/keyProbe.ts`): TypeSafe (`https://api.typesafe.ai/v1/systemone`, default `jev-latest`) and OpenRouter (`https://openrouter.ai/api/alpha/decisions`, default `respan/span-01-lite:free`); editable single-line Model ID combobox with virtualized dropdown, online decision-model catalog refresh (`fetchDecisionModels`), custom ID + `Enter` save, and connection/latency probing; multi-key pool rotation (up to 8 parallel workers, `429` cooldown, `401/402/403` isolation).
  - **Batch Classification** (`src/batchTagModal.ts`, `src/batchEngine.ts`, `src/scopePicker.ts`, `src/progressView.ts`): presentation-only modal (scope/tag selection, threshold popover, incremental review rendering, background notices) over a dependency-injected `BatchEngine` with the bounded read-prefetch pipeline, ≤8-worker concurrency, cancellation and per-note failure collection; folder/vault scope picker skipping hidden paths and templates; `cachedRead` context windowing; **scan first, apply later** (adds eligible tags only without overwriting existing tags); background scan with completion notice & reopen action. `isScannablePath`/`inBatchScope`/`countNotesByFolder`/`BatchScanEntry` stay exported from `batchTagModal.ts`.
  - **Single-Note Classification** (`src/tagSuggestModal.ts`): 1%-precision threshold slider, optional auto-start toggle, recommended vs. other decisions, one-click or per-tag frontmatter apply.
  - **Tag Library & Vault Sync** (`src/settings.ts`, `src/tagModal.ts`, `src/tagNotesModal.ts`, `src/deleteTagModal.ts`, `src/tagIndex.ts`, `src/tagPrompts.ts`, `src/tags.ts`, `src/frontmatter.ts`): vault tag import, cached tag counts `#tag (N)` & matching-notes browser, collapsible Advanced settings with language-aware auto-generated prompts and click-to-pin help popovers, vault-wide rename & confirmed delete (single-pass `stripInlineTags`), atomic `processFrontMatter` writes, debounced saves, and scroll restoration.
  - **UI Languages** (`src/i18n.ts`): Simplified Chinese (`zh`) and English (`en`).

---

## 2. Mandatory Pre-Commit & Pre-Push Verification

Before **any** commit or push to GitHub, run locally and verify all pass with zero failures:

1. `npm run check` — `tsc --noEmit` must exit `0`.
2. `npm test` — `node --test tests/core.test.mjs` must pass 100% (currently 90 tests, including redline guards for unsupported Obsidian APIs / standalone `row-gap`/`column-gap` and `zh`/`en` i18n key parity).
3. `npm run build` — `node esbuild.config.mjs production` rebuilds `main.js`; it copies `main.js`/`manifest.json`/`styles.css` into `<DECISION_TAGGER_VAULT_DIR>/.obsidian/plugins/decision-tagger/` only when the `DECISION_TAGGER_VAULT_DIR` environment variable is set and `CI` is unset (no vault path is hard-coded).
4. *(Optional visual check after UI edits)*: `obsidian vault="lixinye" plugin:reload id=decision-tagger` and `obsidian vault="lixinye" dev:errors`.

---

## 3. Version Bumping Rules

When bumping the plugin version to `X.Y.Z` (never use a `v` prefix):

1. Update **`manifest.json`**: `"version": "X.Y.Z"` (keep `"minAppVersion": "1.4.16"` unless new APIs require raising it).
2. Update **`package.json`**: `"version": "X.Y.Z"`.
3. Update **`versions.json`**: add `"X.Y.Z": "1.4.16"` matching `minAppVersion`.
4. Update **`RELEASE_NOTES.md`**: add a new `## vX.Y.Z（YYYY-MM-DD）` section at the top documenting only this version's changes.
5. Rebuild (`npm run build`) so tracked `main.js` stays in sync before committing.

---

## 4. Git & GitHub Push Rules

1. **Stage explicit files**: Never blindly run `git add -A`; keep local scratch/log/HTML files untracked. Always include rebuilt `main.js` and `styles.css` when source/style changes are committed.
2. **Branch before Tag**: Always `git push origin main` **before** pushing the version tag (`git tag -a X.Y.Z -m "X.Y.Z" && git push origin X.Y.Z`). Pushing a tag/release while `origin/main` still holds an old `manifest.json` causes Obsidian's scanner to fail with `No release matches your manifest version`.
3. **Never re-use a failed release version for Obsidian rescanning**: Obsidian's automated scanner watches **new** release events (`Publish a new release and it will be scanned automatically`). After fixing review issues, bump to a new patch version (e.g., `1.5.0` → `1.5.1`) rather than deleting and recreating the old tag.
4. **Docs synchronization**: Whenever user-facing settings, workflows, or test counts change, update `README.md`, `README_zh.md`, and `README_ja.md` consistently (only claim supported UI languages `zh` / `en` and verified test counts).

---

## 5. GitHub Release & Release Notes Rules

- **Tag & Title**: Exact version string without `v` (e.g., `1.5.2`), non-draft, marked `Latest`.
- **Required Release Assets**: `main.js`, `manifest.json`, `styles.css`.
- **Automated CI Release Workflow** (`.github/workflows/release.yml`):
  - Triggered automatically by pushing tag matching `[0-9]+.[0-9]+.[0-9]+`.
  - Runs `npm ci`, `npm run check`, `npm test`, `npm run build`, generates cryptographic build provenance via `actions/attest-build-provenance@v2` (`main.js`, `styles.css`, `manifest.json`), and creates/updates the GitHub Release cleanly (`--draft=false --latest`).
- **Release Notes Formatting**:
  - `RELEASE_NOTES.md` stores cumulative history (`## vX.Y.Z（YYYY-MM-DD）` newest first).
  - Each GitHub Release body must contain **only that release's `## vX.Y.Z` section** (extracted automatically by `.github/workflows/release.yml`; fall back to `--generate-notes` if missing). Never dump full historical `RELEASE_NOTES.md` into a single Release body.

---

## 6. Obsidian Community Plugin Review Guardrails

Avoid the recurring Errors, Warnings, and Recommendations flagged by Obsidian's automated reviewer:

### Errors (Blocking)
- **`obsidianmd/no-unsupported-api`** (*"Uses Obsidian APIs newer than the declared `minAppVersion`"*): Never call Obsidian APIs introduced after `1.4.16` (e.g., avoid `SliderComponent.setInstant()` [`1.6.6+`] — use DOM `sliderEl.addEventListener("input", ...)` instead; avoid `notice.messageEl` [`1.8.7+`]).
- **`No release matches your manifest version`**: Ensure `origin/main`'s `manifest.json` version matches a published, non-draft GitHub Release with exact `X.Y.Z` tag (no `v` prefix) and all 3 assets attached.

### Warnings
- **CSS `multicolumn` partial support**: Avoid standalone `column-gap` / `row-gap` in `styles.css`; use shorthand `gap: <row> <col>` instead.
- **Regex `no-useless-escape`**: Do not escape characters unnecessarily inside regex character classes (e.g., use `[...)]` instead of `[...\)]`).
- **`getSettingDefinitions()` (`1.13.0+`)**: Retaining imperative `display()` is intentional to preserve `minAppVersion: "1.4.16"` compatibility and custom controls (virtualized Model ID combobox, 2-column tag library grid).
- **Unexpected hover tooltips**: Obsidian renders any element's `aria-label` as a floating tooltip on hover; omit `aria-label` where hover tooltips are unwanted (e.g., threshold slider) or clear it temporarily while click-pinned help popovers are open.

### Recommendations
- **Deprecated `Notice.noticeEl`**: Do not use `notice.noticeEl` (deprecated) or `notice.messageEl` (`1.8.7+`). Build interactive notices using a `DocumentFragment` passed to `new Notice(fragment, duration)` (`@since 0.9.7`).
- **Unused variables**: Remove unused assignments (e.g., unused DOM element handles).
- **Missing artifact attestations**: Always publish releases through tag push to `.github/workflows/release.yml` so `main.js`, `styles.css`, and `manifest.json` carry GitHub build provenance attestations.
- **Behavior disclosures (`Vault Enumeration` / `Clipboard Access`)**: Keep vault scans user-triggered and skip hidden/template paths; keep clipboard access strictly gated behind explicit user clicks in the Batch Import panel.
