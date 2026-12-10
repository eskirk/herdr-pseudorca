import { div, svg } from "gpui-kit";
import { Input, InputState, h_flex, v_flex } from "gpui-base";
import { checking, closeOverlay, exec, home, layoutOptions, notify, openOverlay, pickFolder, props, run, setShared, shared, spaces, theme, window } from "herdr";
import {
  basename, computeFeatureBasePlan, consumePendingSpaceParent, createChildWorktree, createFeatureId, createFeatureRoot, createWorktreeFromPR, defaultFeatureBranch,
  defaultFeatureRoot, discoverRepository, findWorktreeMatch, joinPath, listRepositoryRemotes, listRepositoryWorktrees, matchRepositoryForPullRequest, moveSpacesToParent, newSpaceAgentArgs, normalizePath,
  parsePullRequestReference, pathKey, preferences, primaryWorktreeIndex, readRegistry, recordPendingSpaceParent, resolveGitHubIssue, resolveParentLabel, resolveRepositoryForPullRequest, savePreferences, signalClearSelection, slug, statePathFrom, updateRegistry, validateBranch, worktreesDirectory, wouldIntroduceCycle,
} from "./lib.js";

function inputField(state, t) {
  return Input.new(state).h(36).px(10).rounded(8).border_1().border_color(t.input)
    .bg(t.background).text_size(12.5).text_color(t.foreground);
}

function baseOptionButton(id, label, t, action, primary = false, tooltip, maxWidth = 175) {
  return h_flex().id(id).h(30).px(10).gap(5).flex_none().items_center().justify_center().rounded(8)
    .border_1().border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
    .text_color(primary ? t.solid_foreground : t.foreground).text_size(11.5).font_medium().cursor_pointer()
    .hover((style) => style.opacity(0.88))
    .when(Boolean(tooltip), (el) => el.tooltip(tooltip))
    .on_click(action)
    .child(div().max_w(maxWidth).min_w(0).truncate().child(label));
}

function button(id, label, t, action, primary = false, tooltip) {
  return h_flex().id(id).h(32).px(11).gap(6).items_center().justify_center().rounded(8)
    .border_1().border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
    .text_color(primary ? t.solid_foreground : t.foreground).text_size(12).font_medium().cursor_pointer()
    .hover((style) => style.opacity(0.88))
    .when(Boolean(tooltip), (el) => el.tooltip(tooltip))
    .on_click(action).child(label);
}

function isWithin(root, path) {
  const a = normalizePath(root);
  const b = normalizePath(path);
  return a && b && (a === b || b.startsWith(`${a}/`));
}

function repoLabel(path) {
  return basename(path) || path;
}

function branchLabel(worktree) {
  return worktree.branch ?? (worktree.detached ? "detached" : basename(worktree.path));
}

function repoFolderName(repository, repositories) {
  const name = slug(repoLabel(repository));
  const duplicates = repositories.filter((item) => slug(repoLabel(item)) === name);
  if (duplicates.length < 2) return name;
  let hash = 2166136261;
  for (const char of normalizePath(repository)) hash = Math.imul(hash ^ char.codePointAt(0), 16777619);
  return `${name}-${(hash >>> 0).toString(16).slice(0, 8)}`;
}

const PICKER_SELECTION_KEY = "feature-spaces.picker-selection";

function notifyView(view, cx) {
  view.error = "";
  cx.notify();
}

function syncRepositoryFromPRInput(view) {
  const parsed = parsePullRequestReference(view.spacePRInput?.value());
  if (!parsed?.repo) return null;
  const match = matchRepositoryForPullRequest(parsed, view.repositories);
  if (match) {
    view.selectedSpaceRepository = match.repository.path;
  }
  return match;
}

export function initForm(view, cx) {
  view.mode = view.options.mode === "space" ? "space" : "feature";
  view.overlayId = view.options.overlay;
  view.parentFeatureId = view.options.parentFeatureId ?? null;
  view.parentSpaceId = view.options.parentSpaceId ?? null;
  view.parentWorktreePath = normalizePath(view.options.parentWorktreePath) || null;
  view.preferredBasePath = normalizePath(view.options.preferredBasePath) || null;
  view.featureBaseMode = "parent";
  view.appliedPickerToken = null;
  view.confirmRemoveRepo = null;
  view.parentBasesInitialized = false;
  view.repositoriesLoaded = false;
  view.features = [];
  view.busy = false;
  view.loadingRepos = false;
  view.error = "";
  view.status = "";
  view.repositories = [];
  view.selectedRepositories = new Set();
  view.baseIndex = {};
  view.selectedSpaceRepository = null;
  view.handle = cx.focus_handle();
  view.handle.focus();

  if (view.mode === "feature") {
    view.branchTouched = false;
    view.autoBranch = "";
    view.nameInput = InputState.new({ placeholder: "e.g. faster dashboards" });
    view.branchInput = InputState.new({ placeholder: "feature/faster-dashboards" });
    view.issueInput = InputState.new({ placeholder: "optional — issue URL or #123" });
    view.nameInput.on("change", (_event, cx) => {
      const next = defaultFeatureBranch(view.nameInput.value());
      if (!view.branchTouched) {
        view.autoBranch = next;
        view.branchInput.set_value(next);
      }
      notifyView(view, cx);
    });
    view.branchInput.on("change", (_event, cx) => {
      view.branchTouched = view.branchInput.value() !== view.autoBranch;
      notifyView(view, cx);
    });
    view.issueInput.on("change", (_event, cx) => notifyView(view, cx));
    view.nameInput.on("submit", (_event, cx) => submit(view, cx));
    view.branchInput.on("submit", (_event, cx) => submit(view, cx));
    view.issueInput.on("submit", (_event, cx) => submit(view, cx));
  } else {
    const allowedSources = new Set(["folder", "existing-worktree", "new-worktree", "pr"]);
    view.spaceSource = allowedSources.has(view.options.initialSource) ? view.options.initialSource : "folder";
    view.selectedWorktreePath = null;
    view.spaceNameInput = InputState.new({ placeholder: "optional — use the branch, PR, or folder name" });
    view.spacePathInput = InputState.new({ value: normalizePath(view.options.contextPath), placeholder: "choose a repository or folder" });
    view.spaceBranchInput = InputState.new({ placeholder: view.spaceSource === "pr" ? "optional — defaults to pr/<number>-<branch>" : "feature/my-branch" });
    view.spacePRInput = InputState.new({ placeholder: "PR URL, owner/repo#123, or #123" });
    view.spaceNameInput.on("change", (_event, cx) => notifyView(view, cx));
    view.spaceBranchInput.on("change", (_event, cx) => notifyView(view, cx));
    view.spacePRInput.on("change", (_event, cx) => {
      syncRepositoryFromPRInput(view);
      notifyView(view, cx);
    });
    view.spacePathInput.on("change", (_event, cx) => {
      if (view.spaceSource === "folder") {
        const value = pathKey(view.spacePathInput.value());
        view.selectedSpaceRepository = view.repositories.find((repository) => pathKey(repository.path) === value)?.path ?? null;
      }
      view.selectedWorktreePath = null;
      notifyView(view, cx);
    });
    view.spaceNameInput.on("submit", (_event, cx) => submit(view, cx));
    view.spacePathInput.on("submit", (_event, cx) => submit(view, cx));
    view.spaceBranchInput.on("submit", (_event, cx) => submit(view, cx));
    view.spacePRInput.on("submit", (_event, cx) => submit(view, cx));
  }

  if (checking()) return;
  cx.timer.after(100, () => {
    const initialInput = view.mode === "feature"
      ? view.nameInput
      : (view.spaceSource === "pr"
        ? view.spacePRInput
        : (view.spaceSource === "new-worktree" ? view.spaceBranchInput : view.spaceNameInput));
    initialInput.focus();
  });
  cx.spawn(async (cx) => loadRepositories(view, cx));
}

