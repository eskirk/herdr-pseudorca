import { View, div, svg } from "gpui-kit";
import { HoverCard, Input, InputState, h_flex, v_flex } from "gpui-base";
import { agents, checking, focused, layoutOptions, nextCommand, notify, openOverlay, panes, props, run, shared, spaces, terminals, theme, window } from "herdr";
import {
  CLEAR_SELECTION_KEY, PENDING_SPACE_PARENT_KEY, aggregatePullRequestStatus, applyDragDrop, applyFeatureReorder,
  basename, computeHerdrMovePlan, computeSpaceSelection, consumePendingSpaceParent,
  ensureFeatureContext, featureTree, fetchPullRequestForPath, forkPiSessionInHerdr,
  formatActivityAge, latestActivityForSpaces, listRepositoryWorktrees, newSpaceAgentArgs, normalizePath, otherSpacesTree,
  pathKey, preferences, readRegistry, renameFeature, renameSpaceFolder, savePreferences, setSpacesPinned,
  shouldCheckBranchPR, statePathFrom, trackActivity, wouldIntroduceCycle,
} from "./lib.js";
import { initForm, initPicker, renderForm, renderPicker } from "./form.js";
import { initMenu, renderMenu } from "./menus.js";

const PR_TTL_MS = 120_000;
const PR_ERROR_TTL_MS = 60_000;
const PR_CONCURRENCY = 3;
const DRAG_THRESHOLD_PX = 5;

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

  const waitingBySpace = new Map();
  const workingBySpace = new Map();
  for (const agent of allAgents) {
    if (!agent?.space) continue;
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
    placeFor: (space) => (space ? (placeBySpace.get(space.id) ?? normalizePath(space.folder)) : ""),
    branchFor: (space) => (space ? (branchBySpace.get(space.id) ?? null) : null),
    findSpace: findSpaceByPath,
    attentionFor,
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
    .on_click(action).child(label);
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

function treeGuides(lines, t) {
  if (!lines?.length) return [];
  return lines.map((mark) => {
    if (mark === "├") {
      return div().relative().w(14).h(28).mr(4).flex_none()
        .child(div().absolute().left(0).top(0).bottom(0).w(1.5).bg(t.input))
        .child(div().absolute().left(0).top(0).w(11).h(14).border_l(1.5).border_b(1.5).rounded_bl(5).border_color(t.input));
    }
    if (mark === "└") {
      return div().self_start().w(11).h(15).mr(7).flex_none()
        .border_l(1.5).border_b(1.5).rounded_bl(5).border_color(t.input);
    }
    if (mark === "│") {
      return div().w(14).h(28).mr(4).flex_none().border_l(1.5).border_color(t.input);
    }
    return div().w(14).h(28).mr(4).flex_none();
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
        else if (command === "refresh") {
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
    const rows = 6 + Number(anyNested) + (pullUrls.length > 0 ? 2 : 0);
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
    const hasIssue = Boolean(preferences().featureIssues[feature.id]);
    const rows = 8 + Number(pullUrls.length > 0) + Number(hasIssue);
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
    const rows = 8 + Number(Boolean(ownerFeature)) + Number(Boolean(pr?.url));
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

  activityAge(at, now, t) {
    if (!at) return null;
    const label = formatActivityAge(now - at);
    if (!label) return null;
    return div().flex_none().text_size(11).text_color(t.dim).child(label);
  }

  groupHeader(feature, count, t, depth, lines, color, pinned, issue, attention, prs, prTargets, activityAt, now) {
    const collapsed = this.collapsed.has(feature.id);
    const editing = this.renaming?.kind === "feature" && this.renaming.id === feature.id;
    const isDragged = this.drag?.active && this.drag.section === "feature" && this.drag.id === feature.id;
    const dropBefore = this.isDropMatch("feature", "feature", feature.id, "before");
    const dropAfter = this.isDropMatch("feature", "feature", feature.id, "after");
    const bell = this.attentionBell(`feature-bell-${feature.id}`, attention, t);
    const spinner = this.workingSpinner(`feature-spin-${feature.id}`, attention, t);
    const age = this.activityAge(activityAt, now, t);
    const pr = this.prBadge(
      `feature-pr-${feature.id}`,
      feature.name,
      `${count} worktree${count === 1 ? "" : "s"}`,
      prs,
      prTargets,
      t,
    );
    return h_flex().relative().id(`feature-group-${feature.id}`).h(28).flex_none()
      .pl(depth > 0 ? 18 : 8).pr(8).gap(6).items_center()
      .rounded(7).cursor_pointer().text_size(12).text_color(t.foreground).hover((style) => style.bg(t.hover))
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
      .children(treeGuides(lines, t))
      .child(svg(`mods/workspace-chrome/chevron-${collapsed ? "right" : "down"}.svg`).size(11).flex_none().text_color(t.dim))
      .child(div().size(8).flex_none().rounded(3).bg(color ?? t.dim))
      .child(editing
        ? this.inlineRenameBox(t)
        : h_flex().flex_1().min_w(0).gap(5).items_center()
          .child(div().min_w(0).truncate().child(feature.name))
          .child(div().flex_none().text_color(t.dim).text_size(10.5).child(String(count))))
      .when(Boolean(issue), (el) => el.child(div().flex_none().text_color(t.accent).text_size(9.5).child(`#${issue.number}`)))
      .when(Boolean(pr), (el) => el.child(pr))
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
      attention = null, pullRequest = null, branch = null, activityAt = null, now = Date.now(),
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
    const age = space ? this.activityAge(activityAt, now, t) : null;
    const pr = pullRequest ? this.prBadge(
      `member-pr-${feature.id}-${encodeURIComponent(pathKey(path) || label)}`,
      displayLabel,
      branch || pullRequest.headRefName || "",
      [pullRequest],
      branch ? [{ key: pathKey(path), path: normalizePath(path), branch }] : [],
      t,
    ) : null;
    return h_flex().id(`feature-member-${feature.id}-${encodeURIComponent(label)}`).h(27).flex_none()
      .pl((hasChildren ? 18 : 30) + depth * 18).pr(8).gap(6).items_center().rounded(7)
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
      .when(pinned, (el) => el.child(svg("mods/workspace-chrome/pin.svg").size(10).text_color(t.dim)))
      .when(Boolean(age), (el) => el.child(age))
      .when(Boolean(bell), (el) => el.child(bell))
      .when(Boolean(spinner), (el) => el.child(spinner))
      .when(space?.active && !bell && !spinner, (el) => el.child(div().flex_none().text_color(t.ansi2).child("●")))
      .when(!space, (el) => el.child(div().flex_none().text_color(t.dim).text_size(10).child(path ? "not open" : "set up")));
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

  renderNestedSpaceChildren(parentId, baseDepth, leadLines, childrenByParent, idx, activityBySpace, now, t, ui, visited) {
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
      const lines = [...leadLines, isLast ? "└" : "├"];
      rows.push(this.spaceRow(child, idx, t, ui, {
        depth: baseDepth,
        lines,
        hasChildren,
        collapsed,
        attention,
        activityAt,
        now,
        extraIndentPx: 14,
        draggable: false,
      }));
      if (!collapsed && hasChildren) {
        rows.push(...this.renderNestedSpaceChildren(
          child.id, baseDepth + 1, [...leadLines, isLast ? "" : "│"], childrenByParent, idx, activityBySpace, now, t, ui, visited,
        ));
      }
    });
    return rows;
  }

  folderRow(folder, options, t, ui) {
    const { depth = 0, lines = [], childSpaces = [], collapsed = false, attention = null, prs = [], prTargets = [], activityAt = null, now = Date.now() } = options;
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
    const assigned = new Set();
    const rows = [];
    rows.push(h_flex().h(28).flex_none().px(8).items_center().text_size(10.5).text_color(t.dim)
      .child(div().flex_1().child("FEATURE GROUPS"))
      .child(button("feature-new", "+ feature", t, () => this.openForm("feature"), "Create a feature group")));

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

    const orderedFeatures = featureTree(this.features, ui.featureParents, pinnedFeatures, this.collapsed, ui.featureOrder);
    this.visibleFeatureIds = orderedFeatures.map((entry) => entry.feature.id);
    for (const { feature, depth, lines } of orderedFeatures) {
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
      const groupAttention = idx.attentionFor(groupSpaceIds);
      const groupActivityAt = latestActivityForSpaces(groupSpaceIds, activityBySpace);
      const prFeatures = [feature, ...childFeatureIds.map((id) => featuresById.get(id)).filter(Boolean)];
      const groupPrs = [];
      const seenPrUrls = new Set();
      const groupPrTargets = [];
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
      const directFeatureChildren = childrenByParent.get(feature.id) ?? [];
      rows.push(this.groupHeader(
        feature, worktrees.length + directFeatureChildren.length, t, depth, lines, color, pinnedFeatures.has(feature.id), issue, groupAttention, groupPrs, groupPrTargets, groupActivityAt, now,
      ));
      if (this.collapsed.has(feature.id)) continue;
      if (multiRepository) {
        const isCreating = this.creatingContext.has(feature.id);
        const contextChildSpaces = contextSpace ? (childrenByParent.get(contextSpace.id) ?? []).filter((child) => child.id !== contextSpace.id) : [];
        const contextHasChildren = contextChildSpaces.length > 0;
        const contextCollapsed = Boolean(contextSpace) && this.collapsedSpaces.has(contextSpace.id);
        const contextNestedIds = contextSpace && contextCollapsed ? collectDescendantIds(contextSpace.id, childrenByParent) : [];
        const contextAttention = contextSpace ? idx.attentionFor([contextSpace.id, ...contextNestedIds]) : null;
        const contextActivityAt = contextSpace ? latestActivityForSpaces([contextSpace.id, ...contextNestedIds], activityBySpace) : null;
        rows.push(this.featureRow(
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
          { icon: "folder", depth, hasChildren: contextHasChildren, collapsed: contextCollapsed, attention: contextAttention, activityAt: contextActivityAt, now },
        ));
        if (contextSpace && contextHasChildren && !contextCollapsed) {
          rows.push(...this.renderNestedSpaceChildren(
            contextSpace.id, depth + 1, [], childrenByParent, idx, activityBySpace, now, t, ui, new Set([contextSpace.id]),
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
        const memberPr = this.pullRequestForPath(path, branch);
        rows.push(this.featureRow(feature, label, path, space, t, () => {
          if (space) run("space.select", { id: space.id });
          else run("space.new", { name: label, folder: path, ...newSpaceAgentArgs(layoutOptions()) });
        }, {
          icon: "branch",
          depth,
          hasChildren,
          collapsed: spaceCollapsed,
          attention: memberAttention,
          pullRequest: memberPr,
          branch,
          activityAt: memberActivityAt,
          now,
        }));
        if (space && hasChildren && !spaceCollapsed) {
          rows.push(...this.renderNestedSpaceChildren(
            space.id, depth + 1, [], childrenByParent, idx, activityBySpace, now, t, ui, new Set([space.id]),
          ));
        }
      }
      if (directFeatureChildren.length) {
        rows.push(...this.renderNestedSpaceChildren(
          feature.id, depth + 1, [], childrenByParent, idx, activityBySpace, now, t, ui, new Set([feature.id]),
        ));
      }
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
    const orderedOther = otherSpacesTree({
      spaces: otherSpaces,
      folders: ui.spaceFolders,
      spaceParents: ui.spaceParents,
      spaceOrder: ui.spaceOrder,
      pinnedSpaces,
      pinnedFolders,
      collapsedIds: this.collapsedSpaces,
    });
    this.visibleOtherIds = orderedOther.map((node) => node.id);

    const dropRootTop = this.isDropMatch("other", "root-top", null, "before");
    rows.push(h_flex().relative().h(28).mt(7).flex_none().px(8).gap(4).items_center().text_size(10.5).text_color(t.dim)
      .on_mouse_move((event, cx) => this.hoverDrop("other", "root-top", null, event, cx, { fixedPosition: "before" }))
      .child(div().flex_1().min_w(0).truncate().child(`OTHER SPACES${otherSpaces.length ? ` (${otherSpaces.length})` : ""}`))
      .child(button("folder-new", "+ folder", t, () => this.openCreateFolder(), "Create a folder to group spaces"))
      .child(button("space-new-pr", "+ PR", t, () => this.openForm("space", { initialSource: "pr" }), "Create a space from an existing GitHub PR"))
      .child(button("space-new", "+ space", t, () => this.openForm("space"), "Create a regular space from a repository or folder"))
      .when(dropRootTop, (el) => el.child(dropLine("after", t))));

    for (const node of orderedOther) {
      if (node.kind === "folder") {
        const folder = node.folder;
        const collapsed = this.collapsedSpaces.has(folder.id);
        const childSpaceIds = collectDescendantIds(folder.id, otherChildrenMap, otherSpaceIds);
        const childSpaces = childSpaceIds.map((id) => otherSpacesById.get(id)).filter(Boolean);
        const attention = idx.attentionFor(childSpaceIds);
        const activityAt = latestActivityForSpaces(childSpaceIds, activityBySpace);
        const folderPrs = [];
        const seenPrUrls = new Set();
        const folderPrTargets = [];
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
      rows.push(this.spaceRow(space, idx, t, ui, {
        depth: node.depth,
        lines: node.lines,
        hasChildren: node.hasChildren,
        collapsed,
        attention,
        activityAt,
        now,
      }));
    }

    const dropRootBottom = this.isDropMatch("other", "root-bottom", null, "after");
    rows.push(div().relative().h(20).flex_none()
      .on_mouse_move((event, cx) => this.hoverDrop("other", "root-bottom", null, event, cx, { fixedPosition: "after" }))
      .when(dropRootBottom, (el) => el.child(dropLine("before", t))));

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
      attention = null, activityAt = null, now = Date.now(), extraIndentPx = 0, draggable = true,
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
    const age = this.activityAge(activityAt, now, t);
    const pullRequest = !space.machine ? this.pullRequestForPath(path, branch) : null;
    const pr = pullRequest ? this.prBadge(
      `space-pr-${space.id}`,
      space.name,
      branch || pullRequest.headRefName || "",
      [pullRequest],
      branch ? [{ key: pathKey(path), path: normalizePath(path), branch }] : [],
      t,
    ) : null;
    // nested rows align their tree guide directly underneath the parent's icon/avatar
    const leftPad = (depth > 0 ? 28 : 8) + extraIndentPx;
    return h_flex().relative().id(`other-space-${space.id}`).h(28).flex_none()
      .pl(leftPad).pr(8).gap(6).items_center()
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
      .children(treeGuides(lines, t))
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
      .when(pinned, (el) => el.child(svg("mods/workspace-chrome/pin.svg").size(10).text_color(t.dim)))
      .when(Boolean(age), (el) => el.child(age))
      .when(Boolean(bell), (el) => el.child(bell))
      .when(Boolean(spinner), (el) => el.child(spinner))
      .when(dropBefore, (el) => el.child(dropLine("before", t)))
      .when(dropAfter, (el) => el.child(dropLine("after", t)));
  }
}
