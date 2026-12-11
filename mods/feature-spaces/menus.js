import { div, svg } from "gpui-kit";
import { Input, InputState, h_flex, v_flex } from "gpui-base";
import { checking, closeOverlay, exec, notify, openOverlay, props, run, spaces, theme } from "herdr";
import {
  FEATURE_COLORS, basename, checkWorktreeClean, clearFollowUp, createSpaceFolder, deleteSpaceFolder,
  formatReminderBadge, formatReminderDetail, inspectWorktree, moveSpacesToParent, parseReminderDuration, pathKey,
  preferences, removeWorktree, renameFeature, renameSpaceFolder, reparentOnDelete, resolveGitHubIssue,
  resolvePullRequestFallbackRefs, savePreferences,
  setNeedsInput, setReminder, setSpaceColors, setSpacesPinned, signalClearSelection, statePathFrom, updateRegistry,
} from "./lib.js";

function button(id, label, t, action, primary = false, danger = false) {
  return h_flex().id(id).h(32).px(10).gap(6).items_center().justify_center().rounded(7)
    .border_1().border_color(primary ? t.solid : danger ? t.blocked : t.input)
    .bg(primary ? t.solid : t.raised).text_color(primary ? t.solid_foreground : danger ? t.blocked : t.foreground)
    .text_size(11.5).cursor_pointer().hover((style) => style.opacity(0.88))
    .on_click(action).child(label);
}

function menuItem(id, label, t, action, icon, danger = false) {
  const iconPath = icon.includes("/") ? icon : `mods/workspace-chrome/${icon}.svg`;
  return h_flex().id(id).h(34).flex_none().px(9).gap(9).items_center().rounded(7).cursor_pointer()
    .text_size(11.5).text_color(danger ? t.blocked : t.foreground)
    .hover((style) => style.bg(t.hover))
    .on_click((event, cx) => { cx.stop_propagation(); action(cx); })
    .child(svg(iconPath).size(13).text_color(danger ? t.blocked : t.dim))
    .child(div().flex_1().child(label));
}

function divider(t) {
  return div().h(1).mx(5).my(3).flex_none().bg(t.border);
}

function baseOptions(options) {
  const { mode, overlay, ...rest } = options;
  return rest;
}

function close(view) {
  const id = props()?.overlay;
  if (id) closeOverlay(id);
}

function openDialog(view, mode, options, width = 420, height = 220) {
  close(view);
  openOverlay({
    mod: "feature-spaces",
    kind: "dialog",
    width,
    height,
    props: { ...baseOptions(view.options), ...options, mode },
  });
}

function togglePinned(type, id) {
  const current = preferences();
  const key = type === "feature" ? "pinnedFeatures" : type === "folder" ? "pinnedFolders" : "pinnedSpaces";
  const pinned = new Set(current[key]);
  if (pinned.has(id)) pinned.delete(id);
  else pinned.add(id);
  savePreferences({ ...current, [key]: [...pinned] });
}

function setColor(type, idOrIds, color) {
  const ids = Array.isArray(idOrIds) ? idOrIds : [idOrIds];
  if (type === "space" && ids.length > 1) {
    setSpaceColors(ids, color);
    return;
  }
  const current = preferences();
  const key = type === "feature" ? "featureColors" : type === "folder" ? "folderColors" : "spaceColors";
  const colors = { ...current[key] };
  for (const id of ids) {
    if (!id) continue;
    if (color) colors[id] = color;
    else delete colors[id];
  }
  savePreferences({ ...current, [key]: colors });
}

function openFeatureForm(view, feature, extra = {}) {
  openDialog(view, "feature", { parentFeatureId: feature.id, ...extra }, 620, 740);
}

function openNestedSpaceForm(view, { parentSpaceId, parentWorktreePath }) {
  openDialog(view, "space", {
    parentSpaceId,
    parentWorktreePath: parentWorktreePath ?? null,
    contextPath: parentWorktreePath ?? view.options.contextPath ?? null,
    initialSource: "new-worktree",
  }, 560, 710);
}

function openCreateFolder(view, extra = {}) {
  const hasSource = Boolean(extra.sourceSpace || extra.sourceSpaces?.length);
  openDialog(view, "create-folder", extra, 420, hasSource ? 245 : 200);
}

function openNewSpaceInFolder(view, folder) {
  openDialog(view, "space", {
    parentSpaceId: folder.id,
    contextPath: view.options.contextPath ?? null,
  }, 560, 710);
}

function openSpaceReparentPicker(view, spaceOrSpaces) {
  const targets = Array.isArray(spaceOrSpaces) ? spaceOrSpaces : [spaceOrSpaces];
  const targetSpaceIds = targets.map((item) => item.id).filter(Boolean);
  const allSpaces = spaces();
  const prefs = preferences();
  const features = view.options.features ?? [];
  const parentValues = [...new Set(targetSpaceIds.map((id) => prefs.spaceParents[id] ?? null))];
  const selectedSpaceId = parentValues.length === 1 ? parentValues[0] : undefined;
  const totalCount = prefs.spaceFolders.length + features.length + allSpaces.length;
  close(view);
  openOverlay({
    mod: "feature-spaces",
    kind: "popup",
    at: "pointer",
    width: 340,
    height: Math.min(400, 84 + totalCount * 42),
    props: {
      ...baseOptions(view.options),
      mode: "space-parent-picker",
      targetSpaceId: targetSpaceIds.length === 1 ? targetSpaceIds[0] : null,
      targetSpaceIds,
      selectedSpaceId,
      folders: prefs.spaceFolders,
      features: features.map((feature) => ({ id: feature.id, name: feature.name })),
      spaces: allSpaces.map((item) => ({ id: item.id, name: item.name, folder: item.folder })),
    },
  });
}

function openRename(view, type, item) {
  const mode = type === "feature" ? "rename-feature" : type === "folder" ? "rename-folder" : "rename-space";
  openDialog(view, mode, { item }, 420, 190);
}

function openColorPicker(view, type, idOrIds) {
  const targetIds = Array.isArray(idOrIds) ? idOrIds : [idOrIds];
  close(view);
  openOverlay({
    mod: "feature-spaces",
    kind: "popup",
    at: "pointer",
    width: 230,
    height: 336,
    props: {
      ...baseOptions(view.options),
      mode: "color-picker",
      targetType: type,
      targetId: targetIds[0] ?? null,
      targetIds,
    },
  });
}

function openPRPicker(view, feature) {
  const members = (feature.worktrees ?? []).map((path) => ({ path, repository: basename(path.split("/").slice(0, -1).at(-1)) }));
  if (members.length === 1) {
    close(view);
    openPR(members[0].path, members[0].repository);
    return;
  }
  openDialog(view, "pr-picker", { feature, members }, 460, Math.min(440, 90 + members.length * 48));
}

