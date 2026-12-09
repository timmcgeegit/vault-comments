# Vault Comments (Obsidian Plugin)

Plain-text, git-friendly, bot-writable sidecar comments for Obsidian — designed for human + bot collaboration across **Desktop and Mobile**.

## Why Vault Comments?

- **File-based plain Markdown store (no plugin JSON):** Comments live in ordinary `.comments.md` Markdown files inside your vault. Git tracks clean line diffs, sync tools (`mdrelay`, Syncthing, Obsidian Sync, iCloud) sync them reliably, and bots/agents can read, write, reply, and resolve comments with standard file edits.
- **Zero conflicts with your notes:** Because comments live in per-note sidecar files rather than mutating the prose note, a bot can add review feedback while you edit the note on desktop or mobile with zero merge conflicts.
- **Per-user identity:** Set your author name in Settings (synced with your vault by default), with an optional **device-local override** stored in `localStorage` when multiple people share the same synced `.obsidian/` folder.
- **First-class Reading Mode on Desktop & Mobile:** Renders inline quote highlights with clickable comment pills *and* a collapsible Reading Mode comments panel right at the top of the note, plus a full Comments Sidebar panel and touch-friendly mobile modals.
- **Zero Node.js dependencies (`isDesktopOnly: false`):** Uses only Obsidian's `Vault` API and standard Web APIs so it works identically on macOS, Linux, Windows, iOS, and Android.

---

## Installation

1. Copy the plugin folder into your vault's plugins directory:
   ```text
   <YourVault>/.obsidian/plugins/vault-comments/
   ├── manifest.json
   ├── main.js
   ├── styles.css
   └── README.md
   ```
   *(If installing from `vault-comments-0.1.0.zip`, unzip it directly inside `<YourVault>/.obsidian/plugins/`.)*
2. Reload Obsidian (or restart Community Plugins), then enable **Vault Comments** in **Settings → Community plugins**.
3. Open **Settings → Vault Comments** and set your **Author name** (for example, `Tim`).
   - If multiple collaborators share the same synced `.obsidian/plugins/vault-comments/data.json`, enable **Use device-local author name** and enter each person's name on their own device.

---

## Storage Format Specification (`vault-comments/v1`)

This section is the contract for both humans and bots/agents reading or writing comments.

### 1. File Path Mapping

By default (**Dedicated folder** mode, `commentsFolder: "_comments"`):

| Note path in vault | Comment sidecar file path |
| --- | --- |
| `notes/architecture.md` | `_comments/notes/architecture.comments.md` |
| `projects/launch/plan.md` | `_comments/projects/launch/plan.comments.md` |
| `README.md` | `_comments/README.comments.md` |

Why `_comments/` instead of `.comments/`? Leading-dot directories are skipped by Obsidian's `Vault` file index/watchers and several mobile sync tools. Using `_comments/` guarantees live updates on Desktop and Mobile whenever a bot edits a comment file, while keeping note folders (`notes/`, `projects/`, `tasks/`) uncluttered.

*(Optional: switch **Comment file location** in Settings to **Sibling file** to store `<note>.comments.md` directly beside each note.)*

When you rename or move a note in Obsidian, Vault Comments automatically moves its `.comments.md` sidecar and updates the `target:` frontmatter field.

### 2. Markdown Syntax

Every `.comments.md` file is valid, human-readable Markdown:

```markdown
---
schema: vault-comments/v1
target: notes/architecture.md
---

## Thread c-20261208-a1b2

- status: open
- anchor: syncs cleanly across desktop and mobile
- heading: Sync Strategy
- context_before: The vault
- context_after: without plugin JSON.

### Tim | 2026-12-08T19:45:00Z

Can we verify how offline edits merge on iOS?

### Digi | 2026-12-08T19:48:12Z

Verified — sidecar writes never touch the main note, so edits merge cleanly.

---

## Thread c-20261208-k9m4

- status: resolved
- resolved_by: Tim
- resolved_at: 2026-12-08T20:10:00Z

### Antigravity | 2026-12-08T19:55:00Z

General note-level feedback (omit `- anchor:` for note-level comments).
```

### 3. Rules & Bot Authoring Guide

Bots can safely create, append to, or resolve comment files using ordinary text edits — **no JSON escaping required**.

- **Frontmatter (recommended):**
  - `schema: vault-comments/v1`
  - `target: <vault-relative path to the .md note>`
  - Unknown frontmatter keys are preserved on round-trip.