async function loadRepositories(view, cx) {
  view.loadingRepos = true;
  cx.notify();
  try {
    const { state } = await readRegistry(statePathFrom(view.options));
    view.features = state.features.filter((feature) => Array.isArray(feature.worktrees) && feature.worktrees.length > 0);
    const repoPaths = [...state.repositories];
    const seedPath = view.parentWorktreePath || view.preferredBasePath;
    if (seedPath) {
      const discovered = await discoverRepository(seedPath).catch(() => null);
      if (discovered?.repository && !repoPaths.some((item) => pathKey(item) === pathKey(discovered.repository))) {
        repoPaths.push(discovered.repository);
      }
    }
    const repositories = await Promise.all(repoPaths.map(async (repository) => {
      try {
        const [worktrees, remotes] = await Promise.all([
          listRepositoryWorktrees(repository),
          listRepositoryRemotes(repository),
        ]);
        return { path: repository, worktrees, remotes, error: "" };
      } catch (error) {
        return { path: repository, worktrees: [], remotes: [], error: String(error?.message ?? error) };
      }
    }));
    const initialLoad = !view.repositoriesLoaded;
    view.repositories = repositories;
    if (view.mode === "feature" && initialLoad) {
      if (view.parentFeatureId || view.preferredBasePath) {
        applyFeatureBaseMode(view, view.featureBaseMode, true);
        view.parentBasesInitialized = true;
      } else {
        const context = normalizePath(view.options.contextPath);
        const match = findWorktreeMatch(repositories, context);
        if (match) {
          view.selectedRepositories.add(match.repositoryPath);
          view.baseIndex[match.repositoryPath] = match.worktreeIndex;
        }
      }
    } else if (view.mode === "space" && initialLoad) {
      const targetPath = view.parentWorktreePath || normalizePath(view.options.contextPath);
      const match = findWorktreeMatch(repositories, targetPath);
      if (match) {
        view.selectedSpaceRepository = match.repositoryPath;
        view.selectedWorktreePath = match.worktree.path;
        view.baseIndex[match.repositoryPath] = match.worktreeIndex;
      }
    }
    if (view.mode === "space" && view.spaceSource === "pr") {
      syncRepositoryFromPRInput(view);
    }
    view.repositoriesLoaded = true;
    view.error = "";
  } catch (error) {
    view.error = String(error?.message ?? error);
  }
  view.loadingRepos = false;
  cx.notify();
}

function applyFeatureBaseMode(view, mode, resetSelection) {
  const parent = view.features.find((feature) => feature.id === view.parentFeatureId) ?? null;
  const plan = computeFeatureBasePlan({
    repositories: view.repositories,
    parentFeature: parent,
    preferredBasePath: view.preferredBasePath,
    mode,
  });
  view.featureBaseMode = mode;
  if (resetSelection && plan.selectedRepositoryPaths.length) {
    view.selectedRepositories = new Set(plan.selectedRepositoryPaths);
  } else {
    for (const path of plan.selectedRepositoryPaths) view.selectedRepositories.add(path);
  }
  for (const [repoPath, index] of Object.entries(plan.baseIndex)) {
    view.baseIndex[repoPath] = index;
  }
}

function selectParentBases(view, parentId, reset) {
  view.parentFeatureId = parentId;
  applyFeatureBaseMode(view, "parent", reset);
}

function resolveSpaceParentWorktreePath(view, allSpaces) {
  if (view.parentWorktreePath) return view.parentWorktreePath;
  if (!view.parentSpaceId) return null;
  const parentSpace = allSpaces.find((space) => space.id === view.parentSpaceId);
  if (parentSpace?.folder) return normalizePath(parentSpace.folder);
  const parentFeature = view.features.find((feature) => feature.id === view.parentSpaceId);
  if (parentFeature?.worktrees?.[0]) return normalizePath(parentFeature.worktrees[0]);
  return null;
}

function applyPickerSelection(view) {
  const selection = shared(PICKER_SELECTION_KEY);
  if (!selection || selection.owner !== view.overlayId || selection.token === view.appliedPickerToken) return;
  view.appliedPickerToken = selection.token;
  if (selection.kind === "worktree") {
    const repository = view.repositories.find((item) => pathKey(item.path) === pathKey(selection.repositoryPath));
    const index = repository?.worktrees.findIndex((item) => pathKey(item.path) === pathKey(selection.worktreePath)) ?? -1;
    if (repository && index >= 0) {
      view.baseIndex[repository.path] = index;
      if (view.mode === "feature") view.featureBaseMode = "custom";
    }
  } else if (selection.kind === "parent") {
    view.parentFeatureId = selection.featureId ?? null;
    if (view.parentFeatureId) selectParentBases(view, view.parentFeatureId, true);
    view.parentBasesInitialized = true;
  } else if (selection.kind === "space-parent") {
    view.parentSpaceId = selection.spaceId ?? null;
    view.parentWorktreePath = null;
    const targetPath = resolveSpaceParentWorktreePath(view, spaces());
    const match = findWorktreeMatch(view.repositories, targetPath);
    if (match && view.spaceSource === "new-worktree") {
      view.parentWorktreePath = match.worktree.path;
      view.selectedSpaceRepository = match.repositoryPath;
      view.baseIndex[match.repositoryPath] = match.worktreeIndex;
    }
  }
}

function pickerAnchor(view) {
  if (view.dialogBounds) {
    const triggerY = view.lastTriggerBounds?.y ?? view.dialogBounds.y;
    const minY = view.dialogBounds.y;
    const maxY = Math.max(minY, view.dialogBounds.y + view.dialogBounds.height - 140);
    return {
      x: Math.round(view.dialogBounds.x + view.dialogBounds.width + 12),
      y: Math.round(Math.min(maxY, Math.max(minY, triggerY - 12))),
    };
  }
  if (view.lastTriggerBounds) {
    return {
      x: Math.round(view.lastTriggerBounds.x + view.lastTriggerBounds.width + 12),
      y: Math.round(Math.max(8, view.lastTriggerBounds.y - 12)),
    };
  }
  return "pointer";
}

function trackDialogBounds(view) {
  return (event) => {
    if (event?.bounds) view.dialogBounds = event.bounds;
  };
}

