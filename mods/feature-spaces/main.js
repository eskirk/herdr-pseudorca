import { View, div, image, svg } from "gpui-kit";
import { HoverCard, Input, InputState, h_flex, v_flex } from "gpui-base";
import { agents, checking, focused, layout, layoutOptions, nextCommand, notify, openOverlay, panes, props, run, setShared, shared, spaces, terminals, theme, window } from "herdr";
import {
  CLEAR_SELECTION_KEY, PENDING_SPACE_PARENT_KEY, aggregatePullRequestStatus, applyDragDrop, applyFeatureReorder,
  basename, collectDueReminders, computeHerdrMovePlan, computeSpaceSelection, consumePendingSpaceParent,
  ensureFeatureContext, featureSpaceLayoutFlags, featureTree, fetchPullRequestForPath, forkPiSessionInHerdr,
  formatActivityAge, formatReminderBadge, formatReminderDetail, latestActivityForSpaces, listRepositoryWorktrees,
  newSpaceAgentArgs, normalizePath, otherSpacesTree, pathKey, preferences, readRegistry, renameFeature,
  renameSpaceFolder, savePreferences, setNeedsInput, setSpacesPinned, shouldCheckBranchPR, statePathFrom,
  summarizeFollowUps, summarizeSpaceAgents, trackActivity, wouldIntroduceCycle,
} from "./lib.js";
import { initForm, initPicker, renderForm, renderPicker } from "./form.js";
import { initMenu, renderMenu } from "./menus.js";

const PR_TTL_MS = 120_000;
const PR_ERROR_TTL_MS = 60_000;
const PR_CONCURRENCY = 3;
const DRAG_THRESHOLD_PX = 5;
const COLLAPSED_SECTIONS_KEY = "feature-spaces.collapsed-sections";
const SPACES_AUTO_SHRUNK_KEY = "feature-spaces.auto-shrunk";
const SPACES_EXPANDED_SIZE_KEY = "feature-spaces.expanded-size";
const COLLAPSED_SPACES_PX = 108;

function findLayoutNode(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findLayoutNode(child, id);
    if (found) return found;
  }
  return null;
}

function readSavedSpacesSize() {
  try {
    const parsed = JSON.parse(localStorage.getItem(SPACES_EXPANDED_SIZE_KEY) ?? "null");
    if (!parsed || typeof parsed !== "object") return null;
    if (typeof parsed.weight === "number" && parsed.weight > 0) return { weight: parsed.weight };
    if (typeof parsed.px === "number" && parsed.px >= 130) return { px: parsed.px };
  } catch {}
  return null;
}

const PR_STYLE = {
  open: { icon: "mods/feature-spaces/pr-open.svg", color: "#3fb950", label: "Open" },
  draft: { icon: "mods/feature-spaces/pr-draft.svg", color: "#8b949e", label: "Draft" },
  merged: { icon: "mods/feature-spaces/pr-merged.svg", color: "#a371f7", label: "Merged" },
  closed: { icon: "mods/feature-spaces/pr-closed.svg", color: "#f85149", label: "Closed" },
};

const CHECK_STYLE = {
  passing: { icon: "mods/workspace-chrome/circle-check.svg", color: "#3fb950", label: "Checks passing" },
  failing: { icon: "mods/feature-spaces/circle-x.svg", color: "#f85149", label: "Actions failing" },
  pending: { icon: "mods/workspace-chrome/clock.svg", color: "#d29922", label: "Checks running" },
};

const REVIEW_LABELS = {
  APPROVED: "Approved",
  CHANGES_REQUESTED: "Changes requested",
  REVIEW_REQUIRED: "Review required",
};

function place(space, allPanes) {
  const tabIds = new Set((space.tabs ?? []).map((tab) => tab.id));
  return normalizePath(allPanes.find((pane) => tabIds.has(pane.tab) && pane.cwd)?.cwd || space.folder);
}

function spaceBranch(space, allPanes, worktreeDetails) {
  if (!space) return null;
  if (space.branch) return space.branch;
  const tabIds = new Set((space.tabs ?? []).map((tab) => tab.id));
  const paneBranch = allPanes.find((pane) => tabIds.has(pane.tab) && pane.branch)?.branch;
  if (paneBranch) return paneBranch;
  const location = place(space, allPanes) || space.folder;
  return worktreeDetails.get(pathKey(location))?.branch ?? null;
}

function covers(parent, child) {
  const root = pathKey(parent);
  const path = pathKey(child);
  return root && path && (root === path || path.startsWith(`${root}/`));
}

function findSpace(path, allSpaces, allPanes) {
  const target = pathKey(path);
  return allSpaces.map((space) => {
    const locations = [pathKey(space.folder), pathKey(place(space, allPanes))].filter(Boolean);
    const score = Math.min(...locations.map((location) => {
      if (location === target) return 0;
      if (covers(target, location)) return location.length - target.length;
      return Infinity;
    }));
    return { space, score };
  }).filter((item) => Number.isFinite(item.score)).sort((a, b) => a.score - b.score)[0]?.space ?? null;
}

// builds O(1) lookup tables once per render to avoid quadratic scans over spaces, panes, and agents
function buildRenderIndex(allSpaces, allPanes, allAgents, worktreeDetails) {
  const spaceById = new Map();
  const tabToSpace = new Map();
  for (const space of allSpaces) {
    spaceById.set(space.id, space);
    for (const tab of space.tabs ?? []) tabToSpace.set(tab.id, space.id);
  }

  const cwdBySpace = new Map();
  const paneBranchBySpace = new Map();
  for (const pane of allPanes) {
    const spaceId = tabToSpace.get(pane.tab);
    if (!spaceId) continue;
    if (pane.cwd && !cwdBySpace.has(spaceId)) cwdBySpace.set(spaceId, normalizePath(pane.cwd));
    if (pane.branch && !paneBranchBySpace.has(spaceId)) paneBranchBySpace.set(spaceId, pane.branch);
  }

  const placeBySpace = new Map();
  const branchBySpace = new Map();
  const exactSpaceByPath = new Map();
  const spaceLocations = [];
  for (const space of allSpaces) {
    const location = cwdBySpace.get(space.id) || normalizePath(space.folder);
    placeBySpace.set(space.id, location);
    const branch = space.branch
      || paneBranchBySpace.get(space.id)
      || worktreeDetails.get(pathKey(location || space.folder))?.branch
      || null;
    branchBySpace.set(space.id, branch);
    const folderKey = pathKey(space.folder);
    const placeKey = pathKey(location);
    if (folderKey && !exactSpaceByPath.has(folderKey)) exactSpaceByPath.set(folderKey, space);
    if (placeKey && !exactSpaceByPath.has(placeKey)) exactSpaceByPath.set(placeKey, space);
    if (folderKey || placeKey) spaceLocations.push({ space, folderKey, placeKey });
  }

  const findCache = new Map();
  const findSpaceByPath = (path) => {
    const target = pathKey(path);
    if (!target) return null;
    if (findCache.has(target)) return findCache.get(target);
    const exact = exactSpaceByPath.get(target);
    if (exact) {
      findCache.set(target, exact);
      return exact;
    }
    let bestSpace = null;
    let bestScore = Infinity;
    const prefix = `${target}/`;
    for (const entry of spaceLocations) {
      let score = Infinity;
      if (entry.folderKey && entry.folderKey.startsWith(prefix)) {
        score = Math.min(score, entry.folderKey.length - target.length);
      }
      if (entry.placeKey && entry.placeKey.startsWith(prefix)) {
        score = Math.min(score, entry.placeKey.length - target.length);
      }
      if (score < bestScore) {
        bestScore = score;
        bestSpace = entry.space;
      }
    }
    findCache.set(target, bestSpace);
    return bestSpace;
  };

  const agentsBySpace = new Map();
  const waitingBySpace = new Map();
  const workingBySpace = new Map();
  for (const agent of allAgents) {
    if (!agent?.space) continue;
    const allForSpace = agentsBySpace.get(agent.space) ?? [];
    allForSpace.push(agent);
    agentsBySpace.set(agent.space, allForSpace);
    if (agent.status === "blocked" || agent.status === "done") {
      const list = waitingBySpace.get(agent.space) ?? [];
      list.push(agent);
      waitingBySpace.set(agent.space, list);
    } else if (agent.status === "working") {
      const list = workingBySpace.get(agent.space) ?? [];
      list.push(agent);
      workingBySpace.set(agent.space, list);
    }
  }
  const sortWaiting = (a, b) => Number(b.status === "blocked") - Number(a.status === "blocked") || Number(b.seq ?? 0) - Number(a.seq ?? 0);
  const sortWorking = (a, b) => Number(b.seq ?? 0) - Number(a.seq ?? 0);
  for (const list of waitingBySpace.values()) if (list.length > 1) list.sort(sortWaiting);
  for (const list of workingBySpace.values()) if (list.length > 1) list.sort(sortWorking);

  const summaryCache = new Map();
  const agentSummaryFor = (spaceId) => {
    if (!spaceId) return null;
    if (summaryCache.has(spaceId)) return summaryCache.get(spaceId);
    const summary = summarizeSpaceAgents(agentsBySpace.get(spaceId));
    summaryCache.set(spaceId, summary);
    return summary;
  };

  const emptyAttention = { status: null, count: 0, agent: null, working: false, workingCount: 0, workingAgent: null };
  const attentionFor = (spaceIds) => {
    if (!spaceIds?.length) return emptyAttention;
    let waitingCount = 0;
    let bestWaiting = null;
    let workingCount = 0;
    let bestWorking = null;
    let anySpaceWorking = false;
    let anySpaceBlocked = false;
    let anySpaceDone = false;
    const seen = spaceIds.length > 1 ? new Set() : null;
    for (const id of spaceIds) {
      if (!id) continue;
      if (seen) {
        if (seen.has(id)) continue;
        seen.add(id);
      }
      const space = spaceById.get(id);
      if (space) {
        if (space.status === "working") anySpaceWorking = true;
        else if (space.status === "blocked") anySpaceBlocked = true;
        else if (space.status === "done") anySpaceDone = true;
      }
      const waiting = waitingBySpace.get(id);
      if (waiting?.length) {
        waitingCount += waiting.length;
        const top = waiting[0];
        if (!bestWaiting || sortWaiting(top, bestWaiting) < 0) bestWaiting = top;
      }
      const running = workingBySpace.get(id);
      if (running?.length) {
        workingCount += running.length;
        const top = running[0];
        if (!bestWorking || sortWorking(top, bestWorking) < 0) bestWorking = top;
      }
    }
    const working = workingCount > 0 || anySpaceWorking;
    const resolvedWorkingCount = workingCount || (anySpaceWorking ? 1 : 0);
    if (bestWaiting) {
      return { status: bestWaiting.status, count: waitingCount, agent: bestWaiting, working, workingCount: resolvedWorkingCount, workingAgent: bestWorking };
    }
    if (anySpaceBlocked) return { status: "blocked", count: 1, agent: null, working, workingCount: resolvedWorkingCount, workingAgent: bestWorking };
    if (anySpaceDone) return { status: "done", count: 1, agent: null, working, workingCount: resolvedWorkingCount, workingAgent: bestWorking };
    return working ? { status: null, count: 0, agent: null, working: true, workingCount: resolvedWorkingCount, workingAgent: bestWorking } : emptyAttention;
  };

  return {
    spaceById,
    placeFor: (space) => (space ? (placeBySpace.get(space.id) ?? normalizePath(space.folder)) : ""),
    branchFor: (space) => (space ? (branchBySpace.get(space.id) ?? null) : null),
    findSpace: findSpaceByPath,
    attentionFor,
    agentSummaryFor,
  };
}

function collectDescendantIds(rootId, childrenMap, filterSet = null) {
  const result = [];
  const visited = new Set([rootId]);
  const walk = (id) => {
    for (const child of childrenMap.get(id) ?? []) {
      const childId = typeof child === "string" ? child : child.id;
      if (visited.has(childId)) continue;
      visited.add(childId);
      if (!filterSet || filterSet.has(childId)) result.push(childId);
      walk(childId);
    }
  };
  walk(rootId);
  return result;
}

function memberLabel(path, worktree) {
  const parts = normalizePath(path).split("/").filter(Boolean);
  const branch = worktree?.branch ?? parts.at(-1) ?? path;
  const repository = basename(worktree?.repository) || parts.at(-2) || "repository";
  return `${repository} · ${branch}`;
}

function button(id, label, t, action, tooltip) {
  return h_flex().id(id).h(23).px(7).gap(4).items_center().justify_center().rounded(6)
    .border_1().border_color(t.border).bg(t.raised).text_color(t.muted).text_size(10.5).cursor_pointer()
    .hover((style) => style.bg(t.hover).text_color(t.foreground))
    .when(Boolean(tooltip), (el) => el.tooltip(tooltip))
    .on_mouse_down("left", stopEvent)
    .on_click((event, cx) => {
      cx.stop_propagation();
      action(event, cx);
    }).child(label);
}

function stopEvent(_event, cx) {
  cx.stop_propagation();
}

function checkSummary(pr) {
  const parts = [];
  if (pr.failedCount) parts.push(`${pr.failedCount} failed`);
  if (pr.pendingCount) parts.push(`${pr.pendingCount} pending`);
  if (pr.passedCount) parts.push(`${pr.passedCount} passed`);
  return parts.join(" · ") || "No checks reported";
}

function appIcon(program, size, t) {
  if (!program?.icon) return null;
  return program.tint
    ? svg(program.icon).size(size).flex_none().text_color(t.muted)
    : image(program.icon).size(size).flex_none();
}

function treeGuides(lines, t, height = 28) {
  if (!lines?.length) return [];
  const elbowHeight = Math.min(15, Math.floor(height / 2));
  return lines.map((mark) => {
    if (mark === "├") {
      return div().relative().w(14).h(height).mr(4).flex_none()
        .child(div().absolute().left(0).top(0).bottom(0).w(1.5).bg(t.input))
        .child(div().absolute().left(0).top(0).w(11).h(elbowHeight).border_l(1.5).border_b(1.5).rounded_bl(5).border_color(t.input));
    }
    if (mark === "└") {
      return div().self_start().w(11).h(elbowHeight).mr(7).flex_none()
        .border_l(1.5).border_b(1.5).rounded_bl(5).border_color(t.input);
    }
    if (mark === "│") {
      return div().w(14).h(height).mr(4).flex_none().border_l(1.5).border_color(t.input);
    }
    return div().w(14).h(height).mr(4).flex_none();
  });
}

function dropLine(position, t) {
  return h_flex().absolute().left(6).right(6).h(2).items_center()
    .when(position === "before", (el) => el.top(0))
    .when(position === "after", (el) => el.bottom(0))
    .child(div().size(5).rounded(3).flex_none().bg(t.accent))
    .child(div().flex_1().h(2).bg(t.accent));
}