async function openPR(path, label) {
  try {
    let result = await exec("gh", ["pr", "view", "--web"], { cwd: path });
    if (result.code !== 0 && /no pull requests? found/i.test(String(result.stderr ?? ""))) {
      for (const ref of await resolvePullRequestFallbackRefs(path)) {
        const attempt = await exec("gh", ["pr", "view", ref, "--web"], { cwd: path });
        if (attempt.code === 0) {
          result = attempt;
          break;
        }
      }
    }
    if (result.code !== 0) {
      notify({ title: "Could not open PR", body: result.stderr?.trim() || `no pull request found for ${label}`, level: "warning" });
      return;
    }
    notify({ title: "Opening pull request", body: label, level: "success" });
  } catch (error) {
    notify({ title: "Could not open PR", body: String(error?.message ?? error), level: "warning" });
  }
}

async function openIssue(issue) {
  try {
    const result = await exec("gh", ["issue", "view", issue.url, "--web"]);
    if (result.code !== 0) notify({ title: "Could not open issue", body: result.stderr?.trim() || issue.url, level: "warning" });
  } catch (error) {
    notify({ title: "Could not open issue", body: String(error?.message ?? error), level: "warning" });
  }
}

async function deleteSpace(view, cx, deleteWorktree) {
  if (view.busy) return;
  view.busy = true;
  view.status = deleteWorktree ? "Removing worktree…" : "Closing space…";
  cx.notify();
  const space = view.options.space;
  const path = view.options.worktreePath ?? space.folder;
  try {
    if (deleteWorktree) {
      const result = await removeWorktrees([path]);
      if (result.error) throw new Error(result.error);
      closeSpacesAt(result.removed);
      await updateRegistry(statePathFrom(view.options), (state) => removeWorktreeReferences(state, result.removed));
    } else run("space.close", { id: space.id });
    const current = preferences();
    const spaceColors = { ...current.spaceColors };
    const spaceFollowUps = { ...current.spaceFollowUps };
    delete spaceColors[space.id];
    delete spaceFollowUps[space.id];
    savePreferences({
      ...current,
      pinnedSpaces: current.pinnedSpaces.filter((id) => id !== space.id),
      spaceParents: reparentOnDelete(current.spaceParents, space.id),
      spaceOrder: current.spaceOrder.filter((id) => id !== space.id),
      spaceColors,
      spaceFollowUps,
    });
    close(view);
    run("feature-spaces.refresh");
    notify({
      title: deleteWorktree ? "Space and worktree removed" : "Space closed",
      body: deleteWorktree ? "The branch remains in Git; the worktree was removed." : "The folder and any Git worktree were left on disk.",
      level: "success",
    });
  } catch (error) {
    view.error = String(error?.message ?? error);
    cx.notify();
  } finally {
    view.busy = false;
    view.status = "";
    cx.notify();
  }
}

function openDeleteConfirmation(view, feature) {
  openDialog(view, "delete-feature", { feature }, 460, 270);
}

function openIssueForm(view, feature) {
  openDialog(view, "feature-issue", { feature }, 460, 230);
}

function openReminderForm(view, targetType, target) {
  openDialog(view, "reminder", { targetType, target }, 460, 410);
}

function openDeleteSpace(view, space, worktreePath) {
  openDialog(view, "delete-space", { space, worktreePath }, 460, 270);
}

function openDeleteSpaces(view, entries) {
  openDialog(view, "delete-spaces", { entries }, 490, 310);
}

async function inspectBulkSpaceRemoval(entries) {
  const seenPaths = new Set();
  const removable = [];
  const kept = [];
  for (const entry of entries ?? []) {
    const space = entry?.space;
    const rawPath = entry?.worktreePath ?? space?.folder;
    const key = pathKey(rawPath);
    if (!key) {
      kept.push({ name: space?.name ?? "space", reason: "no local folder path" });
      continue;
    }
    if (seenPaths.has(key)) continue;
    seenPaths.add(key);
    const worktree = await inspectWorktree(key);
    if (!worktree) {
      kept.push({ name: space?.name ?? basename(key), reason: "not a Git worktree" });
      continue;
    }
    if (worktree.primary) {
      kept.push({ name: space?.name ?? basename(key), reason: "primary repository checkout" });
      continue;
    }
    try {
      await checkWorktreeClean(worktree);
      removable.push({ worktree, name: space?.name ?? basename(key) });
    } catch (error) {
      kept.push({ name: space?.name ?? basename(key), reason: String(error?.message ?? error) });
    }
  }
  return { removable, kept };
}

async function deleteSpacesBulk(view, cx, deleteWorktrees) {
  if (view.busy) return;
  const entries = view.options.entries ?? [];
  if (!entries.length) { close(view); return; }
  view.busy = true;
  view.error = "";
  view.status = deleteWorktrees ? "Removing clean linked worktrees…" : `Closing ${entries.length} spaces…`;
  cx.notify();
  const removedPaths = [];
  try {
    if (deleteWorktrees) {
      const inspection = await inspectBulkSpaceRemoval(entries);
      for (const item of inspection.removable) {
        try {
          await removeWorktree(item.worktree);
          removedPaths.push(item.worktree.path);
        } catch (error) {
          if (removedPaths.length) {
            closeSpacesAt(removedPaths);
            await updateRegistry(statePathFrom(view.options), (state) => removeWorktreeReferences(state, removedPaths));
          }
          throw new Error(`${String(error?.message ?? error)}${removedPaths.length ? ` (removed ${removedPaths.length} worktree${removedPaths.length === 1 ? "" : "s"} before stopping)` : ""}`);
        }
      }
      if (removedPaths.length) {
        await updateRegistry(statePathFrom(view.options), (state) => removeWorktreeReferences(state, removedPaths));
      }
    }
    const ids = entries.map((entry) => entry.space?.id).filter(Boolean);
    for (const id of ids) run("space.close", { id });
    if (removedPaths.length) closeSpacesAt(removedPaths);
    const current = preferences();
    const idSet = new Set(ids);
    const spaceColors = { ...current.spaceColors };
    const spaceFollowUps = { ...current.spaceFollowUps };
    let spaceParents = { ...current.spaceParents };
    for (const id of ids) {
      delete spaceColors[id];
      delete spaceFollowUps[id];
      spaceParents = reparentOnDelete(spaceParents, id);
    }
    savePreferences({
      ...current,
      pinnedSpaces: current.pinnedSpaces.filter((id) => !idSet.has(id)),
      spaceParents,
      spaceOrder: current.spaceOrder.filter((id) => !idSet.has(id)),
      spaceColors,
      spaceFollowUps,
    });
    signalClearSelection();
    close(view);
    run("feature-spaces.refresh");
    notify({
      title: deleteWorktrees && removedPaths.length
        ? `Closed ${ids.length} spaces · removed ${removedPaths.length} worktree${removedPaths.length === 1 ? "" : "s"}`
        : `Closed ${ids.length} spaces`,
      body: deleteWorktrees && removedPaths.length
        ? "Git branches remain; non-removable folders were left on disk."
        : "Folders and any Git worktrees were left on disk.",
      level: "success",
    });
  } catch (error) {
    view.error = String(error?.message ?? error);
    cx.notify();
  } finally {
    view.busy = false;
    view.status = "";
    cx.notify();
  }
}

