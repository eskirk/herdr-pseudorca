# herdr-pseudorca

*Pseudorca crassidens* is the false killer whale — a smaller dolphin that looks enough like an orca to be named after it without actually being one.

`herdr-pseudorca` is a personal [Herdr](https://herdr.dev) layout, mod pack, and terminal plugin inspired by Orca's worktree-and-agent workflow: cross-repository feature groups, nested dependent worktrees, PR-first spaces, in-app markdown notes, native system notifications, and auto-launched coding agents.

<img width="1511" height="947" alt="image_dc7d5cf06f7e1ee0" src="https://github.com/user-attachments/assets/197d0307-6977-4448-849c-c4e9df03cb74" />

## What's included

- **`layouts/herdr-pseudorca.json`** — Herdr app layout wiring `feature-spaces` in the sidebar and `feature-tabs` in the tab bar, with layout options in **Settings > Look** (including `New space starts with`: Pi / Shell / Claude / Codex, pane gaps, sidebar button, space marks, and helpers).
- **`mods/feature-spaces/`** — feature-oriented Spaces sidebar:
  - Cross-repository feature groups with optional shared-context directories (`~/.herdr/features/`)
  - Space folders, drag-and-drop nesting/reordering, multi-select (`Shift+click` / `Cmd+click`), inline double-click rename, colors, pinning, and activity ages
  - **Nested spaces & features:** right-click any space or feature group to create a dependent worktree space or nested feature, branching off the parent worktree by default or picking any base worktree
  - **Create space from GitHub PR (`+ PR` / `From PR`):** paste a PR URL, `owner/repo#123`, or PR number; auto-matches the owning local repo via git remotes or sibling folders, fetches into a new worktree with PR tracking configured, and opens the space
  - **PR badges & hover cards:** live status, CI rollup, failing check names, one-click browser open, and one-click PR link copy (in hover cards and context menus)
  - **Pi session forking (`feature-spaces.fork-pi-session`):** splits the focused Pi pane and runs `pi --fork` against that pane's session
- **`mods/feature-tabs/`** — custom tab bar adding **New markdown file…** to the `+` menu and command palette (`feature-tabs.new-markdown`) while honoring `new_space_agent` for new spaces.
- **`mods/markdown-editor/`** — local markdown file creation dialog and tab editor (Edit / Split / Preview modes, soft-wrap toggle, debounced autosave, external-change watching with conflict banner, `Cmd+S` save).
- **`mods/system-toast/`** — routes Herdr notifications to native macOS / Linux desktop notifications with click-to-focus actions.
- **`mods/feature-workspaces/`** — standalone Projects-style feature panel (earlier experiment, kept alongside `feature-spaces`).
- **`terminal-plugin/`** — Herdr CLI plugin + Pi extension (`src/fork-pane.js`) for the terminal feature board and exact Pi session-file tracking per terminal.

## Requirements

- [Herdr](https://herdr.dev) desktop app with user mods support
- `git` for worktree discovery and creation
- `gh` (optional) for PR badges, PR status rollups, and `From PR` space creation
- `wt` / Worktrunk (optional) for child-worktree hooks (falls back cleanly to `git worktree add`)
- `python3` (optional) used only by `mods/feature-workspaces/` when managing feature roots

## Install

Link or copy the layout and mods into `~/.config/herdr-app/`:

```sh
# mods (symlink for live local development, or cp -R for a static copy)
ln -s "$PWD/mods/feature-spaces" ~/.config/herdr-app/mods/feature-spaces
ln -s "$PWD/mods/feature-tabs" ~/.config/herdr-app/mods/feature-tabs
ln -s "$PWD/mods/markdown-editor" ~/.config/herdr-app/mods/markdown-editor
ln -s "$PWD/mods/system-toast" ~/.config/herdr-app/mods/system-toast

# layout
cp layouts/herdr-pseudorca.json ~/.config/herdr-app/layouts/herdr-pseudorca.json
```

Recommended keybindings to merge into `~/.config/herdr-app/keys.json`:

```json
{
  "global": {
    "cmd-shift-f": "feature-spaces.fork-pi-session"
  },
  "layout:herdr-pseudorca": {
    "cmd-n": "feature-spaces.quick-space",
    "cmd-m": "feature-tabs.new-markdown"
  },
  "mod:markdown-editor": {
    "cmd-s": "markdown-editor.save"
  },
  "terminal": {
    "ctrl-a": { "command": "tab.new", "args": { "name": "Pi", "argv": ["pi"] } }
  }
}
```

Then switch to the `herdr-pseudorca` layout via `Cmd+Shift+L` (or `herdr-app do layout.switch --name herdr-pseudorca`).

## Development & tests

```sh
npm test
herdr-app check ~/.config/herdr-app/mods/feature-spaces
herdr-app check ~/.config/herdr-app/mods/feature-tabs
herdr-app check ~/.config/herdr-app/mods/markdown-editor
herdr-app check ~/.config/herdr-app/mods/system-toast
```

See [`mods/feature-spaces/README.md`](mods/feature-spaces/README.md), [`mods/system-toast/README.md`](mods/system-toast/README.md), and [`terminal-plugin/README.md`](terminal-plugin/README.md) for component-level notes.