export default class FeatureSpaces extends View {
  init(_props, cx) {
    this.options = props() ?? {};
    this.statePath = statePathFrom(this.options);
    this.mode = this.options.mode ?? "sidebar";
    if (this.mode === "feature" || this.mode === "space") {
      initForm(this, cx);
      return;
    }
    if (this.mode === "worktree-picker" || this.mode === "parent-picker" || this.mode === "space-parent-picker") {
      initPicker(this, cx);
      return;
    }
    if (this.mode !== "sidebar") {
      initMenu(this, cx);
      return;
    }
    this.features = [];
    this.worktreeDetails = new Map();
    this.prCache = new Map();
    this.prInFlight = new Set();
    this.activePrCardId = null;
    this.copiedPrUrl = null;
    this.copiedPrTimer = null;
    this.activityPersistTimer = null;
    this.activityDirty = false;
    this.loading = false;
    this.error = null;
    this.creatingContext = new Set();
    this.renaming = null;
    this.renameInput = null;
    this.renameStartedAt = 0;
    this.lastToggleClick = null;
    this.drag = null;
    this.dropTarget = null;
    this.suppressClickUntil = 0;
    this.visibleOtherIds = [];
    this.visibleFeatureIds = [];
    this.visibleSpaceIds = [];
    this.spacePathById = new Map();
    this.selectedSpaceIds = new Set();
    this.selectionAnchorId = null;
    this.lastClearSelectionSeq = Number(shared(CLEAR_SELECTION_KEY) ?? 0);
    try { this.collapsed = new Set(JSON.parse(localStorage.getItem("feature-spaces.collapsed") ?? "[]")); }
    catch { this.collapsed = new Set(); }
    try { this.collapsedSpaces = new Set(JSON.parse(localStorage.getItem("feature-spaces.collapsed-spaces") ?? "[]")); }
    catch { this.collapsedSpaces = new Set(); }
    try { this.collapsedSections = new Set(JSON.parse(localStorage.getItem(COLLAPSED_SECTIONS_KEY) ?? "[]")); }
    catch { this.collapsedSections = new Set(); }
    this.spacesAutoShrunk = !checking() && localStorage.getItem(SPACES_AUTO_SHRUNK_KEY) === "true";
    this.ignoreSpacesExpandUntil = 0;
    try { this.activityState = JSON.parse(localStorage.getItem("feature-spaces.activity") ?? "{}"); }
    catch { this.activityState = {}; }
    if (!this.activityState || typeof this.activityState !== "object" || Array.isArray(this.activityState)) {
      this.activityState = {};
    }
    this.activityBySpace = new Map();
    for (const [spaceId, entry] of Object.entries(this.activityState.spaces ?? {})) {
      const at = Number(entry?.at ?? 0);
      if (Number.isFinite(at) && at > 0) this.activityBySpace.set(spaceId, at);
    }
    if (checking()) return;
    this.loadFeatures(cx);
    cx.timer.after(200, (cx) => this.syncActivity(cx));
    cx.timer.after(1000, (cx) => this.checkDueReminders(cx));
    cx.timer.every(300, (cx) => {
      const attached = shared(PENDING_SPACE_PARENT_KEY) ? consumePendingSpaceParent(spaces()) : null;
      let changed = Boolean(attached);
      if (attached?.parentId) {
        if (this.collapsedSpaces.delete(attached.parentId)) {
          try { localStorage.setItem("feature-spaces.collapsed-spaces", JSON.stringify([...this.collapsedSpaces])); } catch {}
        }
        if (this.collapsed.delete(attached.parentId)) {
          try { localStorage.setItem("feature-spaces.collapsed", JSON.stringify([...this.collapsed])); } catch {}
        }
      }
      const clearSeq = Number(shared(CLEAR_SELECTION_KEY) ?? 0);
      if (clearSeq !== this.lastClearSelectionSeq) {
        this.lastClearSelectionSeq = clearSeq;
        if (this.selectedSpaceIds.size) {
          this.selectedSpaceIds.clear();
          changed = true;
        }
      }
      if (changed) cx.notify();
    });
    cx.timer.every(3000, (cx) => {
      if (!window()?.visible) return;
      this.syncActivity(cx);
    });
    cx.timer.every(15000, (cx) => {
      // check reminders even while the window is hidden so macOS notifications fire on time
      this.checkDueReminders(cx);
      if (!window()?.visible) return;
      this.loadFeatures(cx);
      this.refreshPullRequests(cx, false);
      cx.notify();
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (command === "new-feature") this.openForm("feature");
        else if (command === "new-space") this.openForm("space");
        else if (command === "new-space-from-pr") this.openForm("space", { initialSource: "pr" });
        else if (command === "quick-space") {
          const activeSpace = spaces().find((item) => item.active);
          run("space.new", {
            ...(activeSpace?.machine ? { machine: activeSpace.machine } : {}),
            ...newSpaceAgentArgs(layoutOptions()),
          });
        }
        else if (command === "new-folder") this.openCreateFolder();
        else if (command === "fork-pi-session") cx.spawn(async () => forkPiSessionInHerdr({ direction: "right" }));
        else if (command === "fork-pi-session-down") cx.spawn(async () => forkPiSessionInHerdr({ direction: "down" }));
        else if (command === "toggle-needs-input") {
          const activeSpace = spaces().find((item) => item.active);
          if (activeSpace) {
            const wasNeedsInput = Boolean(preferences().spaceFollowUps[activeSpace.id]?.needsInput);
            setNeedsInput("space", activeSpace.id, !wasNeedsInput);
            cx.notify();
            notify({
              title: wasNeedsInput ? "Cleared needs input" : "Marked as needs input",
              body: activeSpace.name,
              level: "info",
              timeout: 2000,
            });
          }
        } else if (command === "remind-current-space") {
          const activeSpace = spaces().find((item) => item.active);
          if (activeSpace) this.openReminderDialog("space", activeSpace);
        } else if (command === "toggle-section-features") {
          this.toggleSection("features", cx);
        } else if (command === "toggle-section-other") {
          this.toggleSection("other", cx);
        } else if (command === "refresh") {
          this.loadFeatures(cx);
          this.refreshPullRequests(cx, true);
        } else if (command.startsWith("toggle-")) {
          const slug = command.slice("toggle-".length);
          const feature = this.features.find((item) => this.slug(item.name) === slug);
          if (feature) this.toggle(feature.id, cx);
        }
      }
    });
  }

  close() {
    this.copiedPrTimer?.cancel();
    this.copiedPrTimer = null;
    this.activityPersistTimer?.cancel();
    this.activityPersistTimer = null;
    if (this.activityDirty) {
      this.activityDirty = false;
      try { localStorage.setItem("feature-spaces.activity", JSON.stringify(this.activityState)); } catch {}
    }
  }

  // keeps terminal polling and localStorage persistence off the synchronous render path
  syncActivity(cx) {
    const tracked = trackActivity(this.activityState, {
      spaces: spaces(),
      agents: agents(),
      panes: panes(),
      terminals: terminals(),
      now: Date.now(),
    });
    this.activityState = tracked.state;
    const prevMap = this.activityBySpace;
    let mapChanged = tracked.changed || prevMap.size !== tracked.activityBySpace.size;
    if (!mapChanged) {
      for (const [id, at] of tracked.activityBySpace) {
        if (prevMap.get(id) !== at) { mapChanged = true; break; }
      }
    }
    this.activityBySpace = tracked.activityBySpace;
    if (tracked.changed) {
      this.activityDirty = true;
      if (!this.activityPersistTimer) {
        this.activityPersistTimer = cx.timer.after(3000, () => {
          this.activityPersistTimer = null;
          if (!this.activityDirty) return;
          this.activityDirty = false;
          try { localStorage.setItem("feature-spaces.activity", JSON.stringify(this.activityState)); } catch {}
        });
      }
    }
    if (mapChanged) cx.notify();
  }

  // fires one-shot notifications when scheduled space or feature reminders come due
  checkDueReminders(cx) {
    const prefs = preferences();
    const hasFeatureFollowUps = Object.keys(prefs.featureFollowUps).length > 0;
    const hasSpaceFollowUps = Object.keys(prefs.spaceFollowUps).length > 0;
    if (!hasFeatureFollowUps && !hasSpaceFollowUps) return;
    const now = Date.now();
    const featureDue = hasFeatureFollowUps
      ? collectDueReminders(this.features, prefs.featureFollowUps, now)
      : { due: [], changed: false, nextFollowUps: prefs.featureFollowUps };
    const spaceDue = hasSpaceFollowUps
      ? collectDueReminders(spaces(), prefs.spaceFollowUps, now)
      : { due: [], changed: false, nextFollowUps: prefs.spaceFollowUps };
    if (!featureDue.changed && !spaceDue.changed) return;
    savePreferences({
      ...prefs,
      featureFollowUps: featureDue.nextFollowUps,
      spaceFollowUps: spaceDue.nextFollowUps,
    });
    for (const item of [...featureDue.due, ...spaceDue.due]) {
      notify({
        title: `Reminder · ${item.name}`,
        body: item.note || "Time to return to this workspace.",
        level: "warning",
        timeout: 8000,
      });
    }
    cx.notify();
  }

  openReminderDialog(targetType, target) {
    openOverlay({
      mod: "feature-spaces",
      kind: "dialog",
      width: 460,
      height: 410,
      props: {
        ...this.options,
        mode: "reminder",
        statePath: this.statePath,
        targetType,
        target,
      },
    });
  }

  slug(name) {
    return String(name ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  }

  loadFeatures(cx) {
    if (this.loading) return;
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        const { state } = await readRegistry(this.statePath);
        const details = await Promise.all(state.repositories.map(async (repository) => {
          try { return await listRepositoryWorktrees(repository); } catch { return []; }
        }));
        this.worktreeDetails = new Map(details.flat().map((worktree) => [pathKey(worktree.path), worktree]));
        this.features = state.features.filter((feature) => Array.isArray(feature.worktrees) && feature.worktrees.length > 0);
        const featureMeta = this.features.map((feature) => ({
          id: feature.id,
          name: feature.name,
          rootPath: feature.rootPath ?? null,
          worktrees: Array.isArray(feature.worktrees) ? feature.worktrees : [],
        }));
        const metaKey = JSON.stringify(featureMeta);
        if (metaKey !== this.lastPublishedFeatureMeta) {
          this.lastPublishedFeatureMeta = metaKey;
          setShared("feature-spaces.feature-meta", featureMeta);
        }
        this.error = null;
      } catch (error) {
        this.error = String(error?.message ?? error);
      }
      this.loading = false;
      this.refreshPullRequests(cx, false);
      cx.notify();
    });
  }

  collectPRTargets() {
    const targets = new Map();
    const register = (path, branch) => {
      const normalized = normalizePath(path);
      const key = pathKey(normalized);
      if (!key || !shouldCheckBranchPR(branch)) return;
      if (!targets.has(key)) targets.set(key, { key, path: normalized, branch: String(branch).trim() });
    };
    for (const feature of this.features) {
      for (const path of feature.worktrees ?? []) {
        const worktree = this.worktreeDetails.get(pathKey(path));
        register(path, worktree?.branch);
      }
    }
    const allPanes = panes();
    for (const space of spaces()) {
      if (space.machine) continue;
      const location = place(space, allPanes) || space.folder;
      const branch = spaceBranch(space, allPanes, this.worktreeDetails);
      register(location, branch);
    }
    return [...targets.values()];
  }

  refreshPullRequests(cx, force = false, specificTargets = null) {
    const now = Date.now();
    const candidates = specificTargets ?? this.collectPRTargets();
    const due = candidates.filter((target) => {
      if (this.prInFlight.has(target.key)) return false;
      if (force) return true;
      const cached = this.prCache.get(target.key);
      if (!cached) return true;
      if (cached.branch !== target.branch) return true;
      const ttl = cached.result?.kind === "unavailable" ? PR_ERROR_TTL_MS : PR_TTL_MS;
      return now - cached.checkedAt >= ttl;
    });
    if (!due.length) return;
    for (const target of due) this.prInFlight.add(target.key);
    cx.spawn(async (cx) => {
      let cursor = 0;
      const worker = async () => {
        while (cursor < due.length) {
          const target = due[cursor++];
          try {
            const result = await fetchPullRequestForPath(target.path);
            this.prCache.set(target.key, { branch: target.branch, checkedAt: Date.now(), result });
          } finally {
            this.prInFlight.delete(target.key);
          }
          cx.notify();
        }
      };
      await Promise.all(Array.from({ length: Math.min(PR_CONCURRENCY, due.length) }, worker));
    });
  }

  pullRequestForPath(path, branch) {
    const key = pathKey(path);
    if (!key) return null;
    const entry = this.prCache.get(key);
    if (!entry || entry.result?.kind !== "found") return null;
    if (branch && entry.branch && entry.branch !== branch) return null;
    return entry.result.pr;
  }

  // collects deduplicated pull requests and refresh targets across a list of space ids
  collectPullRequestsForSpaces(spaceIds, idx, prs = [], prTargets = [], seenUrls = new Set()) {
    for (const id of spaceIds ?? []) {
      const space = idx.spaceById.get(id);
      if (!space || space.machine) continue;
      const location = idx.placeFor(space) || space.folder;
      const branch = idx.branchFor(space);
      if (shouldCheckBranchPR(branch)) {
        prTargets.push({ key: pathKey(location), path: normalizePath(location), branch });
      }
      const pr = this.pullRequestForPath(location, branch);
      if (pr && !seenUrls.has(pr.url)) {
        seenUrls.add(pr.url);
        prs.push(pr);
      }
    }
    return { prs, prTargets };
  }

  toggleSection(section, cx) {
    if (this.collapsedSections.has(section)) this.collapsedSections.delete(section);
    else this.collapsedSections.add(section);
    try { localStorage.setItem(COLLAPSED_SECTIONS_KEY, JSON.stringify([...this.collapsedSections])); } catch {}

    // when both sidebar space sections are collapsed, shrink the Spaces block so Agents gets the reclaimed room
    const bothCollapsed = this.collapsedSections.has("features") && this.collapsedSections.has("other");
    const root = layout();
    const spacesNode = findLayoutNode(root, "spaces");
    const agentsNode = findLayoutNode(root, "agents");
    if (bothCollapsed) {
      const agentsExpanded = agentsNode?.size?.weight !== undefined || (agentsNode?.size?.px ?? 100) > 56;
      if (agentsExpanded && spacesNode) {
        const currentSize = spacesNode.size;
        if (currentSize && ((typeof currentSize.weight === "number" && currentSize.weight > 0) || (typeof currentSize.px === "number" && currentSize.px >= 130))) {
          try { localStorage.setItem(SPACES_EXPANDED_SIZE_KEY, JSON.stringify(currentSize)); } catch {}
          if (typeof currentSize.weight === "number" && currentSize.weight > 0) {
            setShared("feature-spaces.expandedWeight", currentSize.weight);
          }
        }
        this.spacesAutoShrunk = true;
        try { localStorage.setItem(SPACES_AUTO_SHRUNK_KEY, "true"); } catch {}
        this.ignoreSpacesExpandUntil = Date.now() + 500;
        run("layout.resize", { id: "spaces", px: COLLAPSED_SPACES_PX });
      }
    } else if (this.spacesAutoShrunk) {
      const restored = readSavedSpacesSize() ?? { weight: 1 };
      this.spacesAutoShrunk = false;
      try { localStorage.setItem(SPACES_AUTO_SHRUNK_KEY, "false"); } catch {}
      this.ignoreSpacesExpandUntil = Date.now() + 500;
      run("layout.resize", { id: "spaces", ...restored });
    }
    cx.notify();
  }

  toggle(featureId, cx) {
    if (this.collapsed.has(featureId)) this.collapsed.delete(featureId);
    else this.collapsed.add(featureId);
    localStorage.setItem("feature-spaces.collapsed", JSON.stringify([...this.collapsed]));
    cx.notify();
  }

  toggleSpace(id, cx) {
    if (this.collapsedSpaces.has(id)) this.collapsedSpaces.delete(id);
    else this.collapsedSpaces.add(id);
    localStorage.setItem("feature-spaces.collapsed-spaces", JSON.stringify([...this.collapsedSpaces]));
    cx.notify();
  }

  // multi-select spaces with shift+click (range) and cmd/ctrl+click (toggle)
  handleSpaceClick(space, event, cx) {
    const shift = Boolean(event?.modifiers?.shift);
    const toggle = Boolean(event?.modifiers?.platform || event?.modifiers?.control);
    if (shift || toggle) {
      const activeSpaceId = spaces().find((item) => item.active)?.id ?? null;
      const next = computeSpaceSelection({
        clickedId: space.id,
        visibleIds: this.visibleSpaceIds,
        selectedIds: [...this.selectedSpaceIds],
        anchorId: this.selectionAnchorId,
        activeSpaceId,
        shift,
        toggle,
      });
      this.selectedSpaceIds = new Set(next.selectedIds);
      this.selectionAnchorId = next.anchorId;
      cx.notify();
      return true;
    }
    if (this.selectedSpaceIds.size) {
      this.selectedSpaceIds.clear();
      cx.notify();
    }
    this.selectionAnchorId = space.id;
    return false;
  }

  clearSelection(cx) {
    if (!this.selectedSpaceIds.size) return;
    this.selectedSpaceIds.clear();
    cx.notify();
  }

  selectedSpaceEntries(allSpaces, allPanes) {
    if (!this.selectedSpaceIds.size) return [];
    const byId = new Map(allSpaces.map((space) => [space.id, space]));
    const orderedIds = [
      ...this.visibleSpaceIds.filter((id) => this.selectedSpaceIds.has(id) && byId.has(id)),
      ...[...this.selectedSpaceIds].filter((id) => !this.visibleSpaceIds.includes(id) && byId.has(id)),
    ];
    return orderedIds.map((id) => {
      const space = byId.get(id);
      const worktreePath = this.spacePathById.get(id) ?? place(space, allPanes) ?? space.folder;
      return { space, worktreePath };
    });
  }

  selectedPullUrls(entries, allPanes) {
    const urls = [];
    const seen = new Set();
    for (const { space, worktreePath } of entries) {
      if (space.machine) continue;
      const branch = spaceBranch(space, allPanes, this.worktreeDetails);
      const pr = this.pullRequestForPath(worktreePath || space.folder, branch);
      if (pr?.url && !seen.has(pr.url)) {
        seen.add(pr.url);
        urls.push(pr.url);
      }
    }
    return urls;
  }

  handleSpaceContextMenu(space, path, event, cx) {
    cx.stop_propagation();
    if (this.selectedSpaceIds.size > 1 && this.selectedSpaceIds.has(space.id)) {
      this.openBulkSpaceMenu(event?.position);
      return;
    }
    if (this.selectedSpaceIds.size) {
      this.selectedSpaceIds.clear();
      cx.notify();
    }
    this.selectionAnchorId = space.id;
    this.openSpaceMenu(space, path, event?.position);
  }

  // drag and drop for reordering spaces, folders, and feature groups
  beginDrag(section, kind, id, event) {
    if (this.renaming) return;
    if ((event?.click_count ?? 1) >= 2) return;
    if (event?.modifiers?.shift || event?.modifiers?.platform || event?.modifiers?.control) return;
    let ids = [id];
    if (section === "other" && kind === "space" && this.selectedSpaceIds.size > 1 && this.selectedSpaceIds.has(id)) {
      const selectedOther = this.visibleOtherIds.filter((itemId) => this.selectedSpaceIds.has(itemId));
      if (selectedOther.length) ids = selectedOther;
    }
    this.drag = {
      section,
      kind,
      id,
      ids,
      startX: event?.position?.x ?? 0,
      startY: event?.position?.y ?? 0,
      active: false,
    };
    this.dropTarget = null;
  }

  handleWindowMouseMove(event, cx) {
    if (!this.drag) return;
    if (event.pressed_button !== "left") {
      const wasActive = this.drag.active;
      this.drag = null;
      this.dropTarget = null;
      if (wasActive) cx.notify();
      return;
    }
    if (!this.drag.active) {
      const dx = (event.position?.x ?? 0) - this.drag.startX;
      const dy = (event.position?.y ?? 0) - this.drag.startY;
      if (Math.hypot(dx, dy) >= DRAG_THRESHOLD_PX) {
        this.drag.active = true;
        cx.notify();
      }
    }
  }

  hoverDrop(section, kind, id, event, cx, options = {}) {
    if (!this.drag || this.drag.section !== section) return;
    if (event.pressed_button !== "left") return;
    if (!this.drag.active) {
      const dx = (event.position?.x ?? 0) - this.drag.startX;
      const dy = (event.position?.y ?? 0) - this.drag.startY;
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
      this.drag.active = true;
    }
    const draggedIds = this.drag.ids ?? [this.drag.id];
    if (id && draggedIds.includes(id)) {
      if (this.dropTarget !== null) {
        this.dropTarget = null;
        cx.notify();
      }
      return;
    }
    let position = options.fixedPosition ?? null;
    if (!position) {
      const height = Math.max(1, event.bounds?.height ?? 28);
      const localY = Math.max(0, Math.min(height, event.local_position?.y ?? height / 2));
      const ratio = localY / height;
      if (kind === "folder") {
        if (ratio < 0.24) position = "before";
        else if (ratio > 0.78 && options.collapsed) position = "after";
        else position = "inside";
      } else {
        position = ratio < 0.5 ? "before" : "after";
      }
    }
    if (section === "other" && kind === "folder" && position === "inside") {
      const ui = preferences();
      if (draggedIds.some((dragId) => wouldIntroduceCycle(ui.spaceParents, dragId, id))) {
        if (this.dropTarget !== null) {
          this.dropTarget = null;
          cx.notify();
        }
        return;
      }
    }
    const prev = this.dropTarget;
    if (!prev || prev.section !== section || prev.kind !== kind || prev.id !== id || prev.position !== position) {
      this.dropTarget = { section, kind, id, position };
      cx.notify();
    }
  }

  finishDrag(cx) {
    if (!this.drag) return;
    const drag = this.drag;
    const target = this.dropTarget;
    this.drag = null;
    this.dropTarget = null;
    if (!drag.active) return;
    this.suppressClickUntil = Date.now() + 250;
    if (!target || target.section !== drag.section) {
      cx.notify();
      return;
    }
    const ui = preferences();
    if (drag.section === "other") {
      const allSpaces = spaces();
      const folderIds = ui.spaceFolders.map((folder) => folder.id);
      const result = applyDragDrop({
        drag,
        dragIds: drag.ids,
        target,
        visibleIds: this.visibleOtherIds,
        allItemIds: [...folderIds, ...allSpaces.map((space) => space.id)],
        spaceParents: ui.spaceParents,
        spaceOrder: ui.spaceOrder,
        pinnedSpaces: ui.pinnedSpaces,
        pinnedFolders: ui.pinnedFolders,
        folderIds,
      });
      if (result) {
        if (result.expandFolderId && this.collapsedSpaces.has(result.expandFolderId)) {
          this.collapsedSpaces.delete(result.expandFolderId);
          localStorage.setItem("feature-spaces.collapsed-spaces", JSON.stringify([...this.collapsedSpaces]));
        }
        savePreferences({
          ...ui,
          spaceParents: result.spaceParents,
          spaceOrder: result.spaceOrder,
          pinnedSpaces: result.pinnedSpaces,
          pinnedFolders: result.pinnedFolders,
        });
        if (drag.kind === "space") {
          const orderedTree = otherSpacesTree({
            spaces: allSpaces,
            folders: ui.spaceFolders,
            spaceParents: result.spaceParents,
            spaceOrder: result.spaceOrder,
            pinnedSpaces: new Set(result.pinnedSpaces),
            pinnedFolders: new Set(result.pinnedFolders),
            collapsedIds: new Set(),
          });
          const orderedSpaceIds = orderedTree.filter((node) => node.kind === "space").map((node) => node.id);
          const movedSpaceIds = (result.movedIds ?? [drag.id]).filter((id) => !folderIds.includes(id));
          for (const step of computeHerdrMovePlan(movedSpaceIds, orderedSpaceIds, allSpaces)) {
            run("space.move", step);
          }
        }
      }
    } else if (drag.section === "feature" && target.id) {
      const result = applyFeatureReorder({
        dragId: drag.id,
        targetId: target.id,
        position: target.position,
        visibleIds: this.visibleFeatureIds,
        featureOrder: ui.featureOrder,
        featureParents: ui.featureParents,
        pinnedFeatures: ui.pinnedFeatures,
      });
      if (result) {
        savePreferences({
          ...ui,
          featureParents: result.featureParents,
          featureOrder: result.featureOrder,
          pinnedFeatures: result.pinnedFeatures,
        });
      }
    }
    cx.notify();
  }

  isDropMatch(section, kind, id, position) {
    const t = this.dropTarget;
    return Boolean(this.drag?.active && t && t.section === section && t.kind === kind && t.id === id && t.position === position);
  }

  startRename(kind, id, initial, cx) {
    const value = String(initial ?? "").trim();
    if (this.renameInput) {
      try { this.renameInput.release(); } catch {}
      this.renameInput = null;
    }
    this.drag = null;
    this.dropTarget = null;
    this.renaming = { kind, id, initial: value, saving: false };
    this.renameStartedAt = Date.now();
    this.renameInput = InputState.new({ value });
    this.renameInput.on("submit", (_event, cx) => cx.spawn(async (cx) => this.commitRename(cx)));
    this.renameInput.on("blur", (_event, cx) => {
      if (Date.now() - this.renameStartedAt < 250) return;
      if (this.renaming && !this.renaming.saving) this.cancelRename(cx);
    });
    const focusAndSelect = () => {
      if (!this.renameInput) return;
      this.renameInput.focus();
      this.renameInput.set_selected_range({ start: 0, end: value.length });
    };
    focusAndSelect();
    cx.timer.after(40, focusAndSelect);
    cx.notify();
  }

  cancelRename(cx) {
    if (this.renameInput) {
      try { this.renameInput.release(); } catch {}
      this.renameInput = null;
    }
    this.renaming = null;
    cx.notify();
  }

  async commitRename(cx) {
    if (!this.renaming || this.renaming.saving || !this.renameInput) return;
    const { kind, id, initial } = this.renaming;
    const next = this.renameInput.value().trim();
    if (!next || next === initial) {
      this.cancelRename(cx);
      return;
    }
    this.renaming.saving = true;
    try {
      if (kind === "feature") {
        const saved = await renameFeature(this.statePath, id, next);
        this.features = this.features.map((feature) => feature.id === id ? { ...feature, name: saved } : feature);
        this.cancelRename(cx);
        this.loadFeatures(cx);
      } else if (kind === "folder") {
        renameSpaceFolder(id, next);
        this.cancelRename(cx);
      } else {
        run("space.rename", { id, name: next });
        this.cancelRename(cx);
      }
    } catch (error) {
      if (this.renaming) this.renaming.saving = false;
      notify({ title: "Could not rename", body: String(error?.message ?? error), level: "warning" });
      cx.notify();
    }
  }

  inlineRenameBox(t) {
    return div().flex_1().min_w(0)
      .on_mouse_down("left", stopEvent)
      .on_click(stopEvent)
      .on_key_down((event, cx) => {
        if (event.key === "escape") {
          cx.stop_propagation();
          this.cancelRename(cx);
        }
      })
      .child(
        Input.new(this.renameInput).h(22).px(5).rounded(5).border_1().border_color(t.accent)
          .bg(t.background).text_size(11.5).text_color(t.foreground),
      );
  }

  openForm(mode, extra = {}) {
    const current = focused();
    openOverlay({
      mod: "feature-spaces",
      kind: "dialog",
      width: mode === "feature" ? 620 : 560,
      height: mode === "feature" ? 740 : 710,
      props: {
        ...this.options,
        mode,
        statePath: this.statePath,
        contextPath: current?.cwd ?? null,
        ...extra,
      },
    });
  }

  openCreateFolder(extra = {}) {
    const hasSource = Boolean(extra.sourceSpace || extra.sourceSpaces?.length);
    openOverlay({
      mod: "feature-spaces",
      kind: "dialog",
      width: 420,
      height: hasSource ? 245 : 200,
      props: {
        ...this.options,
        mode: "create-folder",
        statePath: this.statePath,
        ...extra,
      },
    });
  }

  openBulkSpaceMenu(at) {
    const allSpaces = spaces();
    const allPanes = panes();
    const entries = this.selectedSpaceEntries(allSpaces, allPanes);
    if (!entries.length) return;
    const pullUrls = this.selectedPullUrls(entries, allPanes);
    const prefs = preferences();
    const anyNested = entries.some(({ space }) => Boolean(prefs.spaceParents[space.id]));
    const rows = 7 + Number(anyNested) + (pullUrls.length > 0 ? 2 : 0);
    openOverlay({
      mod: "feature-spaces",
      kind: "popup",
      at: at ?? "pointer",
      width: 245,
      height: 54 + rows * 36,
      props: {
        ...this.options,
        mode: "bulk-space-menu",
        statePath: this.statePath,
        entries,
        pullUrls,
      },
    });
  }

  openBulkColorPicker(entries, at) {
    const targetIds = entries.map((entry) => entry.space.id);
    if (!targetIds.length) return;
    openOverlay({
      mod: "feature-spaces",
      kind: "popup",
      at: at ?? "pointer",
      width: 230,
      height: 336,
      props: {
        ...this.options,
        mode: "color-picker",
        statePath: this.statePath,
        targetType: "space",
        targetId: targetIds[0],
        targetIds,
      },
    });
  }

  openBulkMovePicker(entries, at) {
    const targetSpaceIds = entries.map((entry) => entry.space.id);
    if (!targetSpaceIds.length) return;
    const allSpaces = spaces();
    const prefs = preferences();
    const parentValues = [...new Set(targetSpaceIds.map((id) => prefs.spaceParents[id] ?? null))];
    const selectedSpaceId = parentValues.length === 1 ? parentValues[0] : undefined;
    const totalCount = prefs.spaceFolders.length + allSpaces.length;
    openOverlay({
      mod: "feature-spaces",
      kind: "popup",
      at: at ?? "pointer",
      width: 340,
      height: Math.min(380, 84 + totalCount * 42),
      props: {
        ...this.options,
        mode: "space-parent-picker",
        statePath: this.statePath,
        targetSpaceId: targetSpaceIds.length === 1 ? targetSpaceIds[0] : null,
        targetSpaceIds,
        selectedSpaceId,
        folders: prefs.spaceFolders,
        spaces: allSpaces.map((item) => ({ id: item.id, name: item.name, folder: item.folder })),
      },
    });
  }

  openBulkDelete(entries) {
    if (!entries.length) return;
    openOverlay({
      mod: "feature-spaces",
      kind: "dialog",
      width: 490,
      height: 310,
      props: {
        ...this.options,
        mode: "delete-spaces",
        statePath: this.statePath,
        entries,
      },
    });
  }

  selectionBar(entries, ui, t) {
    if (!entries.length) return null;
    const ids = entries.map((entry) => entry.space.id);
    const allPinned = ids.every((id) => ui.pinnedSpaces.includes(id));
    const allNeedsInput = ids.every((id) => Boolean(ui.spaceFollowUps[id]?.needsInput));
    const iconBtn = (id, iconPath, tip, action, danger = false) =>
      h_flex().id(id).size(22).flex_none().items_center().justify_center().rounded(5).cursor_pointer()
        .text_color(danger ? t.blocked : t.muted)
        .hover((style) => style.bg(t.hover).text_color(danger ? t.blocked : t.foreground))
        .tooltip(tip)
        .on_mouse_down("left", stopEvent)
        .on_click((event, cx) => { cx.stop_propagation(); action(event, cx); })
        .child(svg(iconPath).size(12));
    return h_flex().id("bulk-selection-bar").h(30).mx(8).mb(4).px(7).gap(2).flex_none().items_center()
      .rounded(7).border_1().border_color(t.accent).bg(t.selected)
      .child(div().flex_1().min_w(0).truncate().text_size(10.5).font_medium().text_color(t.foreground)
        .child(`${entries.length} selected`))
      .child(iconBtn("bulk-bar-folder", "mods/workspace-chrome/folder-plus.svg", "New folder with selected spaces", () =>
        this.openCreateFolder({ sourceSpaces: entries.map((entry) => entry.space) }),
      ))
      .child(iconBtn("bulk-bar-move", "mods/workspace-chrome/layers.svg", "Move selected spaces to folder", () =>
        this.openBulkMovePicker(entries, "pointer"),
      ))
      .child(iconBtn("bulk-bar-color", "mods/workspace-chrome/square.svg", "Assign color to selected spaces", () =>
        this.openBulkColorPicker(entries, "pointer"),
      ))
      .child(iconBtn("bulk-bar-needs-input", "mods/feature-spaces/bell.svg", allNeedsInput ? "Clear needs input on selected" : "Mark selected as needs input", (_event, cx) => {
        setNeedsInput("space", ids, !allNeedsInput);
        cx.notify();
      }, allNeedsInput))
      .child(iconBtn("bulk-bar-pin", `mods/workspace-chrome/${allPinned ? "pin-off" : "pin"}.svg`, allPinned ? "Unpin selected spaces" : "Pin selected spaces", (_event, cx) => {
        setSpacesPinned(ids, !allPinned);
        cx.notify();
      }))
      .child(iconBtn("bulk-bar-delete", "mods/feature-spaces/trash.svg", `Delete ${entries.length} selected space${entries.length === 1 ? "" : "s"}…`, () =>
        this.openBulkDelete(entries),
      true))
      .child(iconBtn("bulk-bar-clear", "mods/workspace-chrome/x.svg", "Clear selection (Esc)", (_event, cx) =>
        this.clearSelection(cx),
      ));
  }

  copyPullUrl(url, cx) {
    if (!url) return;
    cx.write_to_clipboard(url);
    this.copiedPrUrl = url;
    this.copiedPrTimer?.cancel();
    this.copiedPrTimer = cx.timer.after(1500, (cx) => {
      if (this.copiedPrUrl !== url) return;
      this.copiedPrUrl = null;
      this.copiedPrTimer = null;
      cx.notify();
    });
    cx.notify();
    notify({ title: "Copied PR link", body: url, level: "info", timeout: 2000 });
  }

  openFeatureMenu(feature, at) {
    const pullUrls = [];
    const seen = new Set();
    for (const path of feature.worktrees ?? []) {
      const branch = this.worktreeDetails.get(pathKey(path))?.branch ?? null;
      const pr = this.pullRequestForPath(path, branch);
      if (pr?.url && !seen.has(pr.url)) {
        seen.add(pr.url);
        pullUrls.push(pr.url);
      }
    }
    const allSpaces = spaces();
    const allPanes = panes();
    const prefs = preferences();
    const childrenByParent = this.spaceChildrenByParent(
      allSpaces,
      prefs.spaceParents,
      new Set(prefs.pinnedSpaces),
      prefs.spaceOrder,
      this.features.map((item) => item.id),
    );
    const nestedSpaceIds = new Set(collectDescendantIds(feature.id, childrenByParent));
    const rootPath = normalizePath(feature.rootPath);
    const contextSpace = rootPath ? findSpace(rootPath, allSpaces, allPanes) : null;
    if (contextSpace) {
      for (const id of collectDescendantIds(contextSpace.id, childrenByParent)) nestedSpaceIds.add(id);
    }
    for (const path of feature.worktrees ?? []) {
      const memberSpace = findSpace(path, allSpaces, allPanes);
      if (memberSpace) {
        for (const id of collectDescendantIds(memberSpace.id, childrenByParent)) nestedSpaceIds.add(id);
      }
    }
    for (const space of allSpaces) {
      if (!nestedSpaceIds.has(space.id) || space.machine) continue;
      const location = place(space, allPanes) || space.folder;
      const branch = spaceBranch(space, allPanes, this.worktreeDetails);
      const pr = this.pullRequestForPath(location, branch);
      if (pr?.url && !seen.has(pr.url)) {
        seen.add(pr.url);
        pullUrls.push(pr.url);
      }
    }
    const hasIssue = Boolean(prefs.featureIssues[feature.id]);
    const rows = 10 + Number(pullUrls.length > 0) + Number(hasIssue);
    openOverlay({
      mod: "feature-spaces", kind: "popup", at: at ?? "pointer", width: 250, height: 54 + rows * 36,
      props: { ...this.options, mode: "feature-menu", statePath: this.statePath, feature, pullUrls },
    });
  }

  ownerFeatureForSpace(spaceId, allSpaces, allPanes, spaceParents) {
    const byId = new Map(allSpaces.map((item) => [item.id, item]));
    const featuresById = new Map(this.features.map((feature) => [feature.id, feature]));
    const directOwnerBySpaceId = new Map();
    for (const feature of this.features) {
      const rootPath = normalizePath(feature.rootPath);
      const contextSpace = rootPath ? findSpace(rootPath, allSpaces, allPanes) : null;
      if (contextSpace) directOwnerBySpaceId.set(contextSpace.id, feature);
      for (const path of feature.worktrees ?? []) {
        const memberSpace = findSpace(path, allSpaces, allPanes);
        if (memberSpace) directOwnerBySpaceId.set(memberSpace.id, feature);
      }
    }
    const seen = new Set();
    let cursor = spaceId;
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      if (featuresById.has(cursor)) return featuresById.get(cursor);
      if (directOwnerBySpaceId.has(cursor)) return directOwnerBySpaceId.get(cursor);
      const parentId = spaceParents[cursor];
      if (!parentId || (!byId.has(parentId) && !featuresById.has(parentId))) break;
      cursor = parentId;
    }
    return null;
  }

  openSpaceMenu(space, worktreePath, at) {
    const allSpaces = spaces();
    const allPanes = panes();
    const branch = space.machine ? null : spaceBranch(space, allPanes, this.worktreeDetails);
    const pr = space.machine ? null : this.pullRequestForPath(worktreePath || space.folder, branch);
    const ownerFeature = this.ownerFeatureForSpace(space.id, allSpaces, allPanes, preferences().spaceParents);
    const rows = 10 + Number(Boolean(ownerFeature)) + Number(Boolean(pr?.url));
    openOverlay({
      mod: "feature-spaces", kind: "popup", at: at ?? "pointer", width: 245, height: 54 + rows * 36,
      props: {
        ...this.options,
        mode: "space-menu",
        statePath: this.statePath,
        space,
        worktreePath,
        ownerFeature,
        features: this.features.map((feature) => ({ id: feature.id, name: feature.name })),
        pullUrl: pr?.url ?? null,
        pullNumber: pr?.number ?? null,
      },
    });
  }

  openFolderMenu(folder, at) {
    const current = focused();
    openOverlay({
      mod: "feature-spaces", kind: "popup", at: at ?? "pointer", width: 235, height: 245,
      props: { ...this.options, mode: "folder-menu", statePath: this.statePath, contextPath: current?.cwd ?? null, folder },
    });
  }

  attentionBell(id, attention, t) {
    if (!attention?.status) return null;
    const blocked = attention.status === "blocked";
    const color = blocked ? t.blocked : (t.done ?? t.ansi3);
    const tip = blocked
      ? (attention.count > 1 ? `${attention.count} agents need your input` : "Agent needs your input")
      : (attention.count > 1 ? `${attention.count} agents finished and ready for input` : "Agent finished · ready for your input");
    return h_flex().id(id).size(20).flex_none().items_center().justify_center().rounded(5).cursor_pointer()
      .text_color(color).hover((style) => style.bg(t.hover)).tooltip(tip)
      .on_mouse_down("left", stopEvent)
      .on_click((_event, cx) => {
        cx.stop_propagation();
        if (attention.agent?.pane) run("pane.focus", { pane: attention.agent.pane });
      })
      .child(svg("mods/feature-spaces/bell.svg").size(12));
  }

  workingSpinner(id, attention, t) {
    if (!attention?.working) return null;
    const tip = attention.workingCount > 1 ? `${attention.workingCount} agents working` : "Agent working";
    return h_flex().id(id).size(20).flex_none().items_center().justify_center().rounded(5).cursor_pointer()
      .hover((style) => style.bg(t.hover)).tooltip(tip)
      .on_mouse_down("left", stopEvent)
      .on_click((_event, cx) => {
        cx.stop_propagation();
        if (attention.workingAgent?.pane) run("pane.focus", { pane: attention.workingAgent.pane });
      })
      .child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900));
  }

  prBadge(id, title, subtitle, prs, refreshTargets, t) {
    const summary = aggregatePullRequestStatus(prs);
    if (!summary) return null;
    const prStyle = PR_STYLE[summary.statusKind] ?? PR_STYLE.open;
    const checkStyle = CHECK_STYLE[summary.checksState] ?? null;
    const primaryUrl = prs[0]?.url ?? null;

    const trigger = h_flex().id(`${id}-trigger`).h(20).px(4).gap(3).flex_none().items_center().justify_center()
      .rounded(5).cursor_pointer().hover((style) => style.bg(t.hover))
      .on_hover((over, cx) => {
        if (over && this.activePrCardId !== id) {
          this.activePrCardId = id;
          cx.notify();
        }
      })
      .on_mouse_down("left", stopEvent)
      .on_click((_event, cx) => {
        cx.stop_propagation();
        if (prs.length === 1 && primaryUrl) cx.open_url(primaryUrl);
      })
      .child(svg(prStyle.icon).size(12).flex_none().text_color(prStyle.color))
      .when(Boolean(checkStyle), (el) => el.child(svg(checkStyle.icon).size(10).flex_none().text_color(checkStyle.color)))
      .when(prs.length > 1, (el) => el.child(div().text_size(9.5).text_color(t.dim).child(String(prs.length))));

    const buildCard = () => {
      const prRows = prs.map((pr, index) => {
        const style = PR_STYLE[pr.statusKind] ?? PR_STYLE.open;
        const check = CHECK_STYLE[pr.checksState] ?? null;
        const reviewText = REVIEW_LABELS[pr.reviewDecision] ?? "";
        const stateTag = pr.statusKind !== "open" ? style.label : reviewText;
        const copied = this.copiedPrUrl === pr.url;
        return v_flex().id(`${id}-item-${index}`).w_full().min_w(0).gap(3).py(4)
          .child(h_flex().w_full().min_w(0).gap(6).items_center()
            .child(svg(style.icon).size(13).flex_none().text_color(style.color))
            .child(h_flex().id(`${id}-link-${index}`).flex_1().min_w(0).overflow_hidden().items_center()
              .cursor_pointer().text_color(t.foreground).hover((s) => s.text_color(t.accent))
              .on_mouse_down("left", stopEvent)
              .on_click((_event, cx) => {
                cx.stop_propagation();
                cx.open_url(pr.url);
              })
              .child(div().w_full().min_w(0).truncate().text_size(12).font_medium().underline().child(pr.title)))
            .child(h_flex().id(`${id}-copy-${index}`).w(22).h(22).flex_none().items_center().justify_center()
              .rounded(5).cursor_pointer()
              .text_color(copied ? "#3fb950" : t.dim)
              .hover((s) => s.bg(t.hover).text_color(copied ? "#3fb950" : t.foreground))
              .tooltip(copied ? "Copied PR link" : "Copy PR link")
              .on_mouse_down("left", stopEvent)
              .on_click((_event, cx) => {
                cx.stop_propagation();
                this.copyPullUrl(pr.url, cx);
              })
              .child(svg(copied ? "mods/workspace-chrome/check.svg" : "mods/feature-spaces/copy.svg").size(12))))
          .child(h_flex().w_full().min_w(0).pl(20).gap(6).items_center().text_size(11).text_color(t.dim)
            .child(`PR #${pr.number}`)
            .when(Boolean(check), (el) => el.child(
              div().tooltip(checkSummary(pr)).child(svg(check.icon).size(12).flex_none().text_color(check.color)),
            ))
            .when(Boolean(pr.repo), (el) => el.child(div().flex_1().min_w(0).truncate().child(`· ${pr.repo}`)))
            .when(Boolean(stateTag), (el) => el.child(div().flex_none().px(5).py(1).rounded(4).bg(t.raised)
              .text_size(9.5).text_color(pr.reviewDecision === "CHANGES_REQUESTED" ? "#f85149" : pr.reviewDecision === "APPROVED" ? "#3fb950" : t.muted)
              .child(stateTag))))
          .when(pr.checksState === "failing", (el) => el.child(
            div().pl(20).truncate().text_size(10).text_color("#f85149")
              .child(pr.failingChecks.length ? `Actions failing: ${pr.failingChecks.join(", ")}` : `Actions failing (${pr.failedCount})`),
          ))
          .when(pr.checksState === "pending", (el) => el.child(
            div().pl(20).truncate().text_size(10).text_color("#d29922")
              .child(`Actions running (${pr.pendingCount} pending)`),
          ));
      });

      return v_flex().id(`${id}-card`).w(340).p(12).gap(6).rounded(10)
        .border_1().border_color(t.border).bg(t.popover).shadow_lg().text_color(t.foreground)
        .on_mouse_down("left", stopEvent)
        .on_click(stopEvent)
        .child(div().truncate().text_size(12.5).font_semibold().child(title))
        .when(Boolean(subtitle), (el) => el.child(div().truncate().text_size(11).text_color(t.dim).child(subtitle)))
        .child(h_flex().pt(4).pb(2).gap(6).items_center().text_size(10).font_semibold().text_color(t.dim)
          .child(svg("mods/feature-spaces/pr-open.svg").size(11).text_color(t.dim))
          .child(div().flex_1().child(`REVIEWS · ${prs.length}`))
          .child(h_flex().id(`${id}-refresh`).size(20).items_center().justify_center().rounded(5).cursor_pointer()
            .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)).tooltip("Refresh PR status")
            .on_mouse_down("left", stopEvent)
            .on_click((_event, cx) => {
              cx.stop_propagation();
              this.refreshPullRequests(cx, true, refreshTargets);
            })
            .child(svg("mods/feature-spaces/refresh-cw.svg").size(11))))
        .children(prRows);
    };

    return HoverCard.new(id).anchor("left_center").open_delay(180).close_delay(280)
      .trigger(trigger).content(this.activePrCardId === id ? buildCard() : div());
  }

  // renders manual "needs input" and reminder pills for a space, feature, or collapsed rollup
  followUpBadges(id, { targetType = null, target = null, own = null, rollup = null, showScheduledRollup = false, now = Date.now() }, t) {
    const badges = [];
    if (own?.needsInput && targetType && target) {
      const tip = `Marked as needs input${own.note ? ` — ${own.note}` : ""} · click to clear`;
      badges.push(
        h_flex().id(`${id}-needs-input`).h(18).px(5).gap(3).flex_none().items_center().justify_center()
          .rounded(5).bg(`${t.blocked}26`).text_color(t.blocked).text_size(9.5).font_semibold()
          .cursor_pointer().hover((style) => style.bg(`${t.blocked}3d`)).tooltip(tip)
          .on_mouse_down("left", stopEvent)
          .on_click((_event, cx) => {
            cx.stop_propagation();
            setNeedsInput(targetType, target.id, false);
            cx.notify();
          })
          .child(svg("mods/feature-spaces/bell.svg").size(10).flex_none())
          .child("Input"),
      );
    } else if (rollup?.needsInput) {
      const count = rollup.needsInputCount;
      const tip = count === 1 ? "1 item inside marked as needs input" : `${count} items inside marked as needs input`;
      badges.push(
        h_flex().id(`${id}-needs-input-rollup`).h(18).px(5).gap(3).flex_none().items_center().justify_center()
          .rounded(5).bg(`${t.blocked}1c`).text_color(t.blocked).text_size(9.5).font_semibold()
          .tooltip(tip)
          .child(svg("mods/feature-spaces/bell.svg").size(10).flex_none())
          .child(count > 1 ? String(count) : "Input"),
      );
    }

    if (own?.remindAt && targetType && target) {
      const due = own.remindAt <= now;
      const label = formatReminderBadge(own.remindAt, now);
      const detail = formatReminderDetail(own.remindAt, now);
      const tip = `${detail}${own.note ? ` — ${own.note}` : ""} · click to edit or clear`;
      badges.push(
        h_flex().id(`${id}-reminder`).h(18).px(5).gap(3).flex_none().items_center().justify_center()
          .rounded(5).cursor_pointer().text_size(9.5).font_medium()
          .bg(due ? `${t.blocked}26` : t.raised)
          .text_color(due ? t.blocked : t.accent)
          .hover((style) => style.bg(due ? `${t.blocked}3d` : t.hover))
          .tooltip(tip)
          .on_mouse_down("left", stopEvent)
          .on_click((_event, cx) => {
            cx.stop_propagation();
            this.openReminderDialog(targetType, target);
          })
          .child(svg("mods/workspace-chrome/clock.svg").size(10).flex_none())
          .child(label),
      );
    } else if (rollup?.due) {
      const count = rollup.dueCount;
      const tip = count === 1 ? "1 reminder due inside" : `${count} reminders due inside`;
      badges.push(
        h_flex().id(`${id}-reminder-due-rollup`).h(18).px(5).gap(3).flex_none().items_center().justify_center()
          .rounded(5).bg(`${t.blocked}26`).text_color(t.blocked).text_size(9.5).font_semibold()
          .tooltip(tip)
          .child(svg("mods/workspace-chrome/clock.svg").size(10).flex_none())
          .child(count > 1 ? `Due · ${count}` : "Due"),
      );
    } else if (showScheduledRollup && rollup?.nextRemindAt) {
      const label = formatReminderBadge(rollup.nextRemindAt, now);
      const detail = formatReminderDetail(rollup.nextRemindAt, now);
      badges.push(
        h_flex().id(`${id}-reminder-sched-rollup`).h(18).px(5).gap(3).flex_none().items_center().justify_center()
          .rounded(5).bg(t.raised).text_color(t.dim).text_size(9.5)
          .tooltip(`Next reminder inside: ${detail}`)
          .child(svg("mods/workspace-chrome/clock.svg").size(10).flex_none())
          .child(label),
      );
    }
    return badges;
  }

  activityAge(at, now, t) {
    if (!at) return null;
    const label = formatActivityAge(now - at);
    if (!label) return null;
    return div().flex_none().text_size(11).text_color(t.dim).child(label);
  }

  // compact status marker on spaces that have an agent running (including idle agents)
  agentIndicator(id, agentSummary, t) {
    if (!agentSummary) return null;
    const status = agentSummary.status;
    const programLabel = agentSummary.program?.name || agentSummary.primary?.app || "Agent";
    const extra = agentSummary.extraCount > 0 ? ` (+${agentSummary.extraCount} more)` : "";
    const tip = `${programLabel} · ${status}${agentSummary.text ? ` — ${agentSummary.text}` : ""}${extra} · click to focus`;
    let glyph;
    if (status === "working") {
      glyph = svg("mods/workspace-chrome/spinner.svg").size(11).text_color(t.working).spin(900);
    } else if (status === "blocked") {
      glyph = div().size(7).rounded_full().bg(t.blocked);
    } else if (status === "done") {
      glyph = div().size(7).rounded_full().bg(t.done ?? t.ansi2);
    } else {
      glyph = div().size(7).rounded_full().border(1.5).border_color(t.idle ?? t.dim);
    }
    return h_flex().id(id).size(16).flex_none().items_center().justify_center().rounded(4).cursor_pointer()
      .hover((style) => style.bg(t.hover)).tooltip(tip)
      .on_mouse_down("left", stopEvent)
      .on_click((_event, cx) => {
        cx.stop_propagation();
        if (agentSummary.pane) run("pane.focus", { pane: agentSummary.pane });
      })
      .child(glyph);
  }

  // one-line subtext beneath a space row summarizing its highest-priority agent
  agentSummaryRow(id, agentSummary, leftPadPx, t) {
    if (!agentSummary) return null;
    const status = agentSummary.status;
    const icon = appIcon(agentSummary.program, 11, t);
    const fullTitle = agentSummary.primary?.title || agentSummary.text;
    const extra = agentSummary.extraCount > 0 ? ` · ${agentSummary.count} agents` : "";
    const tip = `${fullTitle}${extra} · click to focus agent`;
    let marker;
    if (status === "working") {
      marker = svg("mods/workspace-chrome/spinner.svg").size(10).flex_none().text_color(t.working).spin(900);
    } else if (status === "blocked") {
      marker = div().size(6).flex_none().rounded_full().bg(t.blocked);
    } else if (status === "done") {
      marker = div().size(6).flex_none().rounded_full().bg(t.done ?? t.ansi2);
    } else {
      marker = div().size(6).flex_none().rounded_full().border(1.25).border_color(t.idle ?? t.dim);
    }
    const textColor = status === "blocked" ? t.blocked : status === "working" ? t.muted : t.dim;
    return h_flex().id(id).h(17).pl(leftPadPx).pr(2).gap(5).items_center().min_w(0).rounded(4)
      .cursor_pointer().hover((style) => style.text_color(t.foreground)).tooltip(tip)
      .on_mouse_down("left", stopEvent)
      .on_click((_event, cx) => {
        cx.stop_propagation();
        if (agentSummary.pane) run("pane.focus", { pane: agentSummary.pane });
      })
      .child(marker)
      .when(Boolean(icon), (el) => el.child(icon))
      .child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(textColor).child(agentSummary.text))
      .when(agentSummary.extraCount > 0, (el) => el.child(
        div().flex_none().px(4).rounded(4).bg(t.raised).text_size(9.5).text_color(t.dim).child(`+${agentSummary.extraCount}`),
      ));
  }

  groupHeader(feature, count, t, depth, lines, color, pinned, issue, attention, prs, prTargets, activityAt, now, followUp = {}) {
    const collapsed = this.collapsed.has(feature.id);
    const editing = this.renaming?.kind === "feature" && this.renaming.id === feature.id;
    const isDragged = this.drag?.active && this.drag.section === "feature" && this.drag.id === feature.id;
    const dropBefore = this.isDropMatch("feature", "feature", feature.id, "before");
    const dropAfter = this.isDropMatch("feature", "feature", feature.id, "after");
    const bell = this.attentionBell(`feature-bell-${feature.id}`, attention, t);
    const spinner = this.workingSpinner(`feature-spin-${feature.id}`, attention, t);
    const age = this.activityAge(activityAt, now, t);
    const followBadges = this.followUpBadges(`feature-fu-${feature.id}`, {
      targetType: "feature",
      target: feature,
      own: followUp.own ?? null,
      rollup: followUp.rollup ?? null,
      showScheduledRollup: collapsed,
      now,
    }, t);
    const pr = this.prBadge(
      `feature-pr-${feature.id}`,
      feature.name,
      `${count} worktree${count === 1 ? "" : "s"}`,
      prs,
      prTargets,
      t,
    );
    return h_flex().relative().id(`feature-group-${feature.id}`).h(28).flex_none()
      .pl(6).pr(6).gap(6).items_center()
      .rounded(7).cursor_pointer().text_size(depth === 0 ? 12 : 11.5).text_color(t.foreground).hover((style) => style.bg(t.hover))
      .when(isDragged, (el) => el.opacity(0.45))
      .on_mouse_down("left", (event) => this.beginDrag("feature", "feature", feature.id, event))
      .on_mouse_move((event, cx) => this.hoverDrop("feature", "feature", feature.id, event, cx))
      .on_click((event, cx) => {
        if (editing || Date.now() < this.suppressClickUntil) return;
        if (event.click_count >= 2) {
          if (this.lastToggleClick?.key === `feature:${feature.id}` && Date.now() - this.lastToggleClick.at < 600) {
            if (this.lastToggleClick.prevCollapsed) this.collapsed.add(feature.id);
            else this.collapsed.delete(feature.id);
            localStorage.setItem("feature-spaces.collapsed", JSON.stringify([...this.collapsed]));
          }
          this.startRename("feature", feature.id, feature.name, cx);
          return;
        }
        this.lastToggleClick = { key: `feature:${feature.id}`, prevCollapsed: this.collapsed.has(feature.id), at: Date.now() };
        this.toggle(feature.id, cx);
      })
      .on_mouse_down("right", (event, cx) => { cx.stop_propagation(); this.openFeatureMenu(feature, event?.position); })
      .child(svg(`mods/workspace-chrome/chevron-${collapsed ? "right" : "down"}.svg`).size(11).flex_none().text_color(t.dim))
      .child(div().size(8).flex_none().rounded(3).bg(color ?? t.dim))
      .child(editing
        ? this.inlineRenameBox(t)
        : h_flex().flex_1().min_w(0).gap(5).items_center()
          .child(div().min_w(0).truncate().when(depth === 0, (el) => el.font_semibold()).when(depth > 0, (el) => el.font_medium()).child(feature.name))
          .child(div().flex_none().text_color(t.dim).text_size(10.5).child(String(count))))
      .when(Boolean(issue), (el) => el.child(div().flex_none().text_color(t.accent).text_size(9.5).child(`#${issue.number}`)))
      .when(Boolean(pr), (el) => el.child(pr))
      .children(followBadges)
      .when(pinned, (el) => el.child(svg("mods/workspace-chrome/pin.svg").size(10).text_color(t.dim)))
      .when(Boolean(age), (el) => el.child(age))
      .when(Boolean(bell), (el) => el.child(bell))
      .when(Boolean(spinner), (el) => el.child(spinner))
      .when(dropBefore, (el) => el.child(dropLine("before", t)))
      .when(dropAfter, (el) => el.child(dropLine("after", t)));
  }

  featureRow(feature, label, path, space, t, action, options = {}) {
    const {
      icon = "branch", depth = 0, hasChildren = false, collapsed = false,
      attention = null, pullRequest = null, extraPrs = [], extraPrTargets = [], branch = null, activityAt = null, now = Date.now(),
      followUp = null, agentSummary = null, flags = featureSpaceLayoutFlags(),
    } = options;
    const ui = preferences();
    const pinned = space && ui.pinnedSpaces.includes(space.id);
    const color = space && ui.spaceColors[space.id];
    const multiSelected = Boolean(space) && this.selectedSpaceIds.has(space.id);
    if (space) {
      this.visibleSpaceIds.push(space.id);
      this.spacePathById.set(space.id, path || space.folder);
    }
    const displayLabel = space?.named ? space.name : label;
    const editing = Boolean(space) && this.renaming?.kind === "space" && this.renaming.id === space.id;
    const bell = this.attentionBell(`member-bell-${feature.id}-${space?.id ?? encodeURIComponent(label)}`, attention, t);
    const spinner = this.workingSpinner(`member-spin-${feature.id}-${space?.id ?? encodeURIComponent(label)}`, attention, t);
    const agentDot = flags.showAgentIndicator && agentSummary && !bell && !spinner
      ? this.agentIndicator(`member-agent-${feature.id}-${space?.id ?? encodeURIComponent(label)}`, agentSummary, t)
      : null;
    const showSummary = flags.showAgentSummary && Boolean(agentSummary);
    const summaryLine = showSummary
      ? this.agentSummaryRow(`member-summary-${feature.id}-${space?.id ?? encodeURIComponent(label)}`, agentSummary, (hasChildren && space ? 20 : 0) + 18, t)
      : null;
    const age = space ? this.activityAge(activityAt, now, t) : null;
    const followBadges = space ? this.followUpBadges(`member-fu-${space.id}`, {
      targetType: "space",
      target: space,
      own: ui.spaceFollowUps[space.id] ?? null,
      rollup: followUp?.rollup ?? null,
      showScheduledRollup: collapsed,
      now,
    }, t) : [];
    const memberPrs = [];
    const seenMemberPrUrls = new Set();
    if (pullRequest) {
      memberPrs.push(pullRequest);
      seenMemberPrUrls.add(pullRequest.url);
    }
    for (const item of extraPrs) {
      if (item && !seenMemberPrUrls.has(item.url)) {
        seenMemberPrUrls.add(item.url);
        memberPrs.push(item);
      }
    }
    const memberPrTargets = [
      ...(branch ? [{ key: pathKey(path), path: normalizePath(path), branch }] : []),
      ...extraPrTargets,
    ];
    const pr = memberPrs.length ? this.prBadge(
      `member-pr-${feature.id}-${encodeURIComponent(pathKey(path) || label)}`,
      displayLabel,
      branch || memberPrs[0]?.headRefName || "",
      memberPrs,
      memberPrTargets,
      t,
    ) : null;
    const topLine = h_flex().h(showSummary ? 22 : 25).gap(6).items_center().min_w(0)
      .when(hasChildren && Boolean(space), (el) => el.child(
        h_flex().id(`member-toggle-${space.id}`).size(14).flex_none().items_center().justify_center().rounded(4)
          .hover((style) => style.bg(t.hover))
          .on_mouse_down("left", stopEvent)
          .on_click((_event, cx) => { cx.stop_propagation(); this.toggleSpace(space.id, cx); })
          .child(svg(`mods/workspace-chrome/chevron-${collapsed ? "right" : "down"}.svg`).size(10).text_color(t.dim)),
      ))
      .child(svg(`mods/workspace-chrome/${icon}.svg`).size(12).flex_none().text_color(multiSelected ? t.accent : (color ?? t.dim)))
      .child(editing ? this.inlineRenameBox(t) : div().flex_1().min_w(0).truncate().child(displayLabel))
      .when(Boolean(pr), (el) => el.child(pr))
      .children(followBadges)
      .when(pinned, (el) => el.child(svg("mods/workspace-chrome/pin.svg").size(10).text_color(t.dim)))
      .when(Boolean(age), (el) => el.child(age))
      .when(Boolean(bell), (el) => el.child(bell))
      .when(Boolean(spinner), (el) => el.child(spinner))
      .when(Boolean(agentDot), (el) => el.child(agentDot))
      .when(space?.active && !bell && !spinner && !agentDot, (el) => el.child(div().flex_none().text_color(t.ansi2).child("●")))
      .when(!space, (el) => el.child(div().flex_none().text_color(t.dim).text_size(10).child(path ? "not open" : "set up")));

    // nested sub-features already live inside an indented card + left rail, so rows only need local padding
    const rowLeftPad = depth > 0
      ? (hasChildren ? 2 : 6)
      : (hasChildren ? 10 : 20);
    return v_flex().id(`feature-member-${feature.id}-${encodeURIComponent(label)}`).flex_none()
      .py(showSummary ? 3 : 1)
      .pl(rowLeftPad).pr(6).rounded(7)
      .border_1().border_color(multiSelected ? t.accent : `${t.chrome}00`)
      .cursor_pointer().text_size(11.5)
      .text_color(space ? t.foreground : t.dim)
      .when(space?.active || multiSelected, (el) => el.bg(t.selected))
      .when(!space?.active && !multiSelected, (el) => el.hover((style) => style.bg(t.hover)))
      .when(Boolean(path), (el) => el.tooltip(space ? path : `${label} · not open`))
      .on_click((event, cx) => {
        if (editing) return;
        if (space && this.handleSpaceClick(space, event, cx)) return;
        if (space && event.click_count >= 2) {
          cx.stop_propagation();
          this.startRename("space", space.id, displayLabel, cx);
          return;
        }
        action(event, cx);
      })
      .on_mouse_down("right", (event, cx) => { if (space) this.handleSpaceContextMenu(space, path, event, cx); })
      .child(topLine)
      .when(Boolean(summaryLine), (el) => el.child(summaryLine));
  }

  featureRepositoryCount(feature) {
    return new Set((feature.worktrees ?? []).map((path) => this.worktreeDetails.get(pathKey(path))?.repository)
      .filter(Boolean).map(pathKey)).size;
  }

  async openContext(feature, cx) {
    if (this.featureRepositoryCount(feature) < 2) {
      this.error = "shared context is only available for features with multiple repositories";
      cx.notify();
      return;
    }
    if (this.creatingContext.has(feature.id)) return;
    this.creatingContext.add(feature.id);
    cx.notify();
    try {
      const rootPath = await ensureFeatureContext(feature, {
        statePath: this.statePath,
        featuresDirectory: this.options.featuresDirectory,
      });
      const existing = findSpace(rootPath, spaces(), panes());
      if (existing) run("space.select", { id: existing.id });
      else run("space.new", { name: "shared context", folder: rootPath, focus: true, ...newSpaceAgentArgs(layoutOptions()) });
      this.loadFeatures(cx);
    } catch (error) {
      this.error = String(error?.message ?? error);
    }
    this.creatingContext.delete(feature.id);
    cx.notify();
  }

  spaceChildrenByParent(allSpaces, spaceParents, pinnedSpaces, spaceOrder, extraParentIds = []) {
    const validParents = new Set([...allSpaces.map((space) => space.id), ...extraParentIds]);
    const natural = new Map(allSpaces.map((space, index) => [space.id, index]));
    const explicit = new Map((spaceOrder ?? []).map((id, index) => [id, index]));
    const rank = (space) => explicit.has(space.id) ? [0, explicit.get(space.id)] : [1, natural.get(space.id)];
    const children = new Map();
    for (const space of allSpaces) {
      const parentId = spaceParents[space.id];
      if (!parentId || parentId === space.id || !validParents.has(parentId)) continue;
      const list = children.get(parentId) ?? [];
      list.push(space);
      children.set(parentId, list);
    }
    for (const list of children.values()) {
      list.sort((a, b) => {
        const pinDiff = Number(pinnedSpaces.has(b.id)) - Number(pinnedSpaces.has(a.id));
        if (pinDiff) return pinDiff;
        const [aTier, aIdx] = rank(a);
        const [bTier, bIdx] = rank(b);
        return (aTier - bTier) || (aIdx - bIdx);
      });
    }
    return children;
  }

  renderNestedSpaceChildren(parentId, baseDepth, leadLines, childrenByParent, idx, activityBySpace, now, t, ui, visited, flags, leftPadPx = null) {
    const rows = [];
    const children = childrenByParent.get(parentId) ?? [];
    children.forEach((child, index) => {
      if (visited.has(child.id)) return;
      visited.add(child.id);
      const isLast = index === children.length - 1;
      const grandChildren = (childrenByParent.get(child.id) ?? []).filter((item) => !visited.has(item.id));
      const hasChildren = grandChildren.length > 0;
      const collapsed = this.collapsedSpaces.has(child.id);
      const nestedIds = collapsed ? collectDescendantIds(child.id, childrenByParent) : [];
      const attention = idx.attentionFor([child.id, ...nestedIds]);
      const activityAt = latestActivityForSpaces([child.id, ...nestedIds], activityBySpace);
      const rollup = nestedIds.length ? summarizeFollowUps(nestedIds.map((id) => ui.spaceFollowUps[id]), now) : null;
      const nestedPrs = nestedIds.length ? this.collectPullRequestsForSpaces(nestedIds, idx) : { prs: [], prTargets: [] };
      const lines = [...leadLines, isLast ? "└" : "├"];
      rows.push(this.spaceRow(child, idx, t, ui, {
        depth: baseDepth,
        lines,
        hasChildren,
        collapsed,
        attention,
        activityAt,
        now,
        extraIndentPx: 6,
        leftPadPx,
        draggable: false,
        followUp: { rollup },
        extraPrs: nestedPrs.prs,
        extraPrTargets: nestedPrs.prTargets,
        flags,
      }));
      if (!collapsed && hasChildren) {
        rows.push(...this.renderNestedSpaceChildren(
          child.id, baseDepth + 1, [...leadLines, isLast ? "" : "│"], childrenByParent, idx, activityBySpace, now, t, ui, visited, flags, leftPadPx,
        ));
      }
    });
    return rows;
  }

  folderRow(folder, options, t, ui) {
    const { depth = 0, lines = [], childSpaces = [], collapsed = false, attention = null, prs = [], prTargets = [], activityAt = null, now = Date.now(), followUp = null } = options;
    const color = ui.folderColors[folder.id] ?? null;
    const pinned = ui.pinnedFolders.includes(folder.id);
    const editing = this.renaming?.kind === "folder" && this.renaming.id === folder.id;
    const isDragged = this.drag?.active && this.drag.section === "other" && this.drag.id === folder.id;
    const dropBefore = this.isDropMatch("other", "folder", folder.id, "before");
    const dropInside = this.isDropMatch("other", "folder", folder.id, "inside");
    const dropAfter = this.isDropMatch("other", "folder", folder.id, "after");
    const bell = this.attentionBell(`folder-bell-${folder.id}`, attention, t);
    const spinner = this.workingSpinner(`folder-spin-${folder.id}`, attention, t);
    const age = this.activityAge(activityAt, now, t);
    const followBadges = this.followUpBadges(`folder-fu-${folder.id}`, {
      rollup: followUp?.rollup ?? null,
      showScheduledRollup: collapsed,
      now,
    }, t);
    const pr = this.prBadge(
      `folder-pr-${folder.id}`,
      folder.name,
      `${childSpaces.length} space${childSpaces.length === 1 ? "" : "s"}`,
      prs,
      prTargets,
      t,
    );
    return h_flex().relative().id(`space-folder-${folder.id}`).h(28).flex_none()
      .pl(depth > 0 ? 28 : 8).pr(8).gap(6).items_center()
      .rounded(7).border_1().border_color(dropInside ? t.accent : `${t.chrome}00`)
      .cursor_pointer().text_size(12).text_color(t.foreground)
      .when(dropInside, (el) => el.bg(t.selected))
      .when(!dropInside, (el) => el.hover((style) => style.bg(t.hover)))
      .when(isDragged, (el) => el.opacity(0.45))
      .on_mouse_down("left", (event) => this.beginDrag("other", "folder", folder.id, event))
      .on_mouse_move((event, cx) => this.hoverDrop("other", "folder", folder.id, event, cx, { collapsed }))
      .on_click((event, cx) => {
        if (editing || Date.now() < this.suppressClickUntil) return;
        if (event.click_count >= 2) {
          if (this.lastToggleClick?.key === `folder:${folder.id}` && Date.now() - this.lastToggleClick.at < 600) {
            if (this.lastToggleClick.prevCollapsed) this.collapsedSpaces.add(folder.id);
            else this.collapsedSpaces.delete(folder.id);
            localStorage.setItem("feature-spaces.collapsed-spaces", JSON.stringify([...this.collapsedSpaces]));
          }
          this.startRename("folder", folder.id, folder.name, cx);
          return;
        }
        this.lastToggleClick = { key: `folder:${folder.id}`, prevCollapsed: this.collapsedSpaces.has(folder.id), at: Date.now() };
        this.toggleSpace(folder.id, cx);
      })
      .on_mouse_down("right", (event, cx) => { cx.stop_propagation(); this.openFolderMenu(folder, event?.position); })
      .children(treeGuides(lines, t))
      .child(svg(`mods/workspace-chrome/chevron-${collapsed ? "right" : "down"}.svg`).size(11).flex_none().text_color(t.dim))
      .child(svg("mods/workspace-chrome/folder.svg").size(14).flex_none().text_color(color ?? t.muted))
      .child(editing
        ? this.inlineRenameBox(t)
        : h_flex().flex_1().min_w(0).gap(5).items_center()
          .child(div().min_w(0).truncate().font_medium().child(folder.name))
          .child(div().flex_none().text_color(t.dim).text_size(10.5).child(String(childSpaces.length))))
      .when(Boolean(pr), (el) => el.child(pr))
      .children(followBadges)
      .when(pinned, (el) => el.child(svg("mods/workspace-chrome/pin.svg").size(10).text_color(t.dim)))
      .when(Boolean(age), (el) => el.child(age))
      .when(Boolean(bell), (el) => el.child(bell))
      .when(Boolean(spinner), (el) => el.child(spinner))
      .when(dropBefore, (el) => el.child(dropLine("before", t)))
      .when(dropAfter, (el) => el.child(dropLine("after", t)));
  }

  emptyFolderRow(folder, depth, t) {
    const dropInside = this.isDropMatch("other", "folder", folder.id, "inside");
    return h_flex().id(`space-folder-empty-${folder.id}`).h(25).flex_none()
      .pl(28 + depth * 24).pr(8).gap(6).items_center().rounded(6)
      .border_1().border_color(dropInside ? t.accent : `${t.chrome}00`)
      .text_size(10.5).text_color(dropInside ? t.accent : t.dim)
      .when(dropInside, (el) => el.bg(t.selected))
      .on_mouse_move((event, cx) => this.hoverDrop("other", "folder", folder.id, event, cx, { fixedPosition: "inside" }))
      .children(treeGuides(["└"], t))
      .child(div().truncate().child(dropInside ? "Drop space into folder" : "Drag spaces here"));
  }

  render() {
    if (this.mode === "worktree-picker" || this.mode === "parent-picker" || this.mode === "space-parent-picker") {
      return renderPicker(this);
    }
    if (this.mode === "feature" || this.mode === "space") return renderForm(this);
    if (this.mode !== "sidebar") return renderMenu(this);
    const t = theme();
    const allSpaces = spaces();
    const allPanes = panes();
    const allAgents = agents();
    const now = Date.now();
    const idx = buildRenderIndex(allSpaces, allPanes, allAgents, this.worktreeDetails);
    const activityBySpace = this.activityBySpace;
    const ui = preferences();
    // sync selection cleanup if an overlay cleared it or a space closed
    const clearSeq = Number(shared(CLEAR_SELECTION_KEY) ?? 0);
    if (clearSeq !== this.lastClearSelectionSeq) {
      this.lastClearSelectionSeq = clearSeq;
      this.selectedSpaceIds.clear();
    }
    if (this.selectedSpaceIds.size) {
      const liveSpaceIds = new Set(allSpaces.map((space) => space.id));
      for (const id of [...this.selectedSpaceIds]) {
        if (!liveSpaceIds.has(id)) this.selectedSpaceIds.delete(id);
      }
    }
    this.visibleSpaceIds = [];
    this.spacePathById = new Map();
    const pinnedFeatures = new Set(ui.pinnedFeatures);
    const pinnedSpaces = new Set(ui.pinnedSpaces);
    const pinnedFolders = new Set(ui.pinnedFolders);
    const childrenByParent = this.spaceChildrenByParent(
      allSpaces,
      ui.spaceParents,
      pinnedSpaces,
      ui.spaceOrder,
      this.features.map((feature) => feature.id),
    );
    const featureChildrenMap = new Map();
    const featuresById = new Map(this.features.map((feature) => [feature.id, feature]));
    for (const feature of this.features) {
      const parentId = ui.featureParents[feature.id] ?? feature.parentId;
      if (parentId && parentId !== feature.id && featuresById.has(parentId)) {
        const list = featureChildrenMap.get(parentId) ?? [];
        list.push(feature.id);
        featureChildrenMap.set(parentId, list);
      }
    }
    if (this.spacesAutoShrunk && !checking() && Date.now() > this.ignoreSpacesExpandUntil) {
      const spacesNode = findLayoutNode(layout(), "spaces");
      if (spacesNode?.size && (spacesNode.size.weight !== undefined || (typeof spacesNode.size.px === "number" && spacesNode.size.px > COLLAPSED_SPACES_PX + 24))) {
        this.spacesAutoShrunk = false;
        try { localStorage.setItem(SPACES_AUTO_SHRUNK_KEY, "false"); } catch {}
      }
    }

    const assigned = new Set();
    const rows = [];
    const featureSpaceMap = new Map();
    for (const feature of this.features) {
      const ids = [];
      const contextPath = normalizePath(feature.rootPath);
      const contextSpace = contextPath ? idx.findSpace(contextPath) : null;
      if (contextSpace) {
        ids.push(contextSpace.id);
        assigned.add(contextSpace.id);
        for (const childId of collectDescendantIds(contextSpace.id, childrenByParent)) {
          ids.push(childId);
          assigned.add(childId);
        }
      }
      for (const path of feature.worktrees ?? []) {
        const space = idx.findSpace(path);
        if (space) {
          ids.push(space.id);
          assigned.add(space.id);
          for (const childId of collectDescendantIds(space.id, childrenByParent)) {
            ids.push(childId);
            assigned.add(childId);
          }
        }
      }
      for (const directChild of childrenByParent.get(feature.id) ?? []) {
        if (!assigned.has(directChild.id)) {
          ids.push(directChild.id);
          assigned.add(directChild.id);
        }
        for (const childId of collectDescendantIds(directChild.id, childrenByParent)) {
          if (!assigned.has(childId)) {
            ids.push(childId);
            assigned.add(childId);
          }
        }
      }
      featureSpaceMap.set(feature.id, ids);
    }

    const featuresCollapsed = this.collapsedSections.has("features");
    const featureSectionSpaceIds = featuresCollapsed ? [...featureSpaceMap.values()].flat() : [];
    const featureSectionAttention = featuresCollapsed ? idx.attentionFor(featureSectionSpaceIds) : null;
    const featureSectionRollup = featuresCollapsed ? summarizeFollowUps([
      ...this.features.map((feature) => ui.featureFollowUps[feature.id]),
      ...featureSectionSpaceIds.map((id) => ui.spaceFollowUps[id]),
    ], now) : null;
    const featureSectionFollowBadges = featuresCollapsed
      ? this.followUpBadges("section-features-fu", { rollup: featureSectionRollup, showScheduledRollup: true, now }, t)
      : [];
    const featureSectionBell = featuresCollapsed ? this.attentionBell("section-features-bell", featureSectionAttention, t) : null;
    const featureSectionSpinner = featuresCollapsed ? this.workingSpinner("section-features-spin", featureSectionAttention, t) : null;

    rows.push(h_flex().h(28).flex_none().px(4).gap(4).items_center().text_size(10.5).text_color(t.dim)
      .child(
        h_flex().id("section-features-toggle").flex_1().min_w(0).h(24).px(4).gap(5).items_center()
          .rounded(6).cursor_pointer().hover((style) => style.bg(t.hover).text_color(t.foreground))
          .tooltip(featuresCollapsed ? "Expand Feature groups" : "Collapse Feature groups")
          .on_click((_event, cx) => this.toggleSection("features", cx))
          .child(svg(`mods/workspace-chrome/chevron-${featuresCollapsed ? "right" : "down"}.svg`).size(11).flex_none().text_color(t.dim))
          .child(div().min_w(0).truncate().child(`FEATURE GROUPS${this.features.length ? ` (${this.features.length})` : ""}`)),
      )
      .children(featureSectionFollowBadges)
      .when(Boolean(featureSectionBell), (el) => el.child(featureSectionBell))
      .when(Boolean(featureSectionSpinner), (el) => el.child(featureSectionSpinner))
      .child(button("feature-new", "+ feature", t, () => this.openForm("feature"), "Create a feature group")));

    const flags = featureSpaceLayoutFlags(layoutOptions());
    const orderedFeatures = featuresCollapsed
      ? []
      : featureTree(this.features, ui.featureParents, pinnedFeatures, this.collapsed, ui.featureOrder);
    this.visibleFeatureIds = orderedFeatures.map((entry) => entry.feature.id);

    // build a nested tree of cards so sub-features visually live inside their parent card with a left guide rail
    const rootCards = [];
    const cardStack = [];
    for (const { feature, depth, lines } of orderedFeatures) {
      const collapsed = this.collapsed.has(feature.id);
      const showRollups = collapsed || !flags.collapseOnlyRollups;
      const worktrees = [...new Set((feature.worktrees ?? []).map(normalizePath).filter(Boolean))];
      const color = ui.featureColors[feature.id] ?? null;
      const issue = ui.featureIssues[feature.id] ?? null;
      const multiRepository = this.featureRepositoryCount(feature) > 1;
      const rootPath = normalizePath(feature.rootPath);
      const contextSpace = rootPath ? idx.findSpace(rootPath) : null;
      const members = worktrees.map((path) => ({ path, space: idx.findSpace(path) }))
        .sort((a, b) => Number(pinnedSpaces.has(b.space?.id)) - Number(pinnedSpaces.has(a.space?.id)));
      const childFeatureIds = collectDescendantIds(feature.id, featureChildrenMap);
      const groupSpaceIds = [
        ...(featureSpaceMap.get(feature.id) ?? []),
        ...childFeatureIds.flatMap((id) => featureSpaceMap.get(id) ?? []),
      ];
      const groupAttention = showRollups ? idx.attentionFor(groupSpaceIds) : null;
      const groupActivityAt = showRollups ? latestActivityForSpaces(groupSpaceIds, activityBySpace) : null;
      const groupPrs = [];
      const groupPrTargets = [];
      if (showRollups) {
        const prFeatures = [feature, ...childFeatureIds.map((id) => featuresById.get(id)).filter(Boolean)];
        const seenPrUrls = new Set();
        for (const item of prFeatures) {
          for (const path of item.worktrees ?? []) {
            const branch = this.worktreeDetails.get(pathKey(path))?.branch;
            if (shouldCheckBranchPR(branch)) {
              groupPrTargets.push({ key: pathKey(path), path: normalizePath(path), branch });
            }
            const pr = this.pullRequestForPath(path, branch);
            if (pr && !seenPrUrls.has(pr.url)) {
              seenPrUrls.add(pr.url);
              groupPrs.push(pr);
            }
          }
        }
        // include PRs from spaces nested under this feature group or its worktrees
        this.collectPullRequestsForSpaces(groupSpaceIds, idx, groupPrs, groupPrTargets, seenPrUrls);
      }
      const directFeatureChildren = childrenByParent.get(feature.id) ?? [];
      const groupFollowUpRollup = showRollups ? summarizeFollowUps([
        ...childFeatureIds.map((id) => ui.featureFollowUps[id]),
        ...groupSpaceIds.map((id) => ui.spaceFollowUps[id]),
      ], now) : null;

      while (cardStack.length && cardStack[cardStack.length - 1].depth >= depth) {
        cardStack.pop();
      }
      const card = {
        id: feature.id,
        depth,
        collapsed,
        color,
        header: this.groupHeader(
          feature, worktrees.length + directFeatureChildren.length, t, depth, lines, color, pinnedFeatures.has(feature.id), issue, groupAttention, groupPrs, groupPrTargets, groupActivityAt, now,
          { own: ui.featureFollowUps[feature.id] ?? null, rollup: groupFollowUpRollup },
        ),
        bodyRows: [],
        childCards: [],
      };
      if (cardStack.length) cardStack[cardStack.length - 1].childCards.push(card);
      else rootCards.push(card);
      cardStack.push(card);

      if (collapsed) continue;
      const nestedChildLeftPad = depth > 0 ? 10 : 24;
      if (multiRepository) {
        const isCreating = this.creatingContext.has(feature.id);
        const contextChildSpaces = contextSpace ? (childrenByParent.get(contextSpace.id) ?? []).filter((child) => child.id !== contextSpace.id) : [];
        const contextHasChildren = contextChildSpaces.length > 0;
        const contextCollapsed = Boolean(contextSpace) && this.collapsedSpaces.has(contextSpace.id);
        const contextNestedIds = contextSpace && contextCollapsed ? collectDescendantIds(contextSpace.id, childrenByParent) : [];
        const contextAttention = contextSpace ? idx.attentionFor([contextSpace.id, ...contextNestedIds]) : null;
        const contextActivityAt = contextSpace ? latestActivityForSpaces([contextSpace.id, ...contextNestedIds], activityBySpace) : null;
        const contextRollup = contextNestedIds.length ? summarizeFollowUps(contextNestedIds.map((id) => ui.spaceFollowUps[id]), now) : null;
        const contextNestedPrs = contextNestedIds.length ? this.collectPullRequestsForSpaces(contextNestedIds, idx) : { prs: [], prTargets: [] };
        card.bodyRows.push(this.featureRow(
          feature,
          isCreating ? "setting up shared context…" : "shared context",
          rootPath,
          contextSpace,
          t,
          (_event, cx) => {
            cx.stop_propagation();
            if (rootPath && contextSpace) run("space.select", { id: contextSpace.id });
            else cx.spawn(async (cx) => this.openContext(feature, cx));
          },
          {
            icon: "folder",
            depth,
            hasChildren: contextHasChildren,
            collapsed: contextCollapsed,
            attention: contextAttention,
            extraPrs: contextNestedPrs.prs,
            extraPrTargets: contextNestedPrs.prTargets,
            activityAt: contextActivityAt,
            now,
            followUp: { rollup: contextRollup },
            agentSummary: contextSpace ? idx.agentSummaryFor(contextSpace.id) : null,
            flags,
          },
        ));
        if (contextSpace && contextHasChildren && !contextCollapsed) {
          card.bodyRows.push(...this.renderNestedSpaceChildren(
            contextSpace.id, 1, [], childrenByParent, idx, activityBySpace, now, t, ui, new Set([contextSpace.id]), flags, nestedChildLeftPad,
          ));
        }
      }
      for (const { path, space } of members) {
        const worktree = this.worktreeDetails.get(pathKey(path));
        const branch = idx.branchFor(space) || worktree?.branch || null;
        const label = memberLabel(path, worktree);
        const childSpaces = space ? (childrenByParent.get(space.id) ?? []).filter((child) => child.id !== space.id) : [];
        const hasChildren = childSpaces.length > 0;
        const spaceCollapsed = Boolean(space) && this.collapsedSpaces.has(space.id);
        const memberNestedIds = space && spaceCollapsed ? collectDescendantIds(space.id, childrenByParent) : [];
        const memberAttention = space ? idx.attentionFor([space.id, ...memberNestedIds]) : null;
        const memberActivityAt = space ? latestActivityForSpaces([space.id, ...memberNestedIds], activityBySpace) : null;
        const memberRollup = memberNestedIds.length ? summarizeFollowUps(memberNestedIds.map((id) => ui.spaceFollowUps[id]), now) : null;
        const memberNestedPrs = memberNestedIds.length ? this.collectPullRequestsForSpaces(memberNestedIds, idx) : { prs: [], prTargets: [] };
        const memberPr = this.pullRequestForPath(path, branch);
        card.bodyRows.push(this.featureRow(feature, label, path, space, t, () => {
          if (space) run("space.select", { id: space.id });
          else run("space.new", { name: label, folder: path, ...newSpaceAgentArgs(layoutOptions()) });
        }, {
          icon: "branch",
          depth,
          hasChildren,
          collapsed: spaceCollapsed,
          attention: memberAttention,
          pullRequest: memberPr,
          extraPrs: memberNestedPrs.prs,
          extraPrTargets: memberNestedPrs.prTargets,
          branch,
          activityAt: memberActivityAt,
          now,
          followUp: { rollup: memberRollup },
          agentSummary: space ? idx.agentSummaryFor(space.id) : null,
          flags,
        }));
        if (space && hasChildren && !spaceCollapsed) {
          card.bodyRows.push(...this.renderNestedSpaceChildren(
            space.id, 1, [], childrenByParent, idx, activityBySpace, now, t, ui, new Set([space.id]), flags, nestedChildLeftPad,
          ));
        }
      }
      if (directFeatureChildren.length) {
        card.bodyRows.push(...this.renderNestedSpaceChildren(
          feature.id, 1, [], childrenByParent, idx, activityBySpace, now, t, ui, new Set([feature.id]), flags, depth > 0 ? 6 : 20,
        ));
      }
    }

    const renderFeatureCard = (card) => {
      const hasContent = !card.collapsed && (card.bodyRows.length > 0 || card.childCards.length > 0);
      if (card.depth === 0) {
        return v_flex().id(`feature-card-${card.id}`).mb(6).px(3).py(card.collapsed ? 2 : 4).gap(1).flex_none()
          .rounded(9).border_1().border_color(t.border).bg(t.surface)
          .child(card.header)
          .when(hasContent, (el) => el
            .child(div().h(1).mx(6).my(2).flex_none().bg(t.border).opacity(0.7))
            .children(card.bodyRows)
            .children(card.childCards.map(renderFeatureCard)));
      }
      const railColor = card.color ? `${card.color}66` : t.input;
      const cardBg = card.depth % 2 === 1 ? t.chrome : t.surface;
      return v_flex().id(`feature-card-${card.id}`)
        .ml(card.depth === 1 ? 14 : 6).mr(2).mt(4).mb(2)
        .px(3).py(card.collapsed ? 2 : 3).gap(1).flex_none()
        .rounded(7).border_1().border_color(t.border).bg(cardBg)
        .child(card.header)
        .when(hasContent, (el) => el.child(
          v_flex().id(`feature-card-body-${card.id}`)
            .ml(11).pl(6).mt(1).py(1).gap(1).flex_none()
            .border_l(1.5).border_color(railColor)
            .children(card.bodyRows)
            .children(card.childCards.map(renderFeatureCard)),
        ));
    };

    for (const card of rootCards) {
      rows.push(renderFeatureCard(card));
    }

    const otherSpaces = allSpaces.filter((space) => !assigned.has(space.id));
    const otherSpacesById = new Map(otherSpaces.map((space) => [space.id, space]));
    const otherSpaceIds = new Set(otherSpacesById.keys());
    const otherNodesById = new Set([...otherSpaceIds, ...ui.spaceFolders.map((folder) => folder.id)]);
    const otherChildrenMap = new Map();
    for (const id of otherNodesById) {
      const parentId = ui.spaceParents[id];
      if (parentId && parentId !== id && otherNodesById.has(parentId)) {
        const list = otherChildrenMap.get(parentId) ?? [];
        list.push(id);
        otherChildrenMap.set(parentId, list);
      }
    }
    const otherCollapsed = this.collapsedSections.has("other");
    const orderedOther = otherCollapsed ? [] : otherSpacesTree({
      spaces: otherSpaces,
      folders: ui.spaceFolders,
      spaceParents: ui.spaceParents,
      spaceOrder: ui.spaceOrder,
      pinnedSpaces,
      pinnedFolders,
      collapsedIds: this.collapsedSpaces,
    });
    this.visibleOtherIds = orderedOther.map((node) => node.id);

    const otherSectionIds = otherCollapsed ? [...otherSpaceIds] : [];
    const otherSectionAttention = otherCollapsed ? idx.attentionFor(otherSectionIds) : null;
    const otherSectionRollup = otherCollapsed
      ? summarizeFollowUps(otherSectionIds.map((id) => ui.spaceFollowUps[id]), now)
      : null;
    const otherSectionFollowBadges = otherCollapsed
      ? this.followUpBadges("section-other-fu", { rollup: otherSectionRollup, showScheduledRollup: true, now }, t)
      : [];
    const otherSectionBell = otherCollapsed ? this.attentionBell("section-other-bell", otherSectionAttention, t) : null;
    const otherSectionSpinner = otherCollapsed ? this.workingSpinner("section-other-spin", otherSectionAttention, t) : null;

    const dropRootTop = !otherCollapsed && this.isDropMatch("other", "root-top", null, "before");
    rows.push(h_flex().relative().h(28).mt(7).flex_none().px(4).gap(4).items_center().text_size(10.5).text_color(t.dim)
      .when(!otherCollapsed, (el) => el.on_mouse_move((event, cx) => this.hoverDrop("other", "root-top", null, event, cx, { fixedPosition: "before" })))
      .child(
        h_flex().id("section-other-toggle").flex_1().min_w(0).h(24).px(4).gap(5).items_center()
          .rounded(6).cursor_pointer().hover((style) => style.bg(t.hover).text_color(t.foreground))
          .tooltip(otherCollapsed ? "Expand Other spaces" : "Collapse Other spaces")
          .on_click((_event, cx) => this.toggleSection("other", cx))
          .child(svg(`mods/workspace-chrome/chevron-${otherCollapsed ? "right" : "down"}.svg`).size(11).flex_none().text_color(t.dim))
          .child(div().min_w(0).truncate().child(`OTHER SPACES${otherSpaces.length ? ` (${otherSpaces.length})` : ""}`)),
      )
      .children(otherSectionFollowBadges)
      .when(Boolean(otherSectionBell), (el) => el.child(otherSectionBell))
      .when(Boolean(otherSectionSpinner), (el) => el.child(otherSectionSpinner))
      .child(button("folder-new", "+ folder", t, () => this.openCreateFolder(), "Create a folder to group spaces"))
      .child(button("space-new-pr", "+ PR", t, () => this.openForm("space", { initialSource: "pr" }), "Create a space from an existing GitHub PR"))
      .child(button("space-new", "+ space", t, () => this.openForm("space"), "Create a regular space from a repository or folder"))
      .when(dropRootTop, (el) => el.child(dropLine("after", t))));

    for (const node of orderedOther) {
      if (node.kind === "folder") {
        const folder = node.folder;
        const collapsed = this.collapsedSpaces.has(folder.id);
        const showRollups = collapsed || !flags.collapseOnlyRollups;
        const childSpaceIds = collectDescendantIds(folder.id, otherChildrenMap, otherSpaceIds);
        const childSpaces = childSpaceIds.map((id) => otherSpacesById.get(id)).filter(Boolean);
        const attention = showRollups ? idx.attentionFor(childSpaceIds) : null;
        const activityAt = showRollups ? latestActivityForSpaces(childSpaceIds, activityBySpace) : null;
        const folderPrs = [];
        const folderPrTargets = [];
        if (showRollups) {
          const seenPrUrls = new Set();
          for (const child of childSpaces) {
            if (child.machine) continue;
            const location = idx.placeFor(child) || child.folder;
            const branch = idx.branchFor(child);
            if (shouldCheckBranchPR(branch)) {
              folderPrTargets.push({ key: pathKey(location), path: normalizePath(location), branch });
            }
            const pr = this.pullRequestForPath(location, branch);
            if (pr && !seenPrUrls.has(pr.url)) {
              seenPrUrls.add(pr.url);
              folderPrs.push(pr);
            }
          }
        }
        const folderRollup = showRollups ? summarizeFollowUps(childSpaceIds.map((id) => ui.spaceFollowUps[id]), now) : null;
        rows.push(this.folderRow(folder, {
          depth: node.depth,
          lines: node.lines,
          childSpaces,
          collapsed,
          attention,
          prs: folderPrs,
          prTargets: folderPrTargets,
          activityAt,
          now,
          followUp: { rollup: folderRollup },
        }, t, ui));
        if (!collapsed && !node.hasChildren) {
          rows.push(this.emptyFolderRow(folder, node.depth, t));
        }
        continue;
      }
      const space = node.space;
      const collapsed = this.collapsedSpaces.has(space.id);
      const nestedIds = collapsed ? collectDescendantIds(space.id, otherChildrenMap, otherSpaceIds) : [];
      const attention = idx.attentionFor([space.id, ...nestedIds]);
      const activityAt = latestActivityForSpaces([space.id, ...nestedIds], activityBySpace);
      const rollup = nestedIds.length ? summarizeFollowUps(nestedIds.map((id) => ui.spaceFollowUps[id]), now) : null;
      const nestedPrs = nestedIds.length ? this.collectPullRequestsForSpaces(nestedIds, idx) : { prs: [], prTargets: [] };
      rows.push(this.spaceRow(space, idx, t, ui, {
        depth: node.depth,
        lines: node.lines,
        hasChildren: node.hasChildren,
        collapsed,
        attention,
        activityAt,
        now,
        followUp: { rollup },
        extraPrs: nestedPrs.prs,
        extraPrTargets: nestedPrs.prTargets,
        flags,
      }));
    }

    if (!otherCollapsed) {
      const dropRootBottom = this.isDropMatch("other", "root-bottom", null, "after");
      rows.push(div().relative().h(20).flex_none()
        .on_mouse_move((event, cx) => this.hoverDrop("other", "root-bottom", null, event, cx, { fixedPosition: "after" }))
        .when(dropRootBottom, (el) => el.child(dropLine("before", t))));
    }

    if (this.error) rows.push(div().px(8).py(6).text_size(10).text_color(t.blocked).child(`feature state unavailable: ${this.error}`));
    else if (!this.features.length && this.loading) rows.push(div().px(8).py(6).text_size(11).text_color(t.dim).child("Loading feature groups…"));
    else if (!this.features.length && !otherSpaces.length && !ui.spaceFolders.length) rows.push(div().px(8).py(6).text_size(11).text_color(t.dim).child("No spaces yet"));

    const selectedEntries = this.selectedSpaceIds.size ? this.selectedSpaceEntries(allSpaces, allPanes) : [];
    const bar = this.selectionBar(selectedEntries, ui, t);

    return v_flex().size_full().min_h(0).bg(t.chrome).text_size(12)
      .on_key_down((event, cx) => {
        if (event.key === "escape" && this.selectedSpaceIds.size) {
          cx.stop_propagation();
          this.clearSelection(cx);
        }
      })
      .on_window_mouse_move((event, cx) => this.handleWindowMouseMove(event, cx))
      .on_window_mouse_up("left", (_event, cx) => this.finishDrag(cx))
      .child(h_flex().h(31).flex_none().pl(16).pr(10).items_center().text_size(11.5).text_color(t.dim)
        .child(div().flex_1().child("Spaces"))
        .child(button("space-new-top", "+", t, () => this.openForm("space"), "Create a regular space")))
      .when(Boolean(bar), (el) => el.child(bar))
      .child(v_flex().flex_1().min_h(0).px(8).pb(14).overflow_y_scrollbar().mode("always").children(rows));
  }

  spaceRow(space, idx, t, ui, options = {}) {
    const {
      depth = 0, lines = [], hasChildren = false, collapsed = false,
      attention = null, activityAt = null, now = Date.now(), extraIndentPx = 0, leftPadPx = null, draggable = true,
      followUp = null, extraPrs = [], extraPrTargets = [], flags = featureSpaceLayoutFlags(),
    } = options;
    const path = idx.placeFor(space) || space.folder;
    this.visibleSpaceIds.push(space.id);
    this.spacePathById.set(space.id, path);
    const branch = idx.branchFor(space);
    const color = ui.spaceColors[space.id] ?? t.ansi6;
    const pinned = ui.pinnedSpaces.includes(space.id);
    const multiSelected = this.selectedSpaceIds.has(space.id);
    const editing = this.renaming?.kind === "space" && this.renaming.id === space.id;
    const draggedIds = this.drag?.ids ?? (this.drag ? [this.drag.id] : []);
    const isDragged = draggable && this.drag?.active && this.drag.section === "other" && draggedIds.includes(space.id);
    const dropBefore = draggable && this.isDropMatch("other", "space", space.id, "before");
    const dropAfter = draggable && this.isDropMatch("other", "space", space.id, "after");
    const bell = this.attentionBell(`space-bell-${space.id}`, attention, t);
    const spinner = this.workingSpinner(`space-spin-${space.id}`, attention, t);
    const agentSummary = idx.agentSummaryFor(space.id);
    const agentDot = flags.showAgentIndicator && agentSummary && !bell && !spinner
      ? this.agentIndicator(`space-agent-${space.id}`, agentSummary, t)
      : null;
    const showSummary = flags.showAgentSummary && Boolean(agentSummary);
    const summaryLine = showSummary
      ? this.agentSummaryRow(`space-summary-${space.id}`, agentSummary, (hasChildren ? 20 : 0) + 22, t)
      : null;
    const age = this.activityAge(activityAt, now, t);
    const followBadges = this.followUpBadges(`space-fu-${space.id}`, {
      targetType: "space",
      target: space,
      own: ui.spaceFollowUps[space.id] ?? null,
      rollup: followUp?.rollup ?? null,
      showScheduledRollup: collapsed,
      now,
    }, t);
    const pullRequest = !space.machine ? this.pullRequestForPath(path, branch) : null;
    const spacePrs = [];
    const seenSpacePrUrls = new Set();
    if (pullRequest) {
      spacePrs.push(pullRequest);
      seenSpacePrUrls.add(pullRequest.url);
    }
    for (const item of extraPrs) {
      if (item && !seenSpacePrUrls.has(item.url)) {
        seenSpacePrUrls.add(item.url);
        spacePrs.push(item);
      }
    }
    const spacePrTargets = [
      ...(branch ? [{ key: pathKey(path), path: normalizePath(path), branch }] : []),
      ...extraPrTargets,
    ];
    const pr = spacePrs.length ? this.prBadge(
      `space-pr-${space.id}`,
      space.name,
      branch || spacePrs[0]?.headRefName || "",
      spacePrs,
      spacePrTargets,
      t,
    ) : null;
    // nested rows align their tree guide directly underneath the parent's icon/avatar
    const leftPad = leftPadPx ?? ((depth > 0 ? 24 : 8) + extraIndentPx);
    const topLine = h_flex().h(showSummary ? 22 : 26).gap(6).items_center().min_w(0)
      .when(hasChildren, (el) => el.child(
        h_flex().id(`space-toggle-${space.id}`).size(14).flex_none().items_center().justify_center().rounded(4)
          .hover((style) => style.bg(t.hover))
          .on_mouse_down("left", stopEvent)
          .on_click((_event, cx) => { cx.stop_propagation(); this.toggleSpace(space.id, cx); })
          .child(svg(`mods/workspace-chrome/chevron-${collapsed ? "right" : "down"}.svg`).size(10).text_color(t.dim)),
      ))
      .child(
        h_flex().size(16).flex_none().rounded(5).items_center().justify_center()
          .bg(multiSelected ? t.accent : color)
          .text_size(9).text_color(multiSelected ? t.accent_foreground : "#ffffff")
          .child(multiSelected ? svg("mods/workspace-chrome/check.svg").size(10).text_color(t.accent_foreground) : (space.name[0] ?? "?").toUpperCase()),
      )
      .child(editing ? this.inlineRenameBox(t) : div().flex_1().min_w(0).truncate().child(space.name))
      .when(Boolean(pr), (el) => el.child(pr))
      .children(followBadges)
      .when(pinned, (el) => el.child(svg("mods/workspace-chrome/pin.svg").size(10).text_color(t.dim)))
      .when(Boolean(age), (el) => el.child(age))
      .when(Boolean(bell), (el) => el.child(bell))
      .when(Boolean(spinner), (el) => el.child(spinner))
      .when(Boolean(agentDot), (el) => el.child(agentDot));

    return h_flex().relative().id(`other-space-${space.id}`).flex_none()
      .pl(leftPad).pr(8).items_stretch()
      .rounded(7).border_1().border_color(multiSelected ? t.accent : `${t.chrome}00`)
      .cursor_pointer().text_size(12).text_color(space.active || multiSelected ? t.foreground : t.dim)
      .when(space.active || multiSelected, (el) => el.bg(t.selected))
      .when(!space.active && !multiSelected, (el) => el.hover((style) => style.bg(t.hover)))
      .when(isDragged, (el) => el.opacity(0.45))
      .tooltip(path || space.name)
      .when(draggable, (el) => el
        .on_mouse_down("left", (event) => this.beginDrag("other", "space", space.id, event))
        .on_mouse_move((event, cx) => this.hoverDrop("other", "space", space.id, event, cx)))
      .on_click((event, cx) => {
        if (editing || Date.now() < this.suppressClickUntil) return;
        if (this.handleSpaceClick(space, event, cx)) return;
        if (event.click_count >= 2) {
          cx.stop_propagation();
          this.startRename("space", space.id, space.name, cx);
          return;
        }
        run("space.select", { id: space.id });
      })
      .on_mouse_down("right", (event, cx) => this.handleSpaceContextMenu(space, path, event, cx))
      .children(treeGuides(lines, t, showSummary ? 45 : 28))
      .child(
        v_flex().flex_1().min_w(0).py(showSummary ? 3 : 1)
          .child(topLine)
          .when(Boolean(summaryLine), (el) => el.child(summaryLine)),
      )
      .when(dropBefore, (el) => el.child(dropLine("before", t)))
      .when(dropAfter, (el) => el.child(dropLine("after", t)));
  }
}