async function inspectRemoval(paths) {
  const uniquePaths = [...new Set((paths ?? []).map(pathKey).filter(Boolean))];
  if (!uniquePaths.length) return { ok: false, reason: "there are no worktrees to remove" };
  const worktrees = [];
  for (const path of uniquePaths) {
    const worktree = await inspectWorktree(path);
    if (!worktree) return { ok: false, reason: `${path} is not an available Git worktree` };
    if (worktree.primary) return { ok: false, reason: `cannot remove the primary worktree ${path}` };
    try { await checkWorktreeClean(worktree); }
    catch (error) { return { ok: false, reason: String(error?.message ?? error) }; }
    worktrees.push(worktree);
  }
  return { ok: true, worktrees };
}

async function removeWorktrees(paths) {
  const inspection = await inspectRemoval(paths);
  if (!inspection.ok) return { removed: [], error: inspection.reason };
  const removed = [];
  for (const worktree of inspection.worktrees) {
    try {
      await removeWorktree(worktree);
      removed.push(worktree.path);
    } catch (error) {
      return { removed, error: String(error?.message ?? error) };
    }
  }
  return { removed, error: "" };
}

function closeSpacesAt(paths) {
  const keys = new Set(paths.map(pathKey));
  for (const space of spaces()) {
    if (keys.has(pathKey(space.folder))) run("space.close", { id: space.id });
  }
}

function removeWorktreeReferences(state, paths) {
  const removed = new Set(paths.map(pathKey));
  const worktreeParents = Object.fromEntries(Object.entries(state.worktreeParents ?? {})
    .filter(([child, parent]) => !removed.has(pathKey(child)) && !removed.has(pathKey(parent))));
  return {
    ...state,
    features: state.features.map((feature) => ({
      ...feature,
      worktrees: (feature.worktrees ?? []).filter((path) => !removed.has(pathKey(path))),
    })),
    worktreeParents,
  };
}

export function initMenu(view, cx) {
  view.mode = view.options.mode;
  view.error = "";
  view.status = "";
  view.busy = false;
  if (checking()) return;
  if (view.mode === "rename-feature" || view.mode === "rename-space" || view.mode === "rename-folder") {
    view.input = InputState.new({ value: view.options.item?.name ?? "" });
    view.handle = cx.focus_handle();
    view.handle.focus();
    view.input.on("change", (_event, cx) => { view.error = ""; cx.notify(); });
    view.input.on("submit", (_event, cx) => cx.spawn(async (cx) => submitRename(view, cx)));
    cx.timer.after(80, () => view.input.focus());
  } else if (view.mode === "create-folder") {
    view.input = InputState.new({ placeholder: "e.g. Frontend, Reviews, Experiments" });
    view.includeSourceSpace = Boolean(view.options.sourceSpace || view.options.sourceSpaces?.length);
    view.handle = cx.focus_handle();
    view.handle.focus();
    view.input.on("change", (_event, cx) => { view.error = ""; cx.notify(); });
    view.input.on("submit", (_event, cx) => submitCreateFolder(view, cx));
    cx.timer.after(80, () => view.input.focus());
  } else if (view.mode === "feature-issue") {
    const issue = preferences().featureIssues[view.options.feature.id];
    view.input = InputState.new({ value: issue?.url ?? "", placeholder: "issue URL or #123" });
    view.handle = cx.focus_handle();
    view.handle.focus();
    view.input.on("change", (_event, cx) => { view.error = ""; cx.notify(); });
    view.input.on("submit", (_event, cx) => cx.spawn(async (cx) => saveIssueLink(view, cx)));
    cx.timer.after(80, () => view.input.focus());
  } else if (view.mode === "reminder") {
    const targetType = view.options.targetType === "feature" ? "feature" : "space";
    const target = view.options.target;
    const prefs = preferences();
    const existing = (targetType === "feature" ? prefs.featureFollowUps : prefs.spaceFollowUps)[target?.id] ?? null;
    view.durationInput = InputState.new({ value: "2", placeholder: "Hours or duration (e.g. 2, 1.5h, 45m, tomorrow)" });
    view.noteInput = InputState.new({ value: existing?.note ?? "", placeholder: "Optional note (e.g. check CI, review PR)" });
    view.handle = cx.focus_handle();
    view.handle.focus();
    view.durationInput.on("change", (_event, cx) => { view.error = ""; cx.notify(); });
    view.durationInput.on("submit", (_event, cx) => submitReminder(view, cx));
    view.noteInput.on("change", (_event, cx) => { view.error = ""; cx.notify(); });
    view.noteInput.on("submit", (_event, cx) => submitReminder(view, cx));
    cx.timer.after(80, () => view.durationInput.focus());
  } else if (view.mode === "delete-feature") {
    view.removalCheck = { checking: true };
    cx.spawn(async (cx) => {
      try {
        const result = await inspectRemoval(view.options.feature.worktrees);
        view.removalCheck = { checking: false, ...result };
      } catch (error) {
        view.removalCheck = { checking: false, ok: false, reason: String(error?.message ?? error) };
      }
      cx.notify();
    });
  } else if (view.mode === "delete-space") {
    view.removalCheck = { checking: true };
    cx.spawn(async (cx) => {
      try {
        const result = await inspectRemoval([view.options.worktreePath ?? view.options.space.folder]);
        view.removalCheck = { checking: false, ...result };
      } catch (error) {
        view.removalCheck = { checking: false, ok: false, reason: String(error?.message ?? error) };
      }
      cx.notify();
    });
  } else if (view.mode === "delete-spaces") {
    view.bulkRemovalCheck = { checking: true, removable: [], kept: [] };
    cx.spawn(async (cx) => {
      try {
        const result = await inspectBulkSpaceRemoval(view.options.entries ?? []);
        view.bulkRemovalCheck = { checking: false, ...result };
      } catch (error) {
        view.bulkRemovalCheck = { checking: false, removable: [], kept: [{ name: "spaces", reason: String(error?.message ?? error) }] };
      }
      cx.notify();
    });
  }
}

async function submitRename(view, cx) {
  const name = view.input.value().trim();
  if (!name) { view.error = "Enter a name."; cx.notify(); return; }
  const item = view.options.item;
  try {
    if (view.mode === "rename-feature") {
      await renameFeature(statePathFrom(view.options), item.id, name);
      run("feature-spaces.refresh");
    } else if (view.mode === "rename-folder") {
      renameSpaceFolder(item.id, name);
    } else {
      run("space.rename", { id: item.id, name });
    }
    close(view);
    notify({ title: "Renamed", body: name, level: "success" });
  } catch (error) {
    view.error = String(error?.message ?? error);
    cx.notify();
  }
}

