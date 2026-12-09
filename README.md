# Decision Tagger

Automatically classify your notes in Obsidian with decision models.

[English](README.md) · [简体中文](README_zh.md) · [日本語](README_ja.md) · [Releases](https://github.com/xinye1017/obsidian-decision-tagger/releases)

---

**Decision Tagger** evaluates your notes against customizable decision rules powered by System-1 decision models (such as Jev on TypeSafe or decision models on OpenRouter). It supports interactive single-note classification, folder-scoped or full-vault batch scanning with background execution, and multi-key concurrent acceleration.

---

## Key Features

- **Folder-Scoped & Vault-Wide Batch Classification**
  - **Target specific folders or the entire vault**: Classify your entire vault or drill down level by level to specific folders (e.g. `Inbox/`, `Projects/`, or `Readings/`).
  - **Interactive folder picker with note counts**: View real-time Markdown note counts at each directory level while automatically skipping hidden folders and template directories.
  - **Choose tags & view layout**: Pick which tags to evaluate per run via clickable cards showing live vault counts, and switch between list, 2-column, or 3-column (default) views; click the unframed threshold in the header to fine-tune at 1% precision.
  - **Review diff & per-note approval**: Unchanged notes are hidden automatically; only notes with tag additions or removals appear with a clear before/after diff (`existing → + #tag score%`), per-note checkboxes, single-note **Apply**, and **Apply selected**.
  - **Background scanning & ribbon shortcut**: Launch batch classification directly from the dedicated sidebar ribbon button, or click **Scan in background** to get a concise completion notice with **View results**.

- **Multi-Key Parallel Classification Acceleration**
  - Configure multiple API keys per provider to automatically run concurrent workers (up to 8 parallel streams).
  - **In-flight request load balancing**: Dispatches each new note to the key with the fewest active in-flight requests.
  - **Automatic failover & cooldown**: Keys hitting rate limits (`429`) enter a cooldown and automatically resume afterward; unauthorized or exhausted keys (`401`/`402`/`403`) are rotated out safely.

- **Real-Time Progress & Observability**
  - Displays scan/apply progress bar, completion percentage, pending/applied tag counts, notes pending approval or updated, and failure counts (with a collapsible scan-error section when failures occur).
  - During parallel execution, shows active concurrency and notes currently in flight.

- **Interactive Single-Note Classification**
  - Trigger via command palette, ribbon icon, or file context menu (**Classify Note**).
  - Adjust confidence threshold at **1% precision** directly inside the modal and toggle **Auto-start classification** (or trigger manually via **Start classification** when disabled).
  - Separates eligible recommendations from lower-confidence decisions, allowing one-by-one additions or one-click **Apply recommended tags**.

- **Model Provider, Live Catalog & Connection Test**
  - Supports **TypeSafe** and **OpenRouter** out of the box.
  - **Editable Model ID combobox**: Click **Refresh decision models** to fetch decision-capable models using your current key(s) (filtered for `decisions` output modality on OpenRouter), filter by typing, or type any custom model ID and press `Enter` to save.
  - **Built-in connection test**: Verify single keys or full key pools and inspect per-key health and latency directly in settings.

- **Tag Library & Vault-Wide Sync**
  - **Scan Vault Tags**: Synchronize your library with tags currently used in your vault — adding new tags and removing stale ones that no longer exist while keeping custom rules for surviving tags.
  - **Per-tag note counts & note browser**: Each tag card displays its live note count (`#tag (N)`). Click any tag to open a list of matching notes and jump straight to any note.
  - **Advanced prompt rules**: Customize evaluation question, match criteria, and other criteria inside collapsible **Advanced settings** (with clickable help popovers), or leave blank for language-aware auto-generated prompts that update automatically when renaming tags.
  - **Vault-wide rename & delete**: Renaming or deleting a tag from the edit modal updates frontmatter and inline tags across all matching notes in your vault (with confirmation before deletion).

- **Non-Destructive Frontmatter & Polished UX**
  - Uses Obsidian's atomic `processFrontMatter` API to update YAML `tags` cleanly without altering unrelated properties or note body formatting.
  - Preserves settings scroll position across refreshes, debounces settings writes, and supports English and Simplified Chinese UI in both light and dark themes.

---

## Getting Started

### Option A: Manual Installation

1. Download `main.js`, `manifest.json`, and `styles.css` from the latest [Release](https://github.com/xinye1017/obsidian-decision-tagger/releases).
2. Create `<Vault>/.obsidian/plugins/decision-tagger/` and copy the 3 files into it.
3. In Obsidian, go to **Settings → Community plugins** and enable **Decision Tagger**.

### Option B: Build from Source

```sh
git clone https://github.com/xinye1017/obsidian-decision-tagger.git
cd obsidian-decision-tagger
npm install
npm run build
```

To also copy the built `main.js`, `manifest.json`, and `styles.css` into a local vault's `.obsidian/plugins/decision-tagger/` directory, set `DECISION_TAGGER_VAULT_DIR` to that vault path (e.g. `DECISION_TAGGER_VAULT_DIR=D:/path/to/vault npm run build`); without it, the build only produces the artifacts.

---

## Configuration

Open **Settings → Decision Tagger**:

1. **Interface Language & Confidence Threshold**:
   - Switch between **English** and **简体中文**.
   - Adjust the **Confidence threshold** slider (`10%–95%`, default `70%`, `5%` step in settings; `1%` fine adjustment inside the single-note modal).
2. **Model Provider**:
   - **TypeSafe**: Endpoint `https://api.typesafe.ai/v1/systemone`, default model `jev-latest`.
   - **OpenRouter**: Endpoint `https://openrouter.ai/api/alpha/decisions`, default model `respan/span-01-lite:free`.
3. **API Key**:
   - Enter one or more API keys separated by commas or newlines, or click the **Batch Import** icon to paste/copy/clear keys line by line.
4. **Model ID**:
   - Pick a model from the dropdown, click the refresh button to load decision models from the provider catalog, or type a custom model ID and press `Enter`.
   - Click the plug button next to Model ID to test key connectivity and latency.
5. **Vault Actions & Tag Library**:
   - Click **Scan Vault Tags** to synchronize your library with tags currently used in your vault, **+ New Tag** to add rules, or **Open Batch Panel** to run a batch scan.

---

## How It Works

1. **Context Extraction**: Extracts each note's title, top 8 headings, the first 450 characters of the body, and the last 260 characters for long notes (short notes include folder context), stripping frontmatter and existing inline tags to avoid bias.
2. **System-1 Decision Architecture**: Sends the structured note context and selected rules to the decision endpoint as clean data rather than prompt-injection-prone free-form text.
3. **Evaluation & Writing**: Each selected tag receives a decision and confidence probability; eligible tags meeting your threshold are written safely via `processFrontMatter`.

---

## Development & Testing

```sh
npm install          # Install dependencies
npm run check        # Run TypeScript type check
npm test             # Run unit test suite (90 tests)
npm run build        # Build production bundle (set DECISION_TAGGER_VAULT_DIR to also deploy into a local vault)
npm run preview      # Launch local UI preview server at http://127.0.0.1:4178
npm run live         # Optional integration check against a live decision endpoint
```

---

## License

MIT License © 2026 [xinyeli](https://github.com/xinye1017)