function trackTriggerBounds(view) {
  return (event) => {
    if (event?.bounds) view.lastTriggerBounds = event.bounds;
  };
}

function openSpaceParentPicker(view) {
  const allSpaces = spaces();
  const folders = preferences().spaceFolders;
  const featureList = view.features ?? [];
  openOverlay({
    mod: "feature-spaces",
    kind: "popup",
    at: pickerAnchor(view),
    width: 340,
    height: Math.min(400, 84 + (folders.length + featureList.length + allSpaces.length) * 42),
    props: {
      mode: "space-parent-picker",
      ownerOverlay: view.overlayId,
      folders,
      features: featureList.map((feature) => ({ id: feature.id, name: feature.name })),
      spaces: allSpaces.map((space) => ({ id: space.id, name: space.name, folder: space.folder })),
      selectedSpaceId: view.parentSpaceId,
    },
  });
}

function openWorktreePicker(view, repository) {
  const current = repository.worktrees[view.baseIndex[repository.path] ?? 0];
  openOverlay({
    mod: "feature-spaces",
    kind: "popup",
    at: pickerAnchor(view),
    width: 440,
    height: Math.min(440, 72 + repository.worktrees.length * 48),
    props: {
      mode: "worktree-picker",
      ownerOverlay: view.overlayId,
      repositoryPath: repository.path,
      repositoryName: repoLabel(repository.path),
      worktrees: repository.worktrees,
      selectedPath: current?.path ?? null,
    },
  });
}

function openParentPicker(view) {
  openOverlay({
    mod: "feature-spaces",
    kind: "popup",
    at: pickerAnchor(view),
    width: 340,
    height: Math.min(360, 74 + view.features.length * 42),
    props: {
      mode: "parent-picker",
      ownerOverlay: view.overlayId,
      features: view.features,
      selectedFeatureId: view.parentFeatureId,
    },
  });
}

export function initPicker(view, cx) {
  view.mode = view.options.mode;
  view.handle = cx.focus_handle();
  view.handle.focus();
}

function choosePickerItem(view, selection) {
  setShared(PICKER_SELECTION_KEY, {
    ...selection,
    owner: view.options.ownerOverlay,
    token: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  });
  close(view);
}

export function renderPicker(view) {
  const t = theme();
  if (view.mode === "worktree-picker") {
    const worktrees = view.options.worktrees ?? [];
    const rows = worktrees.map((worktree, index) => {
      const selected = pathKey(worktree.path) === pathKey(view.options.selectedPath);
      return h_flex().id(`base-worktree-${index}`).min_h(42).flex_none().px(8).gap(8).items_center().rounded(7).cursor_pointer()
        .bg(selected ? t.selected : t.popover)
        .hover((style) => style.bg(t.hover))
        .on_click(() => choosePickerItem(view, {
          kind: "worktree",
          repositoryPath: view.options.repositoryPath,
          worktreePath: worktree.path,
        }))
        .child(svg("mods/workspace-chrome/branch.svg").size(13).text_color(t.dim))
        .child(v_flex().flex_1().min_w(0).gap(2)
          .child(div().truncate().text_size(11).child(branchLabel(worktree)))
          .child(div().truncate().text_size(9.5).text_color(t.dim).child(worktree.path)))
        .when(selected, (row) => row.child(svg("mods/workspace-chrome/check.svg").size(12).text_color(t.accent)));
    });
    return v_flex().id("worktree-picker").size_full().min_h(0).p(9).gap(4).bg(t.popover).text_color(t.foreground)
      .child(div().px(8).py(5).text_size(11).font_medium().child(`Base worktree · ${view.options.repositoryName}`))
      .child(v_flex().flex_1().min_h(0).overflow_y_scrollbar().mode("always").children(rows));
  }
  if (view.mode === "space-parent-picker") {
    const targetSpaceIds = Array.isArray(view.options.targetSpaceIds) && view.options.targetSpaceIds.length
      ? view.options.targetSpaceIds
      : (view.options.targetSpaceId ? [view.options.targetSpaceId] : []);
    const targetSet = new Set(targetSpaceIds);
    const currentPrefs = preferences();
    const currentParents = currentPrefs.spaceParents;
    const allowedParent = (candidateId) => {
      if (!targetSpaceIds.length) return true;
      if (targetSet.has(candidateId)) return false;
      return targetSpaceIds.every((id) => !wouldIntroduceCycle(currentParents, id, candidateId));
    };
    const folders = (view.options.folders ?? currentPrefs.spaceFolders ?? []).filter((folder) => allowedParent(folder.id));
    const featureList = (view.options.features ?? []).filter((feature) => allowedParent(feature.id));
    const spaceList = (view.options.spaces ?? []).filter((space) => allowedParent(space.id));
    const choices = [
      { id: null, name: "No folder · top-level", subtitle: "", kind: "none" },
      ...folders.map((folder) => ({ id: folder.id, name: folder.name, subtitle: "Folder", kind: "folder" })),
      ...featureList.map((feature) => ({ id: feature.id, name: feature.name, subtitle: "Feature group", kind: "feature" })),
      ...spaceList.map((space) => ({ id: space.id, name: space.name, subtitle: space.folder || "Space", kind: "space" })),
    ];
    const rows = choices.map((choice, index) => {
      const selected = view.options.selectedSpaceId !== undefined && choice.id === view.options.selectedSpaceId;
      const icon = choice.kind === "folder" ? "folder" : (choice.kind === "space" || choice.kind === "feature") ? "layers" : "x";
      return h_flex().id(`parent-space-${index}`).min_h(38).flex_none().px(8).gap(8).items_center().rounded(7).cursor_pointer()
        .bg(selected ? t.selected : t.popover)
        .hover((style) => style.bg(t.hover))
        .on_click(() => {
          if (targetSpaceIds.length) {
            const moved = moveSpacesToParent(targetSpaceIds, choice.id);
            if (targetSpaceIds.length > 1) {
              signalClearSelection();
              notify({
                title: choice.id ? `Moved to ${choice.name}` : "Moved to top-level",
                body: `${moved} space${moved === 1 ? "" : "s"}`,
                level: "success",
              });
            }
            close(view);
            return;
          }
          choosePickerItem(view, { kind: "space-parent", spaceId: choice.id });
        })
        .child(svg(`mods/workspace-chrome/${icon}.svg`).size(13).text_color(choice.kind === "folder" ? (currentPrefs.folderColors[choice.id] ?? t.muted) : t.dim))
        .child(v_flex().flex_1().min_w(0).gap(1)
          .child(div().truncate().text_size(11).child(choice.name))
          .when(Boolean(choice.subtitle), (el) => el.child(div().truncate().text_size(9.5).text_color(t.dim).child(choice.subtitle))))
        .when(selected, (row) => row.child(svg("mods/workspace-chrome/check.svg").size(12).text_color(t.accent)));
    });
    const heading = targetSpaceIds.length > 1
      ? `Move ${targetSpaceIds.length} spaces to folder`
      : "Move to folder or parent";
    return v_flex().id("parent-space-picker").size_full().min_h(0).p(9).gap(4).bg(t.popover).text_color(t.foreground)
      .child(div().px(8).py(5).text_size(11).font_medium().child(heading))
      .child(v_flex().flex_1().min_h(0).overflow_y_scrollbar().mode("always").children(rows));
  }
  const features = view.options.features ?? [];
  const choices = [{ id: null, name: "No parent · top-level feature", worktrees: [] }, ...features];
  const rows = choices.map((feature, index) => {
    const selected = feature.id === view.options.selectedFeatureId;
    return h_flex().id(`parent-feature-${index}`).min_h(38).flex_none().px(8).gap(8).items_center().rounded(7).cursor_pointer()
      .bg(selected ? t.selected : t.popover)
      .hover((style) => style.bg(t.hover))
      .on_click(() => choosePickerItem(view, { kind: "parent", featureId: feature.id }))
      .child(svg("mods/workspace-chrome/layers.svg").size(13).text_color(t.dim))
      .child(div().flex_1().min_w(0).truncate().text_size(11).child(feature.name))
      .when(selected, (row) => row.child(svg("mods/workspace-chrome/check.svg").size(12).text_color(t.accent)));
  });
  return v_flex().id("parent-feature-picker").size_full().min_h(0).p(9).gap(4).bg(t.popover).text_color(t.foreground)
    .child(div().px(8).py(5).text_size(11).font_medium().child("Nest under feature"))
    .child(v_flex().flex_1().min_h(0).overflow_y_scrollbar().mode("always").children(rows));
}