function submitCreateFolder(view, cx) {
  const name = view.input.value().trim();
  if (!name) { view.error = "Enter a folder name."; cx.notify(); return; }
  try {
    const sourceSpaces = Array.isArray(view.options.sourceSpaces) && view.options.sourceSpaces.length
      ? view.options.sourceSpaces
      : (view.options.sourceSpace ? [view.options.sourceSpace] : []);
    const initialSpaceIds = view.includeSourceSpace ? sourceSpaces.map((item) => item.id).filter(Boolean) : [];
    createSpaceFolder(name, { initialSpaceIds, parentId: view.options.parentFolderId ?? null });
    if (sourceSpaces.length > 1) signalClearSelection();
    close(view);
    const body = initialSpaceIds.length > 1
      ? `${name} · moved ${initialSpaceIds.length} spaces inside`
      : initialSpaceIds.length === 1
        ? `${name} · moved “${sourceSpaces[0].name}” inside`
        : `${name} · drag spaces onto it to group them`;
    notify({ title: "Folder created", body, level: "success" });
  } catch (error) {
    view.error = String(error?.message ?? error);
    cx.notify();
  }
}

async function saveIssueLink(view, cx) {
  if (view.busy) return;
  view.busy = true;
  const feature = view.options.feature;
  const reference = view.input.value().trim();
  view.status = reference ? "Checking issue…" : "Removing issue link…";
  cx.notify();
  try {
    const current = preferences();
    const featureIssues = { ...current.featureIssues };
    if (!reference) {
      delete featureIssues[feature.id];
      savePreferences({ ...current, featureIssues });
      close(view);
      notify({ title: "Issue unlinked", body: feature.name, level: "success" });
      return;
    }
    const path = feature.worktrees?.[0];
    if (!path) throw new Error("this feature has no worktree to resolve an issue from");
    const issue = await resolveGitHubIssue(reference, path);
    featureIssues[feature.id] = issue;
    savePreferences({ ...current, featureIssues });
    close(view);
    notify({ title: "Issue linked", body: `#${issue.number} · ${issue.title}`, level: "success" });
  } catch (error) {
    view.error = String(error?.message ?? error);
    cx.notify();
  } finally {
    view.busy = false;
    view.status = "";
    cx.notify();
  }
}

async function deleteFeature(view, cx, deleteMembers) {
  if (view.busy) return;
  view.busy = true;
  view.status = deleteMembers ? "Removing Git worktrees…" : "Removing feature group…";
  cx.notify();
  const feature = view.options.feature;
  let removedPaths = [];
  try {
    view.error = "";
    if (deleteMembers) {
      const result = await removeWorktrees(feature.worktrees);
      removedPaths = result.removed;
      if (result.error) {
        if (removedPaths.length) {
          closeSpacesAt(removedPaths);
          await updateRegistry(statePathFrom(view.options), (state) => removeWorktreeReferences(state, removedPaths));
        }
        view.error = `${result.error}${removedPaths.length ? `; removed ${removedPaths.length} worktree${removedPaths.length === 1 ? "" : "s"}` : ""}`;
        view.removalCheck = { checking: false, ...(await inspectRemoval(feature.worktrees.filter((path) => !removedPaths.some((removed) => pathKey(removed) === pathKey(path))))) };
        cx.notify();
        return;
      }
    }
    await updateRegistry(statePathFrom(view.options), (state) => {
      const updated = removeWorktreeReferences(state, removedPaths);
      return { ...updated, features: updated.features.filter((item) => item.id !== feature.id) };
    });
    if (removedPaths.length) closeSpacesAt(removedPaths);
    const current = preferences();
    const featureColors = { ...current.featureColors };
    const featureIssues = { ...current.featureIssues };
    const featureFollowUps = { ...current.featureFollowUps };
    const featureParents = reparentOnDelete(
      { ...current.featureParents, ...(feature.parentId && !current.featureParents[feature.id] ? { [feature.id]: feature.parentId } : {}) },
      feature.id,
    );
    const spaceParents = reparentOnDelete(current.spaceParents, feature.id);
    delete featureColors[feature.id];
    delete featureIssues[feature.id];
    delete featureFollowUps[feature.id];
    savePreferences({
      ...current,
      pinnedFeatures: current.pinnedFeatures.filter((id) => id !== feature.id),
      featureParents,
      spaceParents,
      featureIssues,
      featureColors,
      featureFollowUps,
    });
    close(view);
    run("feature-spaces.refresh");
    notify({
      title: "Feature group removed",
      body: deleteMembers
        ? "Git worktrees were removed; their branches and shared-context folder remain."
        : "Git worktrees and the shared-context folder were left on disk.",
      level: "success",
    });
  } catch (error) {
    view.error = String(error?.message ?? error);
    cx.notify();
  } finally {
    view.busy = false;
    view.status = "";
    cx.notify();
  }
}

function reminderMenuLabel(followUp, now = Date.now()) {
  if (!followUp?.remindAt) return "Remind me…";
  const badge = formatReminderBadge(followUp.remindAt, now);
  return badge === "Due" ? "Reminder due…" : `Reminder (${badge})…`;
}

function submitReminder(view, cx, overrideInput = null) {
  const targetType = view.options.targetType === "feature" ? "feature" : "space";
  const target = view.options.target;
  if (!target?.id) { close(view); return; }
  const now = Date.now();
  const rawDuration = overrideInput !== null ? overrideInput : view.durationInput.value();
  const parsed = parseReminderDuration(rawDuration, now);
  if (!parsed) {
    view.error = "Enter hours or a duration like 2, 1.5h, 45m, 1d, or tomorrow.";
    cx.notify();
    return;
  }
  const note = view.noteInput.value().trim();
  setReminder(targetType, target.id, { remindAt: parsed.remindAt, note });
  close(view);
  notify({
    title: `Reminder set · ${target.name}`,
    body: `${formatReminderDetail(parsed.remindAt, now)}${note ? ` — ${note}` : ""}`,
    level: "success",
    timeout: 3000,
  });
}

