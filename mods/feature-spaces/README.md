# feature spaces

This is an experimental Herdr app mod that provides a feature-oriented Spaces panel. It is separate from `mods/feature-workspaces`; it reads that terminal plugin's feature registry and does not replace the existing app mod.

## Features

- **Space folders & drag-and-drop:** create lightweight space folders (`+ folder`, right-click `New folder…`, or palette `New space folder…`), drag spaces into or out of folders, and drag spaces, folders, or feature groups to reorder them in the sidebar.
- **Multi-select spaces (`Shift+click` / `Cmd+click`):** `Shift+click` to select a contiguous range of spaces (or `Cmd+click` to toggle individual spaces), then use the sticky selection bar, right-click menu, or drag-and-drop to bulk assign colors, create a folder containing all selected spaces, move them into a folder or back to top-level, pin/unpin, open detected PRs, or delete/close them together (with the same clean-worktree safeguards).
- **Inline double-click rename:** double-click any space, folder, or feature group title to type a new name inline; press `Enter` to save or `Esc` to cancel.
- **Agent status & last activity time:** shows a compact relative activity age (`<1m`, `5m`, `2h`, `1d`, matching the Agents tab) on spaces, folders, and feature groups (rolled up to the most recent member for folders, feature groups, and collapsed nested spaces), alongside a bell icon when an agent is finished (`done`) or needs input (`blocked`) and a spinning indicator while an agent is actively `working`.
- **PR badges & hover cards:** shows color-coded PR status (open green, draft gray, merged purple, closed red) and GitHub Actions check indicators on spaces and feature groups; hover to inspect PR details, failing check names, open the PR in your browser, or copy the PR link (also available in feature, space, and multi-select context menus). Requires `gh`.
- **Nested spaces & features:** right-click any space or feature group to create a nested worktree space or dependent feature group, defaulting to branching off the parent worktree with quick toggles to choose the primary branch or any other base worktree.
- **Auto-start agent in new spaces:** reads the layout's `new_space_agent` option (`pi` / `shell` / `claude` / `codex`, configured under **Settings > Look**) and applies it to new spaces, PR spaces, feature worktrees, and `feature-spaces.quick-space`.
- **Fork Pi session command:** `feature-spaces.fork-pi-session` splits the focused Pi pane vertically (`right`) and opens `pi --fork` for that pane's session. Installing/reloading `terminal-plugin` as a Pi extension records each pane's exact session file on its Herdr terminal so multiple Pi sessions in the same folder disambiguate cleanly.
- **Worktrees, PR spaces, shared context, issues, and safe deletion:** create multi-repository features with shared context, create regular spaces from folders/existing worktrees/new worktrees, or create a space directly from a GitHub PR (`+ PR`, `New space from PR…`, or the `From PR` tab — automatically matches the owning local repository via git remotes or sibling repo directories, fetches the PR into a new worktree with PR tracking configured, and opens the space), link GitHub issues, and optionally remove clean non-primary worktrees while preserving branches and shared-context files.

The mod reads the terminal plugin registry from `~/.local/state/herdr/plugins/herdr.feature-workspaces/feature-workspaces.json` by default. Feature/space hierarchy, pinned items, issues, and colors are stored in Herdr's shared mod state.

## Check and install

```sh
herdr-app check mods/feature-spaces
cp -R mods/feature-spaces ~/.config/herdr-app/mods/feature-spaces
```

The mod has `place: "none"`; add it as the Spaces panel in a layout rather than replacing the existing `feature-workspaces` mod. Its palette includes “New feature group…”, “New regular space…”, “New space from PR…”, “New Pi tab”, and “Fork Pi session (split right)”.

To bind `Ctrl+A` to a Pi tab (or bind the Pi fork command), merge entries like these into the Herdr app's `keys.json`:

```json
"terminal": {
  "ctrl-a": {
    "command": "tab.new",
    "args": { "name": "Pi", "argv": ["pi"] }
  }
},
"global": {
  "cmd-shift-f": "feature-spaces.fork-pi-session"
}
```

Binding `Ctrl+A` takes `Ctrl+A` away from terminal input. The existing `Cmd+T` terminal-tab binding is unchanged.