function close(view) {
  const id = props()?.overlay;
  if (id) closeOverlay(id);
}

function key(view, event, cx) {
  if (event.key === "escape") {
    close(view);
    cx.stop_propagation();
  }
}

function submit(view, cx) {
  if (view.busy) return;
  cx.spawn(async (cx) => view.mode === "feature" ? createFeature(view, cx) : createSpace(view, cx));
}

async function addRepository(view, cx) {
  if (view.busy) return;
  try {
    const directory = await pickFolder({ prompt: "Choose a Git repository" });
    if (!directory) return;
    const discovered = await discoverRepository(directory);
    await updateRegistry(statePathFrom(view.options), (state) => ({
      ...state,
      repositories: [...new Set([...state.repositories, discovered.repository])],
    }));
    await loadRepositories(view, cx);
    if (view.mode === "space") {
      view.spacePathInput.set_value(discovered.repository);
      view.selectedSpaceRepository = discovered.repository;
      if (view.spaceSource === "existing-worktree") view.selectedWorktreePath = discovered.worktrees[0]?.path ?? null;
      if (view.spaceSource === "pr") syncRepositoryFromPRInput(view);
    }
  } catch (error) {
    view.error = String(error?.message ?? error);
    cx.notify();
  }
}

function chooseFolder(view, cx) {
  cx.spawn(async (cx) => {
    try {
      const directory = await pickFolder({ prompt: "Choose a folder for the new space" });
      if (!directory) return;
      view.spacePathInput.set_value(directory);
      view.selectedSpaceRepository = null;
      view.selectedWorktreePath = null;
      view.error = "";
    } catch (error) {
      view.error = String(error?.message ?? error);
    }
    cx.notify();
  });
}

function selectRepository(view, repository, cx) {
  if (view.mode === "feature") {
    if (view.selectedRepositories.has(repository.path)) view.selectedRepositories.delete(repository.path);
    else view.selectedRepositories.add(repository.path);
    cx.notify();
    return;
  }
  view.spacePathInput.set_value(repository.path);
  view.selectedSpaceRepository = repository.path;
  if (view.spaceSource === "existing-worktree") {
    view.selectedWorktreePath = repository.worktrees[view.baseIndex[repository.path] ?? 0]?.path ?? null;
  }
  view.error = "";
  cx.notify();
}

function chooseSpaceSource(view, source, cx) {
  view.spaceSource = source;
  if (source === "pr") {
    syncRepositoryFromPRInput(view);
    view.error = "";
    cx.notify();
    view.spacePRInput?.focus();
    return;
  }
  if (source !== "folder" && !view.selectedSpaceRepository) {
    const repository = view.repositories.find((item) => item.worktrees.length > 0) ?? view.repositories[0];
    if (repository) view.selectedSpaceRepository = repository.path;
  }
  if (source === "existing-worktree") {
    const repository = view.repositories.find((item) => item.path === view.selectedSpaceRepository);
    view.selectedWorktreePath = repository?.worktrees[view.baseIndex[repository.path] ?? 0]?.path ?? null;
  }
  view.error = "";
  cx.notify();
}

function selectExistingWorktree(view, worktree, cx) {
  view.selectedWorktreePath = worktree.path;
  const repository = view.repositories.find((item) => item.path === view.selectedSpaceRepository);
  const index = repository?.worktrees.findIndex((item) => pathKey(item.path) === pathKey(worktree.path)) ?? -1;
  if (index >= 0) view.baseIndex[repository.path] = index;
  cx.notify();
}

async function removeRepository(view, repository, cx) {
  if (view.busy) return;
  try {
    await updateRegistry(statePathFrom(view.options), (state) => ({
      ...state,
      repositories: state.repositories.filter((path) => pathKey(path) !== pathKey(repository.path)),
    }));
    view.selectedRepositories.delete(repository.path);
    delete view.baseIndex[repository.path];
    if (pathKey(view.selectedSpaceRepository) === pathKey(repository.path)) {
      view.selectedSpaceRepository = null;
      view.selectedWorktreePath = null;
    }
    view.confirmRemoveRepo = null;
    await loadRepositories(view, cx);
  } catch (error) {
    view.error = String(error?.message ?? error);
    cx.notify();
  }
}