function renderFeatureMenu(view, t) {
  const feature = view.options.feature;
  const prefs = preferences();
  const pinned = prefs.pinnedFeatures.includes(feature.id);
  const issue = prefs.featureIssues[feature.id];
  const followUp = prefs.featureFollowUps[feature.id] ?? null;
  const needsInput = Boolean(followUp?.needsInput);
  const pullUrls = [...new Set((view.options.pullUrls ?? []).filter(Boolean))];
  const firstWorktree = feature.worktrees?.[0] ?? null;
  return v_flex().id("feature-context-menu").size_full().p(6).gap(2).bg(t.popover).text_color(t.foreground)
    .child(div().px(9).py(5).text_size(10).text_color(t.dim).child(feature.name))
    .child(menuItem("feature-rename", "Rename…", t, () => openRename(view, "feature", feature), "square-pen"))
    .child(menuItem("feature-pin", pinned ? "Unpin from top" : "Pin to top", t, () => { togglePinned("feature", feature.id); close(view); }, pinned ? "pin-off" : "pin"))
    .child(menuItem("feature-needs-input", needsInput ? "Clear needs input" : "Mark as needs input", t, () => {
      setNeedsInput("feature", feature.id, !needsInput);
      close(view);
    }, "mods/feature-spaces/bell.svg"))
    .child(menuItem("feature-remind", reminderMenuLabel(followUp), t, () => openReminderForm(view, "feature", feature), "clock"))
    .child(menuItem("feature-nest-space", "New nested space…", t, () => openNestedSpaceForm(view, {
      parentSpaceId: feature.id,
      parentWorktreePath: firstWorktree,
    }), "layers"))
    .child(menuItem("feature-nest", "Create nested feature…", t, () => openFeatureForm(view, feature), "branch"))
    .child(menuItem("feature-pr", "Go to PR…", t, () => openPRPicker(view, feature), "git-compare"))
    .when(pullUrls.length > 0, (el) => el.child(menuItem(
      "feature-pr-copy",
      pullUrls.length === 1 ? "Copy PR link" : `Copy ${pullUrls.length} PR links`,
      t,
      (cx) => {
        cx.write_to_clipboard(pullUrls.join("\n"));
        close(view);
        notify({
          title: pullUrls.length === 1 ? "Copied PR link" : `Copied ${pullUrls.length} PR links`,
          body: pullUrls[0],
          level: "info",
          timeout: 2000,
        });
      },
      "mods/feature-spaces/copy.svg",
    )))
    .child(menuItem("feature-issue-link", issue ? "Change linked issue…" : "Link GitHub issue…", t, () => openIssueForm(view, feature), "file-text"))
    .when(Boolean(issue), (el) => el.child(menuItem("feature-issue-open", `Open issue #${issue?.number}`, t, () => { close(view); openIssue(issue); }, "file-text")))
    .child(menuItem("feature-color", "Assign color…", t, () => openColorPicker(view, "feature", feature.id), "square"))
    .child(divider(t))
    .child(menuItem("feature-delete", "Delete group…", t, () => openDeleteConfirmation(view, feature), "x", true));
}

function renderSpaceMenu(view, t) {
  const space = view.options.space;
  const prefs = preferences();
  const pinned = prefs.pinnedSpaces.includes(space.id);
  const followUp = prefs.spaceFollowUps[space.id] ?? null;
  const needsInput = Boolean(followUp?.needsInput);
  const path = view.options.worktreePath ?? space.folder;
  const pullUrl = view.options.pullUrl ?? null;
  const pullNumber = view.options.pullNumber ?? null;
  const ownerFeature = view.options.ownerFeature ?? null;
  return v_flex().id("space-context-menu").size_full().p(6).gap(2).bg(t.popover).text_color(t.foreground)
    .child(div().px(9).py(5).text_size(10).text_color(t.dim).child(space.name))
    .child(menuItem("space-rename", "Rename…", t, () => openRename(view, "space", space), "square-pen"))
    .child(menuItem("space-pin", pinned ? "Unpin from top" : "Pin to top", t, () => { togglePinned("space", space.id); close(view); }, pinned ? "pin-off" : "pin"))
    .child(menuItem("space-needs-input", needsInput ? "Clear needs input" : "Mark as needs input", t, () => {
      setNeedsInput("space", space.id, !needsInput);
      close(view);
    }, "mods/feature-spaces/bell.svg"))
    .child(menuItem("space-remind", reminderMenuLabel(followUp), t, () => openReminderForm(view, "space", space), "clock"))
    .child(menuItem("space-nest-new", "New nested space…", t, () => openNestedSpaceForm(view, {
      parentSpaceId: space.id,
      parentWorktreePath: path,
    }), "layers"))
    .when(Boolean(ownerFeature), (el) => el.child(menuItem(
      "space-nest-feature",
      "Create nested feature…",
      t,
      () => openFeatureForm(view, ownerFeature, { preferredBasePath: path, contextPath: path }),
      "branch",
    )))
    .child(menuItem("space-create-folder", "New folder…", t, () => openCreateFolder(view, { sourceSpace: space }), "folder"))
    .child(menuItem("space-nest-move", "Move to folder…", t, () => openSpaceReparentPicker(view, space), "layers"))
    .child(menuItem("space-pr", "Go to PR…", t, () => {
      close(view);
      openPR(path, space.name);
    }, "git-compare"))
    .when(Boolean(pullUrl), (el) => el.child(menuItem(
      "space-pr-copy",
      pullNumber ? `Copy PR #${pullNumber} link` : "Copy PR link",
      t,
      (cx) => {
        cx.write_to_clipboard(pullUrl);
        close(view);
        notify({ title: "Copied PR link", body: pullUrl, level: "info", timeout: 2000 });
      },
      "mods/feature-spaces/copy.svg",
    )))
    .child(menuItem("space-color", "Assign color…", t, () => openColorPicker(view, "space", space.id), "square"))
    .child(divider(t))
    .child(menuItem("space-delete", "Delete space…", t, () => openDeleteSpace(view, space, path), "x", true));
}

function renderBulkSpaceMenu(view, t) {
  const entries = view.options.entries ?? [];
  const selectedSpaces = entries.map((entry) => entry.space).filter(Boolean);
  const ids = selectedSpaces.map((space) => space.id);
  const noun = ids.length === 1 ? "space" : "spaces";
  const prefs = preferences();
  const allPinned = ids.length > 0 && ids.every((id) => prefs.pinnedSpaces.includes(id));
  const allNeedsInput = ids.length > 0 && ids.every((id) => Boolean(prefs.spaceFollowUps[id]?.needsInput));
  const anyNested = ids.some((id) => Boolean(prefs.spaceParents[id]));
  const pullUrls = [...new Set((view.options.pullUrls ?? []).filter(Boolean))];
  return v_flex().id("bulk-space-context-menu").size_full().p(6).gap(2).bg(t.popover).text_color(t.foreground)
    .child(div().px(9).py(5).text_size(10).text_color(t.dim).child(`${ids.length} ${noun} selected`))
    .child(menuItem("bulk-create-folder", `New folder with ${ids.length} ${noun}…`, t, () => openCreateFolder(view, { sourceSpaces: selectedSpaces }), "folder-plus"))
    .child(menuItem("bulk-move-folder", "Move to folder…", t, () => openSpaceReparentPicker(view, selectedSpaces), "layers"))
    .when(anyNested, (el) => el.child(menuItem("bulk-move-top", "Move to top-level", t, () => {
      const moved = moveSpacesToParent(ids, null);
      signalClearSelection();
      close(view);
      notify({ title: "Moved to top-level", body: `${moved} space${moved === 1 ? "" : "s"}`, level: "success" });
    }, "layers")))
    .child(menuItem("bulk-pin", allPinned ? "Unpin all from top" : "Pin all to top", t, () => {
      setSpacesPinned(ids, !allPinned);
      close(view);
    }, allPinned ? "pin-off" : "pin"))
    .child(menuItem("bulk-needs-input", allNeedsInput ? "Clear needs input" : "Mark all as needs input", t, () => {
      setNeedsInput("space", ids, !allNeedsInput);
      close(view);
    }, "mods/feature-spaces/bell.svg"))
    .child(menuItem("bulk-color", "Assign color…", t, () => openColorPicker(view, "space", ids), "square"))
    .when(pullUrls.length > 0, (el) => el.child(menuItem("bulk-prs", `Open ${pullUrls.length} PR${pullUrls.length === 1 ? "" : "s"}…`, t, (cx) => {
      for (const url of pullUrls) cx.open_url(url);
      close(view);
    }, "git-compare")))
    .when(pullUrls.length > 0, (el) => el.child(menuItem(
      "bulk-prs-copy",
      pullUrls.length === 1 ? "Copy PR link" : `Copy ${pullUrls.length} PR links`,
      t,
      (cx) => {
        cx.write_to_clipboard(pullUrls.join("\n"));
        close(view);
        notify({
          title: pullUrls.length === 1 ? "Copied PR link" : `Copied ${pullUrls.length} PR links`,
          body: pullUrls[0],
          level: "info",
          timeout: 2000,
        });
      },
      "mods/feature-spaces/copy.svg",
    )))
    .child(divider(t))
    .child(menuItem("bulk-clear", "Clear selection", t, () => {
      signalClearSelection();
      close(view);
    }, "x"))
    .child(menuItem("bulk-delete", `Delete ${ids.length} ${noun}…`, t, () => openDeleteSpaces(view, entries), "x", true));
}

