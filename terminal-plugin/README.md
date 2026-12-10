# Feature Workspaces for Herdr TUI

A Herdr workflow plugin with a keyboard-driven terminal pane for grouping Git worktrees into cross-repository features. This is a **Herdr terminal plugin**; it does not use `herdr-app` mods or change Herdr core.

## What it does

- Register local repository roots and list their Git worktrees.
- Create a named feature and an initial worktree in each selected repository. The current Herdr workspace's repository is registered and listed first; choose one or more registered repositories, then choose a base worktree where needed. The branch defaults to `feature/<slug>` across the selected repositories and can be edited. Additional worktrees from registered repositories can be attached later. Parent/child branch lineage is stored separately from feature membership.
- Create a child branch from the selected worktree's committed `HEAD`. When Worktrunk (`wt`) is installed, use it so configured setup hooks run; otherwise use Herdr's native worktree command.
- Automatically look up PR/MR details and checks for branch worktrees in the background when the board opens or refreshes. Worktrunk JSON is preferred and fetched once per repository; `gh pr view` is the GitHub fallback. The selected-row detail area shows the link and review/check state, and found PRs get a clickable `↗#number` link beside the feature and branch that opens in the default browser (in terminals that support OSC 8 links). Press `p` to refresh that repository's lookup; hover cards are not available in the terminal UI.
- Create a shared feature directory under `~/.herdr/features/` with `context.md` and symlinks to member checkouts. Cross-repository features create a named Herdr workspace anchored to the first member worktree, giving each feature a distinct tree root. Other members in that repository open as nested worktree spaces; members from other repositories get labeled tabs because Herdr cannot attach their worktrees across repositories. A `shared context` tab opens at the symlink directory. Press `o` to focus the workspace. Single-repository features can create a space with `r`.
- Show blocked and finished agents in a `Needs you` list. Herdr status-change events produce one toast per actionable status transition with the existing request/done sound; the last status per Herdr session/pane is stored to deduplicate repeated events.

The plugin never removes a Git worktree or branch. Forgetting a feature only removes its metadata. Detaching a member removes only the exact symlink recorded by that feature root's ownership manifest; it never recursively deletes the directory.

## Requirements

- Herdr 0.9.5 or newer and Node.js.
- Git for worktree discovery and validation. Each selected repository needs at least one commit; new worktrees start from committed `HEAD`, not uncommitted files.
- Worktrunk (`wt`) is optional and provides PR/CI data plus setup/cleanup hooks when creating worktrees. Without it, Git/Herdr native worktree operations remain available.
- GitHub CLI (`gh`) is an optional PR lookup fallback when `wt` is absent.
- No `fzf` dependency.

The plugin runs as the current user with access to the full Herdr CLI. Review the manifest and code before installing. PR queries can access the configured forge; feature-root creation writes files and symlinks only after an explicit keypress.

## Install for local development

```sh
herdr plugin link ./terminal-plugin
herdr plugin action list --plugin herdr.feature-workspaces
herdr plugin action invoke herdr.feature-workspaces.open-board
```

The action opens the `feature-workspaces` pane. To bind it to a key, add a plugin-action keybinding to your Herdr configuration:

```toml
[[keys.command]]
key = "prefix+f"
type = "plugin_action"
command = "herdr.feature-workspaces.open-board"
description = "feature workspaces"
```

To bind the Pi fork action too, add another Herdr plugin-action keybinding. The example uses `prefix+shift+f` because `prefix+f` above already opens the board:

```toml
[[keys.command]]
key = "prefix+shift+f"
type = "plugin_action"
command = "herdr.feature-workspaces.fork-pi-session"
description = "fork Pi session"
```

It sends `ctrl+alt+f` to the focused pane only when Herdr recognizes that pane as Pi. The Pi shortcut dispatches `/fork-pane` through Pi's command API, so the command gets its command context. If Pi is busy, the shortcut reports that and should be retried once idle.

## Fork a Pi session into a sibling pane

The package also provides a Pi extension command. Install the local package once, then restart Pi or run `/reload`:

```sh
pi install ./terminal-plugin
```

In a Pi session running inside Herdr, use `/fork-pane` to create a sibling pane and start a fork of the current session there. It waits for the current turn to finish, keeps the same working and session directories, and leaves focus in the original pane. Pass `down` to create a horizontal split instead of the default right split: `/fork-pane down`. The command requires a persistent Pi session and the `pi` executable on the new pane's `PATH`.

## Board keys

- Click an entry or use `↑` / `↓` to select it; `Enter` opens a worktree, focuses an agent, or expands/collapses a feature; `Space` also expands/collapses a feature.
- `a`: register a repository (defaults to the current Herdr workspace's repository); register each repo you want available for feature creation.
- `u`: remove the selected repository from the list. This does not delete Git worktrees or feature data.
- `f`: choose one or more registered repositories and create an initial worktree in each. The current Git worktree is the default base when it belongs to a selected repo; otherwise choose a base worktree. Each branch starts from its base's committed `HEAD`. The default branch is `feature/<slug>` in every selected repo; press Enter to accept it or type another name. Selecting multiple repositories also creates a shared feature directory and a Herdr workspace anchored to the first created member worktree. Other branches in that repository nest as worktree spaces; worktrees from other repositories are labeled tabs in that workspace. The `shared context` tab opens at the symlink directory; `o` focuses the workspace.
- `m`: attach another worktree to the selected feature.
- `c`: create a child worktree from the selected parent branch.
- `x`: detach the selected worktree from its feature.
- `d`: forget the selected feature; its feature directory and links remain untouched.
- `r`: create the selected feature's shared directory if it does not exist and prepare its Herdr workspace; `o` focuses that workspace.
- Branch worktrees are checked for PR/MR details automatically in the background; `p` refreshes the selected repository's lookup.
- `R`: refresh repository and agent state; `q` / `Esc`: close the pane.

Plugin-owned state is stored under `HERDR_PLUGIN_STATE_DIR`; user-editable settings can live under `HERDR_PLUGIN_CONFIG_DIR`. The plugin does not write metadata into Git branches or worktree files.

## Development checks

```sh
npm test
npm run check
```

The tests use temporary directories and a temporary Git repository, and stub external commands where appropriate. They do not query a live forge or modify user worktrees.