function repoRow(view, repository, t, index) {
  const selected = view.mode === "feature"
    ? view.selectedRepositories.has(repository.path)
    : view.selectedSpaceRepository === repository.path;
  const base = repository.worktrees[view.baseIndex[repository.path] ?? 0];
  const removing = view.confirmRemoveRepo === repository.path;
  const removeControl = removing
    ? h_flex().flex_none().gap(3).items_center()
      .child(button(`repo-remove-confirm-${index}`, "remove", t, (_event, cx) => { cx.stop_propagation(); cx.spawn(async (cx) => removeRepository(view, repository, cx)); }))
      .child(button(`repo-remove-cancel-${index}`, "×", t, (_event, cx) => { cx.stop_propagation(); view.confirmRemoveRepo = null; cx.notify(); }))
    : h_flex().id(`repo-remove-${index}`).size(24).flex_none().items_center().justify_center().rounded(6).cursor_pointer()
      .text_color(t.dim).hover((style) => style.bg(t.hover).text_color(t.blocked))
      .tooltip("remove from the repository list; existing worktrees are untouched")
      .on_click((_event, cx) => { cx.stop_propagation(); view.confirmRemoveRepo = repository.path; cx.notify(); })
      .child(svg("mods/workspace-chrome/x.svg").size(12));
  const primaryRemote = repository.remotes?.find((item) => item.name === "origin") ?? repository.remotes?.[0] ?? null;
  const repoSubtitle = repository.error
    || [
      primaryRemote?.repo,
      `${repository.worktrees.length} usable worktree${repository.worktrees.length === 1 ? "" : "s"}`,
      repository.path,
    ].filter(Boolean).join(" · ");
  return h_flex().id(`repo-option-${index}`).min_h(view.mode === "feature" ? 61 : 48).flex_none()
    .px(9).py(6).gap(9).items_center().rounded(8).cursor_pointer()
    .border_1().border_color(selected ? t.accent : t.border).bg(selected ? t.selected : t.raised)
    .hover((style) => style.bg(t.hover))
    .on_click((_event, cx) => selectRepository(view, repository, cx))
    .child(div().size(17).flex_none().rounded(4).border_1().border_color(selected ? t.accent : t.dim)
      .bg(selected ? t.accent : t.background).items_center().justify_center().text_size(11).text_color(t.accent_foreground)
      .child(selected ? "✓" : ""))
    .child(v_flex().flex_1().min_w(0).gap(2)
      .child(div().truncate().text_size(12).text_color(t.foreground).child(repoLabel(repository.path)))
      .child(div().truncate().text_size(10).text_color(repository.error ? t.blocked : t.dim)
        .child(repoSubtitle)))
    .when((view.mode === "feature" || (view.mode === "space" && view.spaceSource === "new-worktree")) && selected && Boolean(base), (row) => row.child(
      h_flex().id(`base-${index}`).h(26).px(7).gap(4).items_center().rounded(6).cursor_pointer()
        .bg(t.background).text_size(10).text_color(t.muted).tooltip(`${base.path}\nclick to choose a base worktree`)
        .on_mouse_down("left", trackTriggerBounds(view))
        .on_click((_event, cx) => { cx.stop_propagation(); openWorktreePicker(view, repository); })
        .child("base:").child(div().max_w(150).truncate().child(branchLabel(base)))
        .child(svg("mods/workspace-chrome/chevron-down.svg").size(10).text_color(t.dim)),
    ))
    .child(removeControl);
}

function resolveFolderPath(value) {
  const input = String(value ?? "").trim().replace(/\\/g, "/");
  if (input === "~") return normalizePath(home());
  if (input.startsWith("~/")) return joinPath(home(), input.slice(2));
  if (!input.startsWith("/") && !/^[A-Za-z]:\//.test(input)) {
    throw new Error("use an absolute path or choose a folder");
  }
  return normalizePath(input);
}

async function createSpace(view, cx) {
  view.busy = true;
  view.error = "";
  view.status = "preparing space…";
  cx.notify();
  try {
    let folder;
    let suggestedName = "";
    let pullRequest = null;
    if (view.spaceSource === "folder") {
      folder = resolveFolderPath(view.spacePathInput.value());
      if (!folder) throw new Error("choose a repository or folder");
      const isDirectory = await exec("test", ["-d", folder]);
      if (isDirectory.code !== 0) throw new Error(`that folder does not exist: ${folder}`);
    } else if (view.spaceSource === "pr") {
      const prReference = view.spacePRInput.value().trim();
      if (!prReference) throw new Error("enter a GitHub PR URL, owner/repo#123, or PR number");
      view.status = "matching repository…";
      cx.notify();
      // wait for registered repositories if the user pasted and submitted before initial load finished
      if (!view.repositoriesLoaded) await loadRepositories(view, cx);
      const extraDirs = [
        ...spaces().filter((item) => !item.machine && item.folder).map((item) => item.folder),
        ...(view.options.contextPath ? [view.options.contextPath] : []),
      ];
      const resolved = await resolveRepositoryForPullRequest({
        reference: prReference,
        repositories: view.repositories,
        selectedRepositoryPath: view.selectedSpaceRepository,
        extraDirs,
      });
      const currentWorktrees = await listRepositoryWorktrees(resolved.repository.path);
      const parent = currentWorktrees[0];
      if (!parent) throw new Error(`no usable worktree found in ${repoLabel(resolved.repository.path)}`);
      const worktreeRoot = await worktreesDirectory(view.options);
      const knownPaths = [...new Set([...view.repositories.map((item) => item.path), resolved.repository.path])];
      const repoFolder = repoFolderName(resolved.repository.path, knownPaths);
      const branch = view.spaceBranchInput.value().trim();
      view.status = `fetching PR #${resolved.parsed.number} in ${repoLabel(resolved.repository.path)}…`;
      cx.notify();
      const worktree = await createWorktreeFromPR(parent, prReference, branch, worktreeRoot, repoFolder, {
        preferredRemote: resolved.remote?.name,
      });
      folder = worktree.path;
      pullRequest = worktree.pullRequest ?? null;
      suggestedName = `${repoLabel(resolved.repository.path)} · PR #${pullRequest.number}`;
      await updateRegistry(statePathFrom(view.options), (state) => ({
        ...state,
        repositories: [...new Set([...state.repositories, resolved.repository.path])],
        worktreeParents: { ...state.worktreeParents, [worktree.path]: parent.path },
      }));
    } else {
      const repository = view.repositories.find((item) => pathKey(item.path) === pathKey(view.selectedSpaceRepository));
      if (!repository) throw new Error("select a registered repository");
      if (repository.error || repository.worktrees.length === 0) throw new Error("the selected repository has no usable worktrees");
      if (view.spaceSource === "existing-worktree") {
        const worktree = repository.worktrees.find((item) => pathKey(item.path) === pathKey(view.selectedWorktreePath));
        if (!worktree) throw new Error("select an existing worktree");
        folder = worktree.path;
        suggestedName = `${repoLabel(repository.path)} · ${branchLabel(worktree)}`;
      } else {
        const selectedBase = repository.worktrees[view.baseIndex[repository.path] ?? 0];
        const currentWorktrees = await listRepositoryWorktrees(repository.path);
        const parent = currentWorktrees.find((item) => pathKey(item.path) === pathKey(selectedBase?.path));
        if (!parent) throw new Error("the selected base worktree changed; reopen the form and try again");
        const worktreeRoot = await worktreesDirectory(view.options);
        const repoFolder = repoFolderName(repository.path, view.repositories.map((item) => item.path));
        const branch = view.spaceBranchInput.value().trim();
        if (!branch) throw new Error("enter a branch name");
        view.status = "creating worktree…";
        cx.notify();
        const worktree = await createChildWorktree(parent, branch, worktreeRoot, repoFolder);
        folder = worktree.path;
        suggestedName = `${repoLabel(repository.path)} · ${worktree.branch}`;
        await updateRegistry(statePathFrom(view.options), (state) => ({
          ...state,
          repositories: [...new Set([...state.repositories, repository.path])],
          worktreeParents: { ...state.worktreeParents, [worktree.path]: parent.path },
        }));
      }
    }
    const name = view.spaceNameInput.value().trim() || suggestedName;
    const existingIds = spaces().map((item) => item.id);
    if (view.parentSpaceId) {
      recordPendingSpaceParent({ parentId: view.parentSpaceId, folder, name, existingIds });
    }
    view.status = "opening space…";
    cx.notify();
    close(view);
    run("space.new", { folder, ...(name ? { name } : {}), ...newSpaceAgentArgs(layoutOptions()) });
    if (view.parentSpaceId) consumePendingSpaceParent(spaces());
    run("feature-spaces.refresh");
    notify({
      title: pullRequest ? `Space created from PR #${pullRequest.number}` : "Space created",
      body: name || folder,
      level: "success",
    });
  } catch (error) {
    view.error = String(error?.message ?? error);
    view.status = "";
    view.busy = false;
    cx.notify();
  }
}

