# Herdr terminal worktree features: implementation plan

## Outcome

Build a Herdr **workflow plugin for the terminal UI**, not a `herdr-app` JavaScript mod and not a Herdr-core change. The plugin will open a keyboard-driven feature/worktree board inside a Herdr terminal pane, support worktrees spanning multiple repositories, show PR details and agent attention, and optionally create a shared feature directory for cross-repo agent context.

The existing staged app-mod files in this checkout are preserved and remain separate. The terminal plugin will live under `terminal-plugin/` so it can be installed with Herdr's `owner/repo/subdir` support without changing those files.

## Evidence and design constraints

Primary-source comparison and pinned source links are in [`RESEARCH.md`](RESEARCH.md). Key conclusions:

- Herdr 0.9.5 has a workflow-plugin interface: manifest-declared actions, panes, and event hooks. A plugin pane is a normal terminal program running inside Herdr; plugins can call the Herdr CLI through `HERDR_BIN_PATH`.
- Plugin v1 has no native non-terminal UI or dynamic action registration. The feature board will therefore be a terminal pane with keyboard navigation and selected-item details. An Orca-style hover card in Herdr's built-in sidebar is not possible without changing Herdr core, which is out of scope.
- Herdr plugins own durable state in `HERDR_PLUGIN_CONFIG_DIR` / `HERDR_PLUGIN_STATE_DIR`. There is no Herdr-managed plugin database.
- `herdr-worktrunk` already exposes Worktrunk's create/switch/remove/merge lifecycle in Herdr; it does not model cross-repo features, parent/child relationships, PR details in a feature view, or a needs-you queue. Treat it as a companion and reference, not as a dependency to fork.
- Worktrunk is an optional child-worktree lifecycle adapter so configured setup hooks run; Git remains the worktree-list source, and the feature board never removes checkouts. `wt list --format=json --full` provides PR/MR and CI details. When `wt` is unavailable, Herdr creates the child from the selected committed `HEAD`; `gh` is the GitHub-only PR fallback.
- Git child worktrees start at the selected parent's committed `HEAD`; they do not copy uncommitted changes or conversation context. A feature context file is the explicit shared context mechanism.

## Domain model

Persist a versioned plugin-owned JSON document:

- `repositories`: canonical repo roots registered by the user.
- `features`: `{ id, name, worktrees: [canonical path], rootPath? }`; a feature can group worktrees from multiple repos.
- `worktreeParents`: `{ childPath: parentPath }`; parent/child is same-repository lineage and is independent of feature membership.
- Agent notification dedupe state is persisted per Herdr socket/pane (bounded to the latest 512 entries); PR/CI details and the current agent list are derived rather than copied into plugin state.

Do not encode cross-repo grouping as Git ancestry or as filesystem nesting. A feature's optional generated root is a convenience view over member checkouts, not a repository and not the source of truth.

## User experience

- The declared `board` pane shows a `Needs you` section and feature groups. Up/down moves selection; Enter opens/selects a member or focuses an agent. Creating a feature lets the user select one or more registered repositories, then creates and attaches an initial worktree in each; the active workspace's worktree is the default base where applicable. The same branch defaults to `feature/<slug>` across the selected repositories. Other keys attach/detach worktrees, create child worktrees, and open feature roots.
- A selected worktree's detail area shows repo, branch, parent, PR/MR number/title/review/check state, and an explicit terminal hyperlink when available. This is the TUI equivalent of the requested hover card.
- A `Needs you` entry is derived from Herdr's live agent list (`blocked` and `done`); the `pane.agent_status_changed` event hook issues a deduplicated Herdr toast on actionable transitions, with status-specific sound. It does not poll pane output.
- Users explicitly register repository roots. The board can offer the invocation's current repository as a shortcut; it will not infer or mutate an unbounded set of repositories.
- Creating a feature root is opt-in. It contains `context.md`, a manifest, and one symlink per member. Refuse overwrite; detach only exact symlinks owned by the manifest. Never remove a worktree or recursively delete the feature directory.
- Feature creation preflights that every selected base has a commit before creating any worktree; an unborn repository gets a concise initial-commit instruction instead of Git's raw `HEAD` error.

## Implementation sequence

1. **Completed — scaffold.** Added `terminal-plugin/` with a Herdr 0.9.5 manifest, Node entrypoints, tests, and README. No Herdr app imports or GUI mod code.
2. **Completed — state and repository/worktree adapter.** Added versioned plugin-owned state, atomic serialized updates, repository registration, worktree discovery, feature membership, and same-repo parent validation.
3. **Completed — terminal board.** Added a keyboard-driven list/detail pane with feature creation/forgetting, attach/detach, Herdr workspace navigation, and clear errors. Feature creation now selects one or more repositories and initializes a linked worktree in each. No `fzf` dependency.
4. **Completed — PR metadata.** Added on-demand Worktrunk JSON lookup with a bounded in-memory cache and GitHub CLI fallback; absent PR data is distinguished from unavailable data.
5. **Completed — child worktrees.** Creates from the selected parent's committed `HEAD`, records ancestry, and opens the child in Herdr. Uses Worktrunk when available for lifecycle hooks; Herdr CLI arguments are tested with a stub, and Git's base/dirty-file behavior is verified in a temporary repository. No board worktree removal.
6. **Completed — cross-repo feature root.** Added an opt-in managed directory with `context.md`, an ownership manifest, and exact-target symlink repair/removal. No recursive cleanup.
7. **Completed — needs-you and packaging.** The board reads live agent status; an event hook deduplicates blocked/done toasts by pane/status and uses the existing sounds. Documented install, keys, trust boundary, optional tools, and limitations.

## Verification results

- `npm test`: 41 tests pass, including state normalization/concurrent updates, multi-repository feature/worktree creation, unborn-HEAD validation, Git worktree parsing and child creation, feature membership/lineage, PR parsing, session-scoped status-event dedupe, and feature-root ownership safety.
- `npm run check`: all plugin entrypoints and modules pass `node --check`.
- Herdr 0.9.5 accepted the manifest through `herdr plugin link` in an isolated `HOME`/`XDG_CONFIG_HOME`. An isolated headless session drove the board prompts to create a feature with matching initial worktrees in two temporary Git repos via the native Herdr fallback, then confirmed both branches and feature membership. A blocked-agent event also succeeded through the notification hook.
- Reproduced the reported `HEAD` error with an empty Git repository, then verified the board now displays `No commits yet; make an initial commit.` without creating a feature/worktree. Temporary profiles/repos were removed; the user's active plugin set and workspaces were untouched.
- The temporary Git integration test verifies a child starts at the parent's committed `HEAD` and does not copy an uncommitted file. The real `wt` binary is not installed, so its hooks are not exercised locally; adapter arguments/JSON are tested with stubs. No live forge calls occur.
- Also ran `git diff --check` and an explicit trailing-whitespace scan over the new untracked plugin files.

## Boundaries

- Do not change the Herdr desktop app or modify Herdr core/sidebar layout.
- Do not rewrite or remove the pre-existing staged `mods/feature-workspaces` app mod; keep the new TUI plugin in its own subdirectory.
- Do not require Worktrunk or `fzf`; both are optional and are absent from the current `PATH`.
- Do not remove Git worktrees, branches, or feature directories from the feature board. Cleanup covers only exact plugin-owned symlinks.
- Cross-machine synchronization and support for arbitrary Git forges beyond the providers surfaced by Worktrunk are deferred.
