# Feature workspaces

A Herdr panel that groups Git worktrees from different repositories under a feature name, creates nested child worktrees, surfaces pull requests, and shows agents that need attention. ![Feature workspaces](preview.png)

## What you see

The panel has a “Needs you” section followed by feature groups. Expand a feature to see its worktrees, repository branches, and parent-child indentation. A PR chip appears after a successful GitHub CLI lookup; hovering a worktree shows its PR title, state, review decision, and URL.

## How it behaves

- The plus button creates a named feature group.
- The plus on a feature attaches an existing worktree from any repository listed in the Projects panel.
- The child icon on a worktree creates a branch from that worktree's committed `HEAD`. The new checkout is automatically added to the same feature and recorded as a child of its parent. Uncommitted changes and agent conversation are not copied.
- If Worktrunk (`wt`) is installed, child creation uses `wt switch --create --base @ --no-cd --format=json`, preserving Worktrunk's configured lifecycle hooks. Otherwise, it uses `git worktree add` under Herdr's configured worktree directory.
- The `root` button creates an optional directory under `~/.herdr/features/`, with one symlink per member and a starter `context.md`. Clicking `open` opens that directory in Herdr; start an agent there manually. Attaching or creating a child adds its symlink; detaching removes only that exact manifest-owned symlink. The directory and context remain.
- The × on a worktree detaches it from the feature only; it does not remove the checkout or branch.
- The × on a feature forgets the group and membership metadata only; it leaves any generated directory and its contents in place.
- Clicking a worktree opens or selects its Herdr space. Clicking a PR chip opens the PR in the system browser.
- Blocked and finished agents appear under “Needs you”; clicking one focuses its Herdr pane. This is derived from live Herdr agent state.
- PR information is looked up on hover with `gh pr view` and cached in memory for five minutes. Missing `gh`, missing auth, offline access, or no PR do not prevent the panel from working.

## Built from

- `mods/feature-workspaces/main.js` is the Herdr app mod. It uses Herdr's `spaces()`, `agents()`, `panes()`, `exec()`, `run()`, and `shared()` interfaces.
- `mods/feature-workspaces/model.js` parses Git worktree output, normalizes versioned feature-group state, validates parent links, and delegates child creation to Git or Worktrunk.
- `mods/feature-workspaces/feature_root.py` creates the optional feature directory and manages only symlinks recorded in its ownership manifest.
- `git worktree list --porcelain` reads the checkouts registered for repositories in Herdr's Projects panel.
- `gh pr view --json number,title,url,state,reviewDecision` reads PR metadata when a worktree is hovered.
- Persistent feature, parent, and optional root-path metadata is limited to `feature-workspaces.state.v1` in Herdr shared state. PR state and agent status are derived, not persisted.

## Watch out

- Herdr mods are trusted code. This mod runs `git`, optionally `gh` and `wt`, and uses `python3` to create symlinks when a feature directory is requested. Review its files before installing it.
- Repositories must already be registered in the Projects panel. The mod does not add or remove repositories.
- Child worktree creation changes Git state and creates a new checkout. Feature-root creation writes under `~/.herdr/features/`. Both require an explicit click.
- Worktrunk support was tested with a stubbed CLI response; Worktrunk is not installed in the development environment. The native Git fallback is integration-tested with temporary repositories.
- Root cleanup is intentionally conservative: detaching removes an owned symlink, while forgetting a group leaves the feature directory, context file, manifest, and remaining symlinks untouched.
- State is local to this Herdr app configuration and does not synchronize between machines.
- PR lookup is GitHub CLI-specific. Other forge support and automatic Git-worktree removal are not implemented.

## Validation status

- `npm test` covers model state, temporary-Git child creation, Worktrunk command delegation, PR parsing, needs-you derivation, and feature-root ownership safety.
- `herdr-app check mods/feature-workspaces` validates the initial render.
- `preview.png` confirms a seeded static render with feature groups and parent-child indentation.
- A full interactive smoke test of feature creation, attach/detach, child creation, PR display, agent focus, and feature-root actions has not been completed. `wt` is not installed and live `gh` lookup was not exercised.