function attachCreatedWorktree(state, feature, parent, worktree) {
  const existing = state.features.some((item) => item.id === feature.id);
  const features = existing
    ? state.features.map((item) => item.id === feature.id
      ? { ...item, worktrees: [...new Set([...(item.worktrees ?? []), worktree.path])] }
      : item)
    : [...state.features, { ...feature, worktrees: [worktree.path] }];
  return {
    ...state,
    repositories: [...new Set([...state.repositories, parent.repository])],
    features,
    worktreeParents: { ...state.worktreeParents, [worktree.path]: parent.path },
  };
}

async function createFeature(view, cx) {
  const name = view.nameInput.value().trim();
  const branch = view.branchInput.value().trim() || defaultFeatureBranch(name);
  const issueReference = view.issueInput.value().trim();
  const selected = view.repositories.filter((repository) => view.selectedRepositories.has(repository.path));
  if (!name) { view.error = "Enter a feature name."; cx.notify(); return; }
  if (selected.length === 0) { view.error = "Select at least one repository."; cx.notify(); return; }
  if (selected.some((repository) => repository.error || repository.worktrees.length === 0)) {
    view.error = "Each selected repository needs at least one usable worktree."; cx.notify(); return;
  }
  if (window()?.platform === "windows") {
    view.error = "feature worktree creation with shared symlinks is not supported on Windows in this trial";
    cx.notify();
    return;
  }

  view.busy = true;
  view.error = "";
  view.status = "checking repositories…";
  cx.notify();
  const created = [];
  let feature = null;
  let creationError = null;
  let contextError = null;
  let rootPath = null;

  try {
    const statePath = statePathFrom(view.options);
    const { state } = await readRegistry(statePath);
    if (state.features.some((item) => String(item.name).toLowerCase() === name.toLowerCase())) {
      throw new Error(`a feature named “${name}” already exists`);
    }
    const parents = [];
    for (const repository of selected) {
      const selectedIndex = view.baseIndex[repository.path] ?? 0;
      const chosen = repository.worktrees[selectedIndex] ?? repository.worktrees[0];
      const current = await listRepositoryWorktrees(repository.path);
      const parent = current.find((worktree) => worktree.path === chosen.path);
      if (!parent) throw new Error(`base worktree changed for ${repoLabel(repository.path)}; reopen the form and try again`);
      await validateBranch(parent, branch);
      parents.push(parent);
    }
    const issue = issueReference ? await resolveGitHubIssue(issueReference, parents[0].path) : null;

    const worktreeRoot = await worktreesDirectory(view.options);
    const featuresDirectory = normalizePath(view.options.featuresDirectory) || joinPath(home(), ".herdr/features");
    const id = createFeatureId(name, state);
    feature = { id, name, worktrees: [], rootPath: null, workspaceAnchorPath: null, workspaceId: null };
    const repoFolders = selected.map((repository) => repository.path);

    for (const parent of parents) {
      view.status = `creating ${branch} in ${repoLabel(parent.repository)}…`;
      cx.notify();
      try {
        const worktree = await createChildWorktree(
          parent,
          branch,
          worktreeRoot,
          repoFolderName(parent.repository, repoFolders),
        );
        created.push({ parent, worktree });
        await updateRegistry(statePath, (current) => attachCreatedWorktree(current, feature, parent, worktree));
      } catch (error) {
        creationError = error;
        break;
      }
    }
    if (!created.length) throw creationError ?? new Error("no worktrees were created");
    const currentPreferences = preferences();
    const featureParents = { ...currentPreferences.featureParents };
    const featureIssues = { ...currentPreferences.featureIssues };
    if (view.parentFeatureId) featureParents[feature.id] = view.parentFeatureId;
    if (issue) featureIssues[feature.id] = issue;
    savePreferences({ ...currentPreferences, featureParents, featureIssues });

    const createdRepositoryCount = new Set(created.map(({ parent }) => pathKey(parent.repository))).size;
    if (createdRepositoryCount > 1) {
      try {
        rootPath = defaultFeatureRoot(featuresDirectory, feature);
        await createFeatureRoot({
          rootPath,
          feature,
          members: created.map(({ worktree }) => worktree),
          featuresDirectory,
        });
        await updateRegistry(statePath, (current) => ({
          ...current,
          features: current.features.map((item) => item.id === feature.id ? { ...item, rootPath } : item),
        }));
      } catch (error) {
        contextError = error;
        rootPath = null;
      }
    }

    close(view);
    const agentArgs = newSpaceAgentArgs(layoutOptions());
    for (const { worktree } of created) {
      run("space.new", {
        name: `${basename(worktree.repository)} · ${worktree.branch}`,
        folder: worktree.path,
        focus: false,
        ...agentArgs,
      });
    }
    if (rootPath) run("space.new", { name: "shared context", folder: rootPath, focus: false, ...agentArgs });
    run("feature-spaces.refresh");

    const details = [];
    if (creationError) details.push(`created in ${created.length}/${selected.length} repositories; ${creationError.message}`);
    if (contextError) details.push(`worktrees created, but shared context setup failed: ${contextError.message}`);
    notify({
      title: creationError || contextError ? `Feature “${name}” created with warnings` : `Feature “${name}” created`,
      body: details.join(" · ") || (createdRepositoryCount > 1
        ? `${created.length} repository worktrees and a shared context space are ready.`
        : `${created.length} repository worktree${created.length === 1 ? " is" : "s are"} ready.`),
      level: creationError || contextError ? "warning" : "success",
    });
  } catch (error) {
    view.error = String(error?.message ?? error);
  } finally {
    view.busy = false;
    view.status = "";
    cx.notify();
  }
}

function field(label, state, t) {
  return v_flex().flex_none().gap(5)
    .child(div().text_size(11.5).text_color(t.dim).child(label))
    .child(inputField(state, t));
}