function renderFolderMenu(view, t) {
  const folder = view.options.folder;
  const prefs = preferences();
  const pinned = prefs.pinnedFolders.includes(folder.id);
  return v_flex().id("folder-context-menu").size_full().p(6).gap(2).bg(t.popover).text_color(t.foreground)
    .child(div().px(9).py(5).text_size(10).text_color(t.dim).child(folder.name))
    .child(menuItem("folder-rename", "Rename…", t, () => openRename(view, "folder", folder), "square-pen"))
    .child(menuItem("folder-new-space", "New space in folder…", t, () => openNewSpaceInFolder(view, folder), "plus"))
    .child(menuItem("folder-pin", pinned ? "Unpin from top" : "Pin to top", t, () => { togglePinned("folder", folder.id); close(view); }, pinned ? "pin-off" : "pin"))
    .child(menuItem("folder-color", "Assign color…", t, () => openColorPicker(view, "folder", folder.id), "square"))
    .child(divider(t))
    .child(menuItem("folder-delete", "Delete folder", t, () => {
      deleteSpaceFolder(folder.id);
      close(view);
      notify({ title: "Folder removed", body: "Spaces inside it were kept and moved out.", level: "success" });
    }, "x", true));
}

function renderCreateFolder(view, t) {
  const sourceSpaces = Array.isArray(view.options.sourceSpaces) && view.options.sourceSpaces.length
    ? view.options.sourceSpaces
    : (view.options.sourceSpace ? [view.options.sourceSpace] : []);
  const includeLabel = sourceSpaces.length > 1
    ? `Move ${sourceSpaces.length} selected spaces into this folder`
    : sourceSpaces.length === 1
      ? `Move “${sourceSpaces[0].name}” into this folder`
      : "";
  return v_flex().id("create-folder-dialog").track_focus(view.handle)
    .on_key_down((event, cx) => {
      if (event.key === "escape") { cx.stop_propagation(); close(view); }
    })
    .size_full().p(18).gap(12).bg(t.popover).text_color(t.foreground)
    .child(div().text_size(16).font_semibold().child("New space folder"))
    .child(div().text_size(11.5).text_color(t.muted).child("Group related spaces together. Drag any space onto a folder to add it."))
    .child(Input.new(view.input).h(36).px(10).rounded(8).border_1().border_color(t.input).bg(t.background).text_size(12.5))
    .when(sourceSpaces.length > 0, (el) => el.child(
      h_flex().id("folder-include-source").h(28).gap(8).items_center().cursor_pointer()
        .on_click((_event, cx) => { view.includeSourceSpace = !view.includeSourceSpace; cx.notify(); })
        .child(h_flex().size(16).flex_none().rounded(4).border_1().border_color(view.includeSourceSpace ? t.accent : t.dim)
          .bg(view.includeSourceSpace ? t.accent : t.background).items_center().justify_center().text_size(10.5).text_color(t.accent_foreground)
          .child(view.includeSourceSpace ? "✓" : ""))
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.foreground).child(includeLabel)),
    ))
    .when(Boolean(view.error), (el) => el.child(div().text_size(11).text_color(t.blocked).child(view.error)))
    .child(h_flex().pt(3).gap(8).justify_end()
      .child(button("folder-cancel", "Cancel", t, () => close(view)))
      .child(button("folder-create", "Create folder", t, (_event, cx) => submitCreateFolder(view, cx), true)));
}

function renderColorPicker(view, t) {
  const { targetType, targetId } = view.options;
  const targetIds = Array.isArray(view.options.targetIds) && view.options.targetIds.length
    ? view.options.targetIds
    : (targetId ? [targetId] : []);
  const key = targetType === "feature" ? "featureColors" : targetType === "folder" ? "folderColors" : "spaceColors";
  const colorMap = preferences()[key];
  const uniqueCurrent = [...new Set(targetIds.map((id) => colorMap[id] ?? null))];
  const sharedCurrent = uniqueCurrent.length === 1 ? uniqueCurrent[0] : undefined;
  const choices = [{ name: "Default", value: null }, ...FEATURE_COLORS];
  const rows = choices.map((color, index) => {
    const selected = sharedCurrent !== undefined && sharedCurrent === color.value;
    return h_flex().id(`color-choice-${index}`).h(30).flex_none().px(8).gap(8).items_center().rounded(6).cursor_pointer()
      .hover((style) => style.bg(t.hover))
      .on_click(() => {
        setColor(targetType, targetIds, color.value);
        close(view);
      })
      .child(div().size(12).rounded(4).border_1().border_color(t.border).bg(color.value ?? t.chrome))
      .child(div().flex_1().text_size(11).child(color.name))
      .when(selected, (row) => row.child(svg("mods/workspace-chrome/check.svg").size(12).text_color(t.accent)));
  });
  const title = targetIds.length > 1 ? `Assign color · ${targetIds.length} spaces` : "Assign color";
  return v_flex().id("color-picker").size_full().p(7).gap(2).bg(t.popover).text_color(t.foreground)
    .child(div().px(8).py(4).text_size(10).text_color(t.dim).child(title))
    .children(rows);
}

