# Herdr feature workspaces: implementation plan

## Outcome

Build a shareable Herdr **app mod** that complements Herdr's existing repo/worktree list. It should organize worktrees by cross-repo feature, show PR and agent-attention state, and optionally create a shared directory with symlinks and context for agents. Keep Git worktree lineage separate from feature membership; never rewrite Herdr's shipped mods.

## Evidence and fit

### Herdr extension points

- Installed versions at final verification: `herdr 0.9.5`, `herdr-app 0.1.20` (the initial interface inspection used `herdr-app 0.1.16`; starting the temporary visual-smoke app triggered the normal update).
- The installed app's authoring guide is `~/.config/herdr-app/AGENTS.md`. A mod is a hot-reloaded JavaScript `View` under `~/.config/herdr-app/mods/<name>/` with `main.js` and `mod.json`. Mods can use `spaces()`, `agents()`, `run()`, `exec()`, `shared()` and `setShared()`.
- Sharing is supported: the Herdr guide says to publish a GitHub repo with the mod folder, add `RECIPE.md` and `preview.png`, and apply the `herdr-mod` topic so it can appear in `herdr.dev/mods`.
- The existing Projects mod (`~/.config/herdr-app/mods/projects/main.js`) stores registered repositories in `shared("projects.repositories")`, lists checkouts with `git worktree list --porcelain`, and associates checkouts with Herdr spaces/status. Use it as a reference and data source; do not edit it or the shipped worktree dialog.
- The app guide says mods are trusted code with unrestricted command and network access. Document the use of `git`, optional `gh`/`wt`, and filesystem operations in the recipe.

### Worktrunk

Reviewed source at `max-sixty/worktrunk` commit `1355b149a01776093319e568a240346bcd819a46`:

- [`docs/src/content/docs/switch.md`](https://github.com/max-sixty/worktrunk/blob/1355b149a01776093319e568a240346bcd819a46/docs/src/content/docs/switch.md) documents `wt switch --create --base=@` (start from the current worktree), PR/MR shortcuts, and an interactive picker with PR/MR, diff, log, comment and CI previews.
- [`docs/src/content/docs/list.md`](https://github.com/max-sixty/worktrunk/blob/1355b149a01776093319e568a240346bcd819a46/docs/src/content/docs/list.md) documents `wt list --format=json --full`; the JSON can include PR URL/number/review state and CI status. CI/PR facts are fetched from the forge and cached for 30–60 seconds.
- [`docs/src/content/docs/faq.md`](https://github.com/max-sixty/worktrunk/blob/1355b149a01776093319e568a240346bcd819a46/docs/src/content/docs/faq.md) says stacked-branch workflows are not built in; Worktrunk treats them as an extension. Therefore it can create a child branch from a parent commit, but does not provide the requested semantic parent/child tree on its own.
- [`docs/src/content/docs/hook.md`](https://github.com/max-sixty/worktrunk/blob/1355b149a01776093319e568a240346bcd819a46/docs/src/content/docs/hook.md) and the CLI reference describe setup/teardown hooks (`pre-start`, `post-start`, `pre-remove`, `post-remove`) and guarded lifecycle operations. Reuse these if Worktrunk is installed; do not reimplement a hook engine.

Reviewed `devashish2203/herdr-worktrunk` commit `f9df9ba700b8a4f4d97ddfe3ea3eb345e80b880b`:

- Its [`README.md`](https://github.com/devashish2203/herdr-worktrunk/blob/f9df9ba700b8a4f4d97ddfe3ea3eb345e80b880b/README.md), [`herdr-plugin.toml`](https://github.com/devashish2203/herdr-worktrunk/blob/f9df9ba700b8a4f4d97ddfe3ea3eb345e80b880b/herdr-plugin.toml), and scripts provide switch/create from default or current branch, optional remote branches, remove, merge, and merge-without-squash. Workspace mode registers the resulting checkout as a Herdr worktree workspace; the scripts call `wt` so Worktrunk hooks run.
- It already supplies a good **CLI lifecycle bridge**, including current-branch creation and closing Herdr UI for removed worktrees. It does not implement persistent worktree metadata, a PR hover card in the Projects sidebar, a unified needs-you view, or cross-repository feature groups/shared feature roots. Its fzf picker is not the requested metadata UI.

### Current machine constraints

- `git`, `gh`, `jq`, and `python3` are available. `wt` and `fzf` are not on `PATH`; `herdr plugin list --json` reports no installed plugins.
- Herdr was not running initially. A temporary app config was started for a seeded visual smoke test, then closed and removed. At final verification `herdr-app status` again reports no running window; the user's `shared.json` still selects its original `projects` layout.
- The implementation works without Worktrunk and needs no live app for tests. Treat Worktrunk as an optional child-worktree lifecycle adapter, not a prerequisite. Use `gh` opportunistically for PR details and degrade cleanly when it is missing, unauthenticated, or offline.

## Domain model and boundaries

- **Repository**: existing repo path from the Projects mod's shared repository list.
- **Worktree**: discovered Git checkout identified by canonical checkout path; metadata may include an optional parent worktree path. Parent/child is a same-repository lineage/organization relation, not a claim that uncommitted changes or an agent conversation were copied.
- **Feature**: a separate named group with an independent list of worktree paths; it can include worktrees from multiple repositories.
- **PR details**: derived from `gh pr view` on hover; cache short-lived query results and don't treat PR/review state as durable user metadata. Worktrunk's `--full` list JSON is deferred because `wt` is not installed and that mode fetches forge data for the repository.
- **Needs you**: derived from Herdr's live `agents()` state (blocked and finished); don't duplicate agent lifecycle state in the mod store.
- **Optional feature root**: a user-requested directory with a `context.md` and one symlink per feature member. Record the root and exact link targets. Refuse to overwrite an existing root or non-symlink entry. Detach/cleanup may unlink only a symlink whose current target exactly matches the mod's manifest; never remove a worktree or recursively delete a user directory.
- Store user-created feature/parent metadata in one versioned mod-owned `shared()` key, not in Git branches or generated checkout files. This first version is local to the Herdr app configuration; synchronization across machines is out of scope.

## Implementation sequence

1. **Scaffold the shareable app mod** in a standalone project folder with `mods/feature-workspaces/{main.js,mod.json}`, a `RECIPE.md`, a real `preview.png`, and pure model helpers. Preserve existing Herdr mods. **Done.**
2. **Feature groups and attention:** read registered repos/worktrees, create/forget groups, attach/detach existing worktrees across repos, open a member in Herdr, and show a top-level needs-you section from live Herdr status. Use versioned shared state and tolerate stale/missing paths. Rename is deferred; keeping names in sync with user-edited `context.md` needs a separate design. **Done.**
3. **Worktree details:** discover a branch PR with `gh` on hover and show link/title/review state. Cache with a bounded TTL and expose unavailable/no-PR states without failing the panel. **Done.**
4. **Parent/child lineage:** create a child from a parent's committed `HEAD`, record its parent separately from feature membership, and render it nested. Worktrunk powers child creation and configured setup hooks when installed; otherwise use native Git. **Done; actual Worktrunk execution remains unverified because `wt` is absent.**
5. **Optional shared feature directory:** create only on explicit user action, write a context file, link members, keep an ownership manifest, and make detach cleanup narrowly idempotent. Never remove Git worktrees or recursively delete the feature directory. **Done.**
6. **Package and verify:** document executable and filesystem/network behavior; test metadata validation, feature membership, child creation, link safety, PR parsing, and attention derivation. Run unit tests and `herdr-app check`; perform a seeded visual smoke test without changing the permanent user layout. **Done; see verification below.**

## Objective-to-artifact audit

| Requirement | Artifact and evidence | Remaining verification |
|---|---|---|
| Grounded plan and primary-source comparison | Evidence and fit above; Worktrunk and `herdr-worktrunk` revisions are pinned with source links. | None for the research deliverable. |
| Separate, shareable Herdr mod; preserve shipped mods | `mods/feature-workspaces/{main.js,model.js,mod.json}`, `RECIPE.md`, `preview.png`; installed locally by symlink. No shipped mod/layout files were edited. | Publication to a public GitHub repository is not part of this implementation. |
| Worktree-to-PR association | `main.js` queries `gh pr view` on hover, caches result, exposes a clickable HTTPS URL; `tests/model.test.js` covers result parsing and unsafe URLs. | Live `gh` authentication/network lookup was not exercised. |
| Same-repository parent/child organization | `model.js` records lineage separately from feature membership; child creation tests use temporary Git repositories and confirm inheritance from committed `HEAD` only. UI nesting is visible in `preview.png`. | Worktrunk was absent, so its invocation was stub-tested; the interactive child-creation flow was not smoke-tested. |
| Derived needs-you view | `main.js` reads live `agents()` and focuses the corresponding pane; model tests cover blocked/done filtering and order. | No live agent-focus interaction test was run. |
| Cross-repository feature groups | `shared()` stores feature membership; model tests verify independent membership and directory-boundary path matching. Space lookup follows the Projects mod's `space.folder` plus pane-CWD pattern and accepts Herdr's local empty-machine value. | Full attach/detach interactions were not smoke-tested in a running app. |
| Opt-in shared feature directory/context | `feature_root.py` and its tests verify no overwrite and exact manifest-owned symlink cleanup; UI action is explicit and opens the root in Herdr. | UI root creation was not smoke-tested; tests use temporary directories only. |
| Verification and evidence | `npm test`, JavaScript syntax checks, `herdr-app check`, `git diff --cached --check`, and seeded static render. | See the limitations in the verification section below. |

## Implementation boundary

The initial read-only UI/data slice (steps 1–3) was implemented and validated before adding child creation and feature-root writes. Those later operations are explicitly user-triggered. The panel never removes a Git worktree; forgetting a group leaves its feature directory and all remaining links in place. Cross-machine synchronization, manual parent reassignment, feature renaming, automatic worktree removal, and Worktrunk-backed PR/CI collection remain out of scope.

## Verification

- `node --test` for pure model/adapter tests using temporary data and stubbed command results; no network or user repositories in unit tests.
- `herdr-app check mods/feature-workspaces`: passed. One 60-second invocation hit the tool timeout; a retry with a 180-second limit completed. Check mode did not run external commands or write state. `herdr-app commands` confirms the used `space.new(folder,machine)`, `space.select(id)`, `pane.focus(pane)`, and `overlay.close(id)` command shapes.
- `npm test`: 16 tests pass, including bounded PR-cache and workspace path-matching behavior, temporary-Git integration tests that verify children start at the parent's committed `HEAD`, do not inherit uncommitted files, and delegate to Worktrunk with `--base @` when available; Python helper tests verify exact-manifest symlink cleanup and no overwrite.
- `node --check` passed for the JavaScript modules/tests; `git diff --check` passed.
- A seeded temporary Herdr app configuration rendered the feature groups and parent-child indentation with no app-reported errors. The screenshot is `preview.png`. The app was closed and the temporary app config removed; the permanent app `shared.json` still lists its original `projects` layout.
- PR parsing tests cover a found PR, no PR, command failure, and unsafe URL; attention ordering is tested from live agent-shaped inputs. `gh` network lookup itself was not exercised.
- Worktrunk's command arguments were verified with a stubbed CLI response because `wt` is unavailable. No shipped Herdr mods/layouts were edited, and no user worktrees or feature directories were created or deleted.