function renderFeature(view, t) {
  applyPickerSelection(view);
  const selectedCount = view.selectedRepositories.size;
  const parent = view.features.find((feature) => feature.id === view.parentFeatureId);
  const parentLabel = parent?.name ?? "No parent · top-level feature";
  const parentPlan = computeFeatureBasePlan({
    repositories: view.repositories,
    parentFeature: parent,
    preferredBasePath: view.preferredBasePath,
    mode: "parent",
  });
  const hasParentWorktreeBase = parentPlan.parentWorktreeCount > 0;
  const matchesParentBases = hasParentWorktreeBase
    && Object.entries(parentPlan.baseIndex).every(([repoPath, index]) => (view.baseIndex[repoPath] ?? 0) === index);
  const repositories = view.repositories.map((repository, index) => repoRow(view, repository, t, index));
  const empty = view.loadingRepos
    ? div().px(10).py(12).text_size(11).text_color(t.dim).child("Loading registered repositories…")
    : div().px(10).py(12).text_size(11).text_color(t.dim).child("No repositories registered. Add one to get started.");
  return v_flex().id("feature-spaces-create").track_focus(view.handle).on_key_down((event, cx) => key(view, event, cx))
    .on_mouse_move(trackDialogBounds(view))
    .on_mouse_down("left", trackDialogBounds(view))
    .size_full().min_h(0).p(18).gap(12).bg(t.popover).text_color(t.foreground)
    .child(h_flex().items_center().child(div().flex_1().text_size(16).font_semibold().child("New feature group"))
      .child(div().text_size(11).text_color(t.dim).child("Esc to cancel")))
    .child(div().text_size(11.5).text_color(t.muted).child("Shared context is created only when the feature spans multiple repositories."))
    .child(field("Feature name", view.nameInput, t))
    .child(field("Branch in each repository (defaults from the feature name)", view.branchInput, t))
    .child(field("GitHub issue (optional)", view.issueInput, t))
    .child(h_flex().h(30).flex_none().items_center().gap(8)
      .child(div().flex_1().text_size(11).text_color(t.dim).child("Nested under"))
      .child(button("feature-parent-picker", parentLabel, t, (_event, cx) => { cx.stop_propagation(); openParentPicker(view); })
        .on_mouse_down("left", trackTriggerBounds(view))))
    .when(hasParentWorktreeBase, (el) => el.child(h_flex().h(30).flex_none().items_center().gap(6)
      .child(div().flex_1().text_size(11).text_color(t.dim).child("Worktree base"))
      .child(button(
        "feature-base-parent",
        "Branch off parent",
        t,
        (_event, cx) => { applyFeatureBaseMode(view, "parent", false); cx.notify(); },
        matchesParentBases,
        "Create each worktree from the parent worktree's current branch",
      ))
      .child(button(
        "feature-base-primary",
        "Selected base",
        t,
        (_event, cx) => { applyFeatureBaseMode(view, "primary", false); cx.notify(); },
        !matchesParentBases,
        "Branch from each repository's primary worktree (or click base: on any repo below)",
      ))))
    .child(h_flex().h(26).flex_none().items_center()
      .child(div().flex_1().text_size(11.5).font_medium().child(`Repositories · ${selectedCount} selected`))
      .child(button("repo-add", "+ add repository", t, (_event, cx) => cx.spawn(async (cx) => addRepository(view, cx)))))
    .child(v_flex().flex_1().min_h(0).gap(5).overflow_y_scrollbar().mode("always")
      .children(repositories.length ? repositories : [empty]))
    .when(Boolean(view.status), (el) => el.child(div().text_size(11).text_color(t.accent).child(view.status)))
    .when(Boolean(view.error), (el) => el.child(div().text_size(11).text_color(t.blocked).child(view.error)))
    .child(h_flex().pt(3).gap(8).justify_end()
      .child(button("feature-cancel", "Cancel", t, () => close(view)))
      .child(button("feature-create", view.busy ? "Creating…" : "Create feature", t, (_event, cx) => submit(view, cx), true)));
}