function renderRename(view, t) {
  const title = view.mode === "rename-feature" ? "Rename feature group"
    : view.mode === "rename-folder" ? "Rename folder"
    : "Rename space";
  return v_flex().id("rename-dialog").size_full().p(18).gap(12).bg(t.popover).text_color(t.foreground)
    .child(div().text_size(16).font_semibold().child(title))
    .child(Input.new(view.input).h(36).px(10).rounded(8).border_1().border_color(t.input).bg(t.background).text_size(12.5))
    .when(Boolean(view.error), (el) => el.child(div().text_size(11).text_color(t.blocked).child(view.error)))
    .child(h_flex().pt(3).gap(8).justify_end()
      .child(button("rename-cancel", "Cancel", t, () => close(view)))
      .child(button("rename-save", "Save", t, (_event, cx) => cx.spawn(async (cx) => submitRename(view, cx)), true)));
}

function renderDeleteFeature(view, t) {
  const feature = view.options.feature;
  const check = view.removalCheck ?? { checking: true };
  return v_flex().id("delete-feature-dialog").size_full().p(18).gap(11).bg(t.popover).text_color(t.foreground)
    .child(div().text_size(16).font_semibold().child(`Delete “${feature.name}”?`))
    .child(div().text_size(11.5).text_color(t.muted).child("Choose whether to keep its Git worktrees. Removing worktrees keeps their branches, refuses dirty checkouts, and leaves the shared-context folder on disk."))
    .when(check.checking, (el) => el.child(div().text_size(11).text_color(t.dim).child("Checking worktrees…")))
    .when(!check.checking && !check.ok, (el) => el.child(div().text_size(11).text_color(t.blocked).child(check.reason)))
    .when(Boolean(view.status), (el) => el.child(div().text_size(11).text_color(t.accent).child(view.status)))
    .when(Boolean(view.error), (el) => el.child(div().text_size(11).text_color(t.blocked).child(view.error)))
    .child(h_flex().pt(3).gap(7).justify_end()
      .child(button("delete-cancel", "Cancel", t, () => close(view)))
      .child(button("delete-keep-worktrees", view.busy ? "Removing…" : "Remove group only", t, (_event, cx) => cx.spawn(async (cx) => deleteFeature(view, cx, false))))
      .when(check.ok, (row) => row.child(button("delete-with-worktrees", view.busy ? "Removing…" : "Remove group + worktrees", t, (_event, cx) => cx.spawn(async (cx) => deleteFeature(view, cx, true)), false, true))));
}

function renderDeleteSpace(view, t) {
  const space = view.options.space;
  const check = view.removalCheck ?? { checking: true };
  return v_flex().id("delete-space-dialog").size_full().p(18).gap(11).bg(t.popover).text_color(t.foreground)
    .child(div().text_size(16).font_semibold().child(`Delete “${space.name}”?`))
    .child(div().text_size(11.5).text_color(t.muted).child("Closing a space never deletes its folder. Removing a linked worktree also keeps its Git branch and refuses uncommitted or untracked changes."))
    .when(check.checking, (el) => el.child(div().text_size(11).text_color(t.dim).child("Checking whether this space is a removable worktree…")))
    .when(!check.checking && check.reason && check.reason !== "there are no worktrees to remove", (el) => el.child(div().text_size(11).text_color(t.dim).child(check.reason)))
    .when(Boolean(view.status), (el) => el.child(div().text_size(11).text_color(t.accent).child(view.status)))
    .when(Boolean(view.error), (el) => el.child(div().text_size(11).text_color(t.blocked).child(view.error)))
    .child(h_flex().pt(3).gap(7).justify_end()
      .child(button("space-delete-cancel", "Cancel", t, () => close(view)))
      .child(button("space-close-only", view.busy ? "Working…" : "Close space only", t, (_event, cx) => cx.spawn(async (cx) => deleteSpace(view, cx, false))))
      .when(check.ok, (row) => row.child(button("space-delete-worktree", view.busy ? "Removing…" : "Close + delete worktree", t, (_event, cx) => cx.spawn(async (cx) => deleteSpace(view, cx, true)), false, true))));
}

function renderDeleteSpaces(view, t) {
  const entries = view.options.entries ?? [];
  const count = entries.length;
  const noun = count === 1 ? "space" : "spaces";
  const check = view.bulkRemovalCheck ?? { checking: true, removable: [], kept: [] };
  const removableCount = check.removable?.length ?? 0;
  const keptCount = check.kept?.length ?? 0;
  const keptPreview = (check.kept ?? []).slice(0, 3).map((item) => `${item.name} (${item.reason})`).join(", ");
  const summaryText = removableCount > 0 && keptCount === 0
    ? `All ${removableCount} selected ${removableCount === 1 ? "space is a clean linked worktree" : "spaces are clean linked worktrees"} and can be removed.`
    : removableCount > 0
      ? `${removableCount} clean linked worktree${removableCount === 1 ? "" : "s"} removable; ${keptCount} kept on disk (${keptPreview}${keptCount > 3 ? ", …" : ""}).`
      : `No removable clean linked worktrees found (${keptPreview || "folders or primary checkouts"}).`;
  return v_flex().id("delete-spaces-dialog").size_full().p(18).gap(11).bg(t.popover).text_color(t.foreground)
    .child(div().text_size(16).font_semibold().child(`Delete ${count} selected ${noun}?`))
    .child(div().text_size(11.5).text_color(t.muted).child("Closing spaces never deletes folders. Removing linked worktrees keeps their Git branches and skips primary checkouts, dirty worktrees, and non-Git folders."))
    .when(check.checking, (el) => el.child(div().text_size(11).text_color(t.dim).child("Checking selected worktrees…")))
    .when(!check.checking, (el) => el.child(div().text_size(11).text_color(t.dim).child(summaryText)))
    .when(Boolean(view.status), (el) => el.child(div().text_size(11).text_color(t.accent).child(view.status)))
    .when(Boolean(view.error), (el) => el.child(div().text_size(11).text_color(t.blocked).child(view.error)))
    .child(h_flex().pt(3).gap(7).justify_end()
      .child(button("bulk-delete-cancel", "Cancel", t, () => close(view)))
      .child(button("bulk-close-only", view.busy ? "Working…" : (count === 1 ? "Close space" : `Close all ${count}`), t, (_event, cx) => cx.spawn(async (cx) => deleteSpacesBulk(view, cx, false))))
      .when(!check.checking && removableCount > 0, (row) => row.child(
        button("bulk-delete-worktrees", view.busy ? "Removing…" : `Close + delete ${removableCount} worktree${removableCount === 1 ? "" : "s"}`, t, (_event, cx) => cx.spawn(async (cx) => deleteSpacesBulk(view, cx, true)), false, true),
      )));
}