- **Threads:**
  - Start with `## Thread <id>` (recommended ID format: `c-YYYYMMDD-xxxx`, e.g. `c-20261208-bot1`, or any `[A-Za-z0-9_.-]+` slug unique within the file).
  - Followed by bullet metadata lines `- key: value`:
    - `status`: `open` (default) or `resolved`
    - `anchor` *(optional)*: exact single-line text snippet from the note to highlight in Reading Mode. Omit for a note-level comment.
    - `heading` *(optional)*: section heading for context.
    - `context_before` / `context_after` *(optional)*: ~20–30 characters before/after `anchor` to disambiguate duplicate phrases.
    - `resolved_by` / `resolved_at` *(optional)*: recorded when resolved.
    - **Custom metadata preserved:** Any extra `- key: value` lines a bot adds (e.g. `- priority: high`, `- task: 26120811za`) are preserved verbatim when humans reply or resolve in Obsidian.
- **Messages:**
  - Start with `### <Author> | <ISO-8601 UTC timestamp>` (e.g. `### Digi | 2026-12-08T20:00:00Z`).
  - Body is full Obsidian-flavored Markdown (paragraphs, lists, code blocks, `[[wikilinks]]`, links). Fenced code blocks (` ``` ` / `~~~`) inside comments are handled safely and never split threads.
- **Thread separator:** `---` between threads (optional when parsing, canonical when serialized).

#### Quick Bot Recipes

**A. Bot opens a new anchored comment (or creates the sidecar file):**
```markdown
---
schema: vault-comments/v1
target: notes/proposal.md
---

## Thread c-20261208-digi1

- status: open
- anchor: Deploy directly to production on merge

### Digi | 2026-12-08T20:05:00Z

Should we gate production deploys behind a manual check first?
```

**B. Bot replies to an existing thread:**
Append directly under the last message of that thread (before the next `---` / `## Thread`):
```markdown

### Digi | 2026-12-08T20:15:00Z

Updated the spec to add a manual approval step.
```

**C. Bot resolves a thread:**
Change `- status: open` to `- status: resolved` and optionally add:
```markdown
- resolved_by: Digi
- resolved_at: 2026-12-08T20:20:00Z
```

Obsidian watches the vault and refreshes open Reading Views and the Comments Sidebar automatically as soon as the synced file arrives.

---

## Using Vault Comments in Obsidian

### Reading Mode (Desktop & Mobile)
- Notes with comments automatically display a collapsible **Comments** banner near the top of Reading View showing open/resolved counts, thread cards, inline replies, and Resolve/Reopen buttons.
- Anchored quotes are highlighted inline with a clickable `💬` badge.
  - Clicking a highlight focuses the thread in the **Comments Sidebar** (if open on desktop) or opens the touch-friendly **Thread Detail Modal** (ideal on mobile).
- To add a comment from Reading Mode:
  - Select text (optional) and tap **+ Comment** in the Reading Mode bar, or tap the **Add comment** (`message-square-plus`) icon in the note's top-right header bar.

### Edit Mode / Live Preview
- Select text and right-click → **Add comment on selection** (or run the command **Vault Comments: Add comment on selection**). Context before/after and the nearest Markdown heading are captured automatically.

### Comments Sidebar & Commands
- Open the **Comments** sidebar via the ribbon icon (`message-square`) or command **Vault Comments: Open comments panel**.
- Available commands:
  - `Vault Comments: Add comment on selection (or active note)`
  - `Vault Comments: Add note-level comment`
  - `Vault Comments: Open comments panel`
  - `Vault Comments: Open raw .comments.md file for active note`

---

## Development & Building from Source

```bash
npm install
npm run build   # Type-checks with tsc and bundles main.js via esbuild
npm test        # Runs unit tests for parser/serializer, path mapping, and anchor matching
```

### Project Structure

```text
vault-comments/
├── manifest.json          # Obsidian plugin manifest (isDesktopOnly: false)
├── main.js                # Compiled production bundle
├── styles.css             # Theme-aware desktop + mobile CSS
├── README.md              # User setup & bot format specification
├── src/
│   ├── main.ts            # Plugin lifecycle, commands, menus, vault watchers
│   ├── types.ts           # Data structures & settings schema
│   ├── paths.ts           # Pure POSIX path mapping (no Node built-ins)
│   ├── format.ts          # Plain-Markdown .comments.md parser & serializer
│   ├── anchor.ts          # Quote matching & Reading Mode DOM highlighter
│   ├── store.ts           # Vault-backed CommentStore + rename sync
│   ├── readingView.ts     # Reading Mode post-processor & inline panel
│   ├── sidebarView.ts     # Comments Sidebar ItemView
│   ├── modals.ts          # New Comment & Thread Detail modals
│   └── settings.ts        # Settings tab (identity, storage, Reading Mode)
└── tests/
    ├── format.test.ts
    ├── paths.test.ts
    └── anchor.test.ts
```