function renderSpace(view, t) {
  applyPickerSelection(view);
  const allSpaces = spaces();
  const prefs = preferences();
  const parentLabel = resolveParentLabel({
    parentId: view.parentSpaceId,
    folders: prefs.spaceFolders,
    spaces: allSpaces,
    features: view.features,
  });
  const rows = view.repositories.map((repository, index) => repoRow(view, repository, t, index));
  const selectedRepository = view.repositories.find((item) => pathKey(item.path) === pathKey(view.selectedSpaceRepository));
  const parentMatch = findWorktreeMatch(view.repositories, resolveSpaceParentWorktreePath(view, allSpaces));
  const primaryIdx = selectedRepository ? primaryWorktreeIndex(selectedRepository.worktrees) : 0;
  const currentBaseIdx = selectedRepository ? (view.baseIndex[selectedRepository.path] ?? primaryIdx) : 0;
  const currentBase = selectedRepository?.worktrees?.[currentBaseIdx] ?? null;
  const primaryBase = selectedRepository?.worktrees?.[primaryIdx] ?? null;
  const hasDistinctParentBase = Boolean(
    selectedRepository
    && parentMatch
    && pathKey(parentMatch.repositoryPath) === pathKey(selectedRepository.path)
    && parentMatch.worktreeIndex !== primaryIdx,
  );
  const onParentBase = hasDistinctParentBase && currentBaseIdx === parentMatch.worktreeIndex;
  const onPrimaryBase = hasDistinctParentBase && currentBaseIdx === primaryIdx;
  const onOtherBase = hasDistinctParentBase && !onParentBase && !onPrimaryBase;
  const selectedWorktrees = selectedRepository?.worktrees ?? [];
  const worktreeRows = selectedWorktrees.map((worktree, index) => {
    const selected = pathKey(worktree.path) === pathKey(view.selectedWorktreePath);
    return h_flex().id(`space-worktree-${index}`).min_h(42).flex_none().px(9).gap(8).items_center().rounded(8).cursor_pointer()
      .border_1().border_color(selected ? t.accent : t.border).bg(selected ? t.selected : t.raised)
      .hover((style) => style.bg(t.hover))
      .on_click((_event, cx) => selectExistingWorktree(view, worktree, cx))
      .child(svg("mods/workspace-chrome/branch.svg").size(13).text_color(t.dim))
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(div().truncate().text_size(11).text_color(t.foreground).child(branchLabel(worktree)))
        .child(div().truncate().text_size(9.5).text_color(t.dim).child(worktree.path)))
      .when(selected, (row) => row.child(svg("mods/workspace-chrome/check.svg").size(12).text_color(t.accent)));
  });
  const contents = [...rows];
  if (view.spaceSource === "existing-worktree") {
    contents.push(div().h(25).flex_none().px(8).items_center().text_size(10.5).text_color(t.dim).child("Choose an existing worktree"));
    contents.push(...(worktreeRows.length ? worktreeRows : [div().px(10).py(12).text_size(11).text_color(t.dim).child("This repository has no usable worktrees.")]));
  }
  const modeButton = (id, label, source) => button(id, label, t, (_event, cx) => chooseSpaceSource(view, source, cx), view.spaceSource === source);
  const prInputRaw = view.spacePRInput.value().trim();
  const parsedPR = view.spaceSource === "pr" ? parsePullRequestReference(prInputRaw) : null;
  const matchedPRRepo = parsedPR?.repo ? matchRepositoryForPullRequest(parsedPR, view.repositories) : null;
  let prHintText = "Paste a GitHub PR URL or owner/repo#123 — Herdr matches the local repo and creates a worktree.";
  let prHintColor = t.dim;
  let prMatched = false;
  if (view.spaceSource === "pr" && prInputRaw) {
    if (!parsedPR) {
      prHintText = "Enter a GitHub PR URL, owner/repo#123, or PR number.";
      prHintColor = t.blocked;
    } else if (parsedPR.repo && matchedPRRepo) {
      prMatched = true;
      prHintText = `Matched ${repoLabel(matchedPRRepo.repository.path)} (${parsedPR.repo} via ${matchedPRRepo.remote.name}) · PR #${parsedPR.number}`;
      prHintColor = t.accent;
    } else if (parsedPR.repo) {
      prHintText = `${parsedPR.repo} isn't registered yet — sibling repo folders will be checked on create, or click “+ register”.`;
      prHintColor = t.muted;
    } else if (selectedRepository) {
      prHintText = `Using selected repo ${repoLabel(selectedRepository.path)} for PR #${parsedPR.number} — or paste a full PR URL to auto-match.`;
      prHintColor = t.muted;
    } else {
      prHintText = `Select a repository below for PR #${parsedPR.number}, or paste a full PR URL / owner/repo#123.`;
      prHintColor = t.muted;
    }
  }
  const repoHeading = view.spaceSource === "folder"
    ? "Registered repositories · click to use a repository folder"
    : view.spaceSource === "pr"
      ? (prMatched ? "Repository · auto-matched from PR" : "Registered repositories · auto-matched from PR URL")
      : "Select a repository";
  return v_flex().id("regular-space-create").track_focus(view.handle).on_key_down((event, cx) => key(view, event, cx))
    .on_mouse_move(trackDialogBounds(view))
    .on_mouse_down("left", trackDialogBounds(view))
    .size_full().min_h(0).p(18).gap(10).bg(t.popover).text_color(t.foreground)
    .child(h_flex().items_center().child(div().flex_1().text_size(16).font_semibold().child("New space"))
      .child(div().text_size(11).text_color(t.dim).child("Esc to cancel")))
    .child(h_flex().gap(6)
      .child(modeButton("space-source-folder", "Folder", "folder"))
      .child(modeButton("space-source-existing", "Existing worktree", "existing-worktree"))
      .child(modeButton("space-source-new", "New worktree", "new-worktree"))
      .child(modeButton("space-source-pr", "From PR", "pr")))
    .when(view.spaceSource === "pr", (el) => el
      .child(field("GitHub pull request", view.spacePRInput, t))
      .child(h_flex().gap(6).items_center()
        .when(prMatched, (row) => row.child(svg("mods/workspace-chrome/check.svg").size(12).flex_none().text_color(t.accent)))
        .child(div().flex_1().min_w(0).text_size(10.5).text_color(prHintColor).child(prHintText))))
    .child(field("Name (optional)", view.spaceNameInput, t))
    .child(h_flex().h(30).flex_none().items_center().gap(8)
      .child(div().flex_1().text_size(11).text_color(t.dim).child("Folder / parent"))
      .child(button("space-parent-picker", parentLabel, t, (_event, cx) => { cx.stop_propagation(); openSpaceParentPicker(view); })
        .on_mouse_down("left", trackTriggerBounds(view))))
    .when(view.spaceSource === "folder", (el) => el
      .child(field("Folder", view.spacePathInput, t))
      .child(h_flex().gap(8)
        .child(button("space-browse", "Choose folder…", t, (_event, cx) => chooseFolder(view, cx)))))
    .when(view.spaceSource === "new-worktree", (el) => el
      .child(field("Branch name", view.spaceBranchInput, t))
      .when(Boolean(selectedRepository && currentBase), (section) => section.child(
        h_flex().min_h(30).flex_none().items_center().gap(6)
          .child(div().flex_none().text_size(11).text_color(t.dim).child("Worktree base"))
          .child(div().flex_1())
          .when(hasDistinctParentBase, (row) => row
            .child(baseOptionButton(
              "space-base-parent",
              `Branch off ${branchLabel(parentMatch.worktree)}`,
              t,
              (_event, cx) => { view.baseIndex[selectedRepository.path] = parentMatch.worktreeIndex; cx.notify(); },
              onParentBase,
              `${branchLabel(parentMatch.worktree)}\n${parentMatch.worktree.path}`,
              185,
            ))
            .child(baseOptionButton(
              "space-base-primary",
              branchLabel(primaryBase),
              t,
              (_event, cx) => { view.baseIndex[selectedRepository.path] = primaryIdx; cx.notify(); },
              onPrimaryBase,
              `${branchLabel(primaryBase)}\n${primaryBase?.path ?? ""}`,
              95,
            ))
            .child(baseOptionButton(
              "space-base-other",
              onOtherBase ? `${branchLabel(currentBase)} ▾` : "Choose base…",
              t,
              (_event, cx) => { cx.stop_propagation(); openWorktreePicker(view, selectedRepository); },
              onOtherBase,
              "Choose any worktree as the base",
              125,
            ).on_mouse_down("left", trackTriggerBounds(view))))
          .when(!hasDistinctParentBase, (row) => row
            .child(baseOptionButton(
              "space-base-picker",
              `${branchLabel(currentBase)} ▾`,
              t,
              (_event, cx) => { cx.stop_propagation(); openWorktreePicker(view, selectedRepository); },
              false,
              `${currentBase.path}\nclick to choose a base worktree`,
              240,
            ).on_mouse_down("left", trackTriggerBounds(view)))),
      )))
    .when(view.spaceSource === "pr", (el) => el
      .child(field("Local branch name (optional)", view.spaceBranchInput, t))
      .child(div().text_size(10.5).text_color(t.dim).child("Creates a new worktree on pr/<number>-<branch> with PR tracking configured; existing branches are never overwritten.")))
    .child(h_flex().h(26).flex_none().items_center()
      .child(div().flex_1().text_size(11.5).font_medium().child(repoHeading))
      .child(button("space-add-repo", "+ register", t, (_event, cx) => cx.spawn(async (cx) => addRepository(view, cx)))))
    .child(v_flex().flex_1().min_h(0).gap(5).overflow_y_scrollbar().mode("always")
      .children(contents.length ? contents : [div().px(10).py(12).text_size(11).text_color(t.dim).child("No registered repositories yet. Register one, or choose an arbitrary folder.")]))
    .when(Boolean(view.status), (el) => el.child(div().text_size(11).text_color(t.accent).child(view.status)))
    .when(Boolean(view.error), (el) => el.child(div().text_size(11).text_color(t.blocked).child(view.error)))
    .child(h_flex().pt(3).gap(8).justify_end()
      .child(button("space-cancel", "Cancel", t, () => close(view)))
      .child(button("space-create", view.busy ? "Creating…" : (view.spaceSource === "pr" ? "Create space from PR" : "Create space"), t, (_event, cx) => submit(view, cx), true)));
}

export function renderForm(view) {
  const t = theme();
  return view.mode === "feature" ? renderFeature(view, t) : renderSpace(view, t);
}