function renderIssueForm(view, t) {
  const feature = view.options.feature;
  return v_flex().id("feature-issue-dialog").size_full().p(18).gap(12).bg(t.popover).text_color(t.foreground)
    .child(div().text_size(16).font_semibold().child(`Link a GitHub issue · ${feature.name}`))
    .child(div().text_size(11.5).text_color(t.muted).child("Enter an issue URL or number. Leave it blank to remove the link."))
    .child(Input.new(view.input).h(36).px(10).rounded(8).border_1().border_color(t.input).bg(t.background).text_size(12.5))
    .when(Boolean(view.status), (el) => el.child(div().text_size(11).text_color(t.accent).child(view.status)))
    .when(Boolean(view.error), (el) => el.child(div().text_size(11).text_color(t.blocked).child(view.error)))
    .child(h_flex().pt(3).gap(8).justify_end()
      .child(button("issue-cancel", "Cancel", t, () => close(view)))
      .child(button("issue-save", view.busy ? "Saving…" : "Save issue link", t, (_event, cx) => cx.spawn(async (cx) => saveIssueLink(view, cx)), true)));
}

function renderPRPicker(view, t) {
  const members = view.options.members ?? [];
  const rows = members.map((member, index) => {
    return h_flex().id(`pr-member-${index}`).min_h(40).flex_none().px(8).gap(8).items_center().rounded(7).cursor_pointer()
      .hover((style) => style.bg(t.hover))
      .on_click((_event, cx) => {
        close(view);
        cx.spawn(async () => openPR(member.path, member.repository));
      })
      .child(svg("mods/workspace-chrome/git-compare.svg").size(13).text_color(t.dim))
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(div().truncate().text_size(11).child(member.repository))
        .child(div().truncate().text_size(9.5).text_color(t.dim).child(member.path)));
  });
  return v_flex().id("pr-picker").size_full().min_h(0).p(8).gap(3).bg(t.popover).text_color(t.foreground)
    .child(div().px(8).py(5).text_size(11).font_medium().child("Open PR for repository"))
    .child(v_flex().flex_1().min_h(0).overflow_y_scrollbar().mode("always").children(rows));
}

function renderReminder(view, t) {
  const targetType = view.options.targetType === "feature" ? "feature" : "space";
  const target = view.options.target;
  const prefs = preferences();
  const existing = (targetType === "feature" ? prefs.featureFollowUps : prefs.spaceFollowUps)[target?.id] ?? null;
  const now = Date.now();
  const parsedPreview = view.durationInput ? parseReminderDuration(view.durationInput.value(), now) : null;
  const isDue = Boolean(existing?.remindAt && existing.remindAt <= now);
  const presets = [
    { id: "30m", label: "30m", value: "30m" },
    { id: "1h", label: "1h", value: "1h" },
    { id: "2h", label: "2h", value: "2h" },
    { id: "4h", label: "4h", value: "4h" },
    { id: "tomorrow", label: "Tomorrow 9am", value: "tomorrow" },
  ];
  return v_flex().id("reminder-dialog").track_focus(view.handle)
    .on_key_down((event, cx) => {
      if (event.key === "escape") { cx.stop_propagation(); close(view); }
    })
    .size_full().p(18).gap(10).bg(t.popover).text_color(t.foreground)
    .child(div().truncate().text_size(15.5).font_semibold().child(`Remind me · ${target?.name ?? ""}`))
    .when(Boolean(existing?.remindAt), (el) => el.child(
      h_flex().px(10).py(6).gap(6).items_center().rounded(7)
        .bg(isDue ? `${t.blocked}22` : t.raised)
        .text_size(11.5).text_color(isDue ? t.blocked : t.muted)
        .child(svg("mods/workspace-chrome/clock.svg").size(12).flex_none().text_color(isDue ? t.blocked : t.accent))
        .child(div().flex_1().min_w(0).truncate().child(
          `${isDue ? "Reminder due" : "Currently scheduled"}: ${formatReminderDetail(existing.remindAt, now)}`,
        )),
    ))
    .child(v_flex().gap(5)
      .child(div().text_size(11).text_color(t.dim).child("Quick pick"))
      .child(h_flex().gap(6).flex_wrap().children(presets.map((preset) =>
        h_flex().id(`remind-preset-${preset.id}`).h(28).px(10).items_center().justify_center().rounded(7)
          .border_1().border_color(t.input).bg(t.raised).text_size(11.5).text_color(t.foreground)
          .cursor_pointer().hover((style) => style.bg(t.hover).border_color(t.accent))
          .on_click((_event, cx) => submitReminder(view, cx, preset.value))
          .child(preset.label),
      ))))
    .child(v_flex().gap(4)
      .child(div().text_size(11).text_color(t.dim).child("Or in how many hours / duration"))
      .child(Input.new(view.durationInput).h(34).px(10).rounded(8).border_1().border_color(t.input).bg(t.background).text_size(12))
      .child(div().text_size(10.5).text_color(parsedPreview ? t.accent : t.dim).child(
        parsedPreview
          ? `Reminds ${formatReminderDetail(parsedPreview.remindAt, now)}`
          : "Bare numbers are hours (e.g. 2, 1.5, 45m, 1d, tomorrow)",
      )))
    .child(v_flex().gap(4)
      .child(div().text_size(11).text_color(t.dim).child("Note (optional)"))
      .child(Input.new(view.noteInput).h(34).px(10).rounded(8).border_1().border_color(t.input).bg(t.background).text_size(12)))
    .when(Boolean(view.error), (el) => el.child(div().text_size(11).text_color(t.blocked).child(view.error)))
    .child(h_flex().pt(2).gap(8).items_center()
      .when(Boolean(existing?.remindAt), (el) => el.child(button("remind-clear", "Clear reminder", t, () => {
        clearFollowUp(targetType, target.id, { clearReminder: true });
        close(view);
        notify({ title: "Reminder cleared", body: target.name, level: "info", timeout: 2000 });
      }, false, true)))
      .child(div().flex_1())
      .child(button("remind-cancel", "Cancel", t, () => close(view)))
      .child(button("remind-save", "Set reminder", t, (_event, cx) => submitReminder(view, cx), true)));
}

export function renderMenu(view) {
  const t = theme();
  if (view.mode === "feature-menu") return renderFeatureMenu(view, t);
  if (view.mode === "space-menu") return renderSpaceMenu(view, t);
  if (view.mode === "bulk-space-menu") return renderBulkSpaceMenu(view, t);
  if (view.mode === "folder-menu") return renderFolderMenu(view, t);
  if (view.mode === "create-folder") return renderCreateFolder(view, t);
  if (view.mode === "color-picker") return renderColorPicker(view, t);
  if (view.mode === "rename-feature" || view.mode === "rename-space" || view.mode === "rename-folder") return renderRename(view, t);
  if (view.mode === "feature-issue") return renderIssueForm(view, t);
  if (view.mode === "reminder") return renderReminder(view, t);
  if (view.mode === "delete-feature") return renderDeleteFeature(view, t);
  if (view.mode === "delete-space") return renderDeleteSpace(view, t);
  if (view.mode === "delete-spaces") return renderDeleteSpaces(view, t);
  if (view.mode === "pr-picker") return renderPRPicker(view, t);
  return div().size_full();
}
