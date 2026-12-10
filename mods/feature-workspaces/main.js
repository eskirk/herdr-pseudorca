import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, ScrollHandle } from "gpui-base";
import {
  agents, appHome, checking, closeOverlay, exec, home, notify, openOverlay, panes, props,
  readTextFile, run, setShared, shared, spaces, theme,
} from "herdr";
import {
  REPOSITORIES_KEY, STATE_KEY, attachWorktree,
  createFeature, detachWorktree, featureForWorktree, needsYouAgents,
  isPathWithin, normalizePath, normalizeState, parentForWorktree, parsePullRequest,
  branchPathName, createChildWorktree as createChildWorktreeOperation,
  parseWorktrees, removeFeature, setBoundedCache, setFeatureRoot, setWorktreeParent,
} from "./model.js";

const REFRESH_MS = 30000;
const PR_CACHE_MS = 5 * 60 * 1000;
const GITHUB_PR_FIELDS = "number,title,url,state,reviewDecision";

function shortPath(path) {
  const normalized = normalizePath(path);
  const userHome = normalizePath(home());
  return normalized === userHome ? "~" : normalized.startsWith(`${userHome}/`) ? `~${normalized.slice(userHome.length + 1)}` : normalized;
}

function repoName(path) {
  return normalizePath(path).split("/").at(-1) || path;
}

function orderedMembers(feature, state, worktreeByPath) {
  const members = feature.worktrees.map((path) => worktreeByPath.get(path) ?? { path, branch: null, repository: "", missing: true });
  const byPath = new Map(members.map((member) => [member.path, member]));
  const children = new Map();
  const roots = [];
  for (const member of members) {
    const parentPath = parentForWorktree(state, member.path);
    if (parentPath && byPath.has(parentPath)) children.set(parentPath, [...(children.get(parentPath) ?? []), member]);
    else roots.push({ member, parentPath });
  }
  const result = [];
  const visited = new Set();
  const visit = (member, depth, externalParent = null) => {
    if (visited.has(member.path)) return;
    visited.add(member.path);
    result.push({ member, depth, externalParent });
    for (const child of children.get(member.path) ?? []) visit(child, depth + 1);
  };
  for (const root of roots) visit(root.member, 0, root.parentPath && !byPath.has(root.parentPath) ? root.parentPath : null);
  for (const member of members) visit(member, 0);
  return result;
}

function parseJson(text) {
  try { return JSON.parse(text ?? "{}"); } catch { return null; }
}

function workspacePaths(space, paneList) {
  const tabIds = new Set((space?.tabs ?? []).map((tab) => tab.id));
  return [space?.folder, ...paneList.filter((pane) => tabIds.has(pane.tab)).map((pane) => pane.cwd)]
    .filter((path) => typeof path === "string" && path.trim())
    .map(normalizePath);
}

function spaceFor(checkout, spaceList, paneList) {
  return spaceList.find((space) => !space.machine
    && workspacePaths(space, paneList).some((path) => isPathWithin(checkout.path, path))) ?? null;
}

function tooltipFor(checkout, cached) {
  if (!checkout.branch) return "Detached worktree; no branch PR lookup is available.";
  if (!cached || cached.kind === "loading") return `Looking up the PR for ${checkout.branch}…`;
  if (cached.kind === "none") return `No PR found for ${checkout.branch}.`;
  if (cached.kind === "unavailable") return "PR details are unavailable. Check that GitHub CLI is installed and authenticated.";
  const pr = cached;
  const details = [
    `PR #${pr.number}${pr.title ? ` · ${pr.title}` : ""}`,
    `state: ${pr.state}`,
    pr.reviewDecision ? `review: ${pr.reviewDecision}` : null,
    pr.url,
  ].filter(Boolean);
  return details.join("\n");
}

const attentionLabel = (status) => status === "blocked" ? "needs you" : status === "done" ? "finished" : status ?? "";

export default class FeatureWorkspaces extends View {
  init(_props, cx) {
    this.worktrees = [];
    this.errors = {};
    this.loading = false;
    this.refreshAgain = false;
    this.error = "";
    this.collapsedFeatures = new Set();
    this.addingTo = null;
    this.prCache = new Map();
    this.prRequests = new Set();
    this.scroll = ScrollHandle.new();
    this.dialog = props()?.dialog ?? null;
    this.isDialog = this.dialog === "create-feature";
    this.childCreation = null;
    this.childInput = null;
    this.childError = "";
    this.childBusy = false;
    this.rootOperation = Promise.resolve();
    this.rootCreating = new Set();

    if (this.isDialog) this.initFeatureDialog(cx);
    if (checking()) return;
    if (!this.isDialog) {
      this.refresh(cx);
      cx.timer.every(REFRESH_MS, (cx) => this.refresh(cx));
    }
  }

  initFeatureDialog(cx) {
    this.input = InputState.new({ value: "", placeholder: "feature name" });
    this.input.on("change", (_event, cx) => {
      this.error = "";
      cx.notify();
    });
    this.input.on("submit", (_event, cx) => this.submitFeature(cx));
    this.input.on("focus", (_event, cx) => {
      this.inputFocused = true;
      cx.notify();
    });
    this.input.on("blur", (_event, cx) => {
      this.inputFocused = false;
      cx.notify();
    });
    this.inputFocused = true;
    this.error = "";
  }

  repositories() {
    const value = shared(REPOSITORIES_KEY);
    if (!Array.isArray(value)) return [];
    return [...new Set(value.filter((path) => typeof path === "string" && path.trim()).map(normalizePath))];
  }

  state() {
    return normalizeState(shared(STATE_KEY));
  }

  saveState(value) {
    setShared(STATE_KEY, normalizeState(value));
  }

  submitFeature(cx) {
    if (checking()) return;
    const result = createFeature(this.state(), this.input.value());
    if (!result) {
      this.error = "Enter a feature name.";
      cx.notify();
      return;
    }
    this.saveState(result.state);
    closeOverlay(props().overlay);
  }

  startChildCreation(parentPath, featureId, cx) {
    if (this.childCreation?.parentPath === parentPath) {
      this.childCreation = null;
      this.childInput = null;
      this.childError = "";
      cx.notify();
      return;
    }
    this.childCreation = { parentPath, featureId };
    this.childError = "";
    this.childInput = InputState.new({ value: "", placeholder: "child branch name" });
    this.childInput.on("change", (_event, cx) => {
      this.childError = "";
      cx.notify();
    });
    this.childInput.on("submit", (_event, cx) => this.submitChild(cx));
    this.childInput.focus();
    cx.timer.after(100, () => this.childInput?.focus());
    cx.notify();
  }

  submitChild(cx) {
    if (checking() || this.childBusy || !this.childCreation) return;
    const branch = this.childInput.value().trim();
    if (!branch) {
      this.childError = "Enter a branch name.";
      cx.notify();
      return;
    }
    this.childBusy = true;
    this.childError = "";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const { parentPath, featureId } = this.childCreation;
        const parent = this.worktrees.find((checkout) => checkout.path === parentPath);
        const feature = this.state().features.find((item) => item.id === featureId);
        if (!parent || !feature) throw new Error("The parent worktree or feature is no longer available.");
        const child = await createChildWorktreeOperation({
          parent,
          branch,
          worktrees: this.worktrees,
          execCommand: exec,
          getWorktreeDirectory: () => this.worktreeDirectory(),
        });
        const allWorktrees = [...this.worktrees, child];
        const latestState = this.state();
        const latestFeature = latestState.features.find((item) => item.id === featureId);
        let next = setWorktreeParent(latestState, child.path, parent.path, allWorktrees);
        if (!next) throw new Error("The new checkout could not be linked to its parent.");
        next = attachWorktree(next, featureId, child.path);
        let rootError = null;
        if (latestFeature?.rootPath) {
          try {
            await this.featureRootCommand("add", latestFeature.rootPath, latestFeature.id, JSON.stringify(this.rootMember(child)));
          } catch (error) {
            rootError = String(error?.message ?? error);
          }
        }
        this.saveState(next);
        this.worktrees = allWorktrees;
        this.childCreation = null;
        this.childInput = null;
        this.childBusy = false;
        run("space.new", { folder: child.path, machine: "" });
        this.refresh(cx);
        cx.notify();
        if (rootError) notify({ title: "child created, feature directory not updated", body: rootError, level: "warning" });
      } catch (error) {
        this.childError = String(error?.message ?? error);
        this.childBusy = false;
        cx.notify();
      }
    });
  }

  cancelChildCreation(cx) {
    this.childCreation = null;
    this.childInput = null;
    this.childError = "";
    cx.stop_propagation();
    cx.notify();
  }

  renderChildInput(featureId, parentPath, t) {
    const form = h_flex().id(`child-input-${featureId}-${branchPathName(parentPath)}`).h(31).ml(9).px(7).gap(5).items_center()
      .child(Input.new(this.childInput).h(25).flex_1().min_w(0).px(7).items_center().rounded(5).border(1)
        .border_color(t.input).bg(t.background).text_size(10.5).text_color(t.foreground))
      .child(div().size(22).flex_none().flex().items_center().justify_center().rounded(4).cursor_pointer()
        .tooltip("Create the child worktree")
        .hover((s) => s.bg(t.raised).text_color(t.foreground))
        .on_click((_event, cx) => this.submitChild(cx))
        .child(div().text_size(9).text_color(t.accent).child(this.childBusy ? "…" : "go")))
      .child(div().size(22).flex_none().flex().items_center().justify_center().rounded(4).cursor_pointer()
        .tooltip("Cancel")
        .hover((s) => s.bg(t.raised).text_color(t.foreground))
        .on_click((_event, cx) => this.cancelChildCreation(cx))
        .child(div().text_size(12).text_color(t.dim).child("×")));
    return v_flex().gap(1)
      .child(form)
      .when(Boolean(this.childError), (el) => el.child(div().ml(16).text_size(9.5).text_color(t.blocked).child(this.childError)));
  }

  async worktreeDirectory() {
    const text = await readTextFile(`${appHome()}/settings.json`);
    const settings = text ? JSON.parse(text) : {};
    const configured = settings?.worktrees?.directory ?? "~/.herdr/worktrees";
    let directory = String(configured).replace(/\\/g, "/");
    if (directory === "~" || directory.startsWith("~/")) directory = `${normalizePath(home())}${directory.slice(1)}`;
    if (!directory.startsWith("/") && !/^[A-Za-z]:\//.test(directory)) {
      throw new Error("worktrees.directory must be absolute or start with ~/.");
    }
    return normalizePath(directory);
  }

  rootMember(checkout) {
    return { path: checkout.path, repository: repoName(checkout.repository), branch: checkout.branch ?? "detached" };
  }

  async featureRootCommand(action, ...args) {
    const previous = this.rootOperation;
    let release;
    this.rootOperation = new Promise((resolve) => { release = resolve; });
    await previous;
    try {
      const script = `${normalizePath(appHome())}/mods/feature-workspaces/feature_root.py`;
      const result = await exec("python3", [script, action, ...args], { cwd: home(), timeout: 30000 });
      if (result.code !== 0) throw new Error(result.stderr || result.stdout || "Feature directory operation failed.");
      return parseJson(result.stdout);
    } finally {
      release();
    }
  }

  openFolder(folder, name) {
    const path = normalizePath(folder);
    const paneList = panes();
    const existing = spaces().find((space) => !space.machine
      && workspacePaths(space, paneList).some((location) => isPathWithin(path, location))) ?? null;
    if (existing) run("space.select", { id: existing.id });
    else run("space.new", { name, folder: path, machine: "" });
  }

  createFeatureRoot(featureId, cx) {
    if (checking() || this.rootCreating.has(featureId)) return;
    cx.spawn(async (cx) => {
      const feature = this.state().features.find((item) => item.id === featureId);
      if (!feature || this.rootCreating.has(featureId)) return;
      if (feature.rootPath) {
        this.openFolder(feature.rootPath, feature.name);
        return;
      }
      const members = feature.worktrees.map((path) => this.worktrees.find((checkout) => checkout.path === path)).filter(Boolean);
      if (members.length === 0) {
        this.error = "Attach at least one existing worktree before creating a shared directory.";
        cx.notify();
        return;
      }
      const shortId = feature.id.split("-").at(-1);
      const rootPath = `${normalizePath(home())}/.herdr/features/${branchPathName(feature.name)}-${shortId}`;
      this.rootCreating.add(featureId);
      this.saveState(setFeatureRoot(this.state(), featureId, rootPath));
      cx.notify();
      try {
        const result = await this.featureRootCommand("create", rootPath, feature.id, feature.name, JSON.stringify(members.map((member) => this.rootMember(member))));
        if (typeof result?.rootPath !== "string") throw new Error("Could not read the feature directory result.");
        const next = setFeatureRoot(this.state(), feature.id, result.rootPath);
        this.saveState(next);
        this.openFolder(result.rootPath, feature.name);
        this.error = "";
      } catch (error) {
        const current = this.state().features.find((item) => item.id === featureId);
        if (current?.rootPath === rootPath) this.saveState(setFeatureRoot(this.state(), featureId, null));
        this.error = String(error?.message ?? error);
      } finally {
        this.rootCreating.delete(featureId);
        cx.notify();
      }
    });
  }

  refresh(cx) {
    if (checking()) return;
    if (this.loading) {
      this.refreshAgain = true;
      return;
    }
    this.loading = true;
    this.refreshAgain = false;
    const requested = this.repositories();
    cx.spawn(async (cx) => {
      const results = await Promise.all(requested.map(async (repository) => {
        try {
          const result = await exec("git", ["worktree", "list", "--porcelain"], { cwd: repository });
          if (result.code !== 0) throw new Error(result.stderr || "git worktree list failed");
          return [repository, parseWorktrees(result.stdout, repository), null];
        } catch (error) {
          return [repository, [], String(error?.message ?? error)];
        }
      }));
      const worktrees = [];
      const errors = {};
      for (const [repository, checkouts, error] of results) {
        if (!this.repositories().includes(repository)) continue;
        worktrees.push(...checkouts);
        if (error) errors[repository] = error;
      }
      this.worktrees = worktrees;
      this.errors = errors;
      this.loading = false;
      cx.notify();
      if (this.refreshAgain) this.refresh(cx);
    });
  }

  loadPullRequest(checkout, cx) {
    if (!checkout.branch || checking()) return;
    const now = Date.now();
    const cached = this.prCache.get(checkout.path);
    if (cached && now - cached.checkedAt < PR_CACHE_MS) return;
    if (cached) this.prCache.delete(checkout.path);
    if (this.prRequests.has(checkout.path)) return;

    this.prRequests.add(checkout.path);
    setBoundedCache(this.prCache, checkout.path, { kind: "loading", checkedAt: Date.now() });
    cx.spawn(async (cx) => {
      let result;
      try {
        const response = await exec("gh", ["pr", "view", "--json", GITHUB_PR_FIELDS], {
          cwd: checkout.path,
          timeout: 10000,
        });
        result = parsePullRequest(response);
      } catch {
        result = { kind: "unavailable" };
      }
      this.prRequests.delete(checkout.path);
      setBoundedCache(this.prCache, checkout.path, { ...result, checkedAt: Date.now() });
      cx.notify();
    });
  }

  openWorktree(checkout) {
    const space = spaceFor(checkout, spaces(), panes());
    if (space) run("space.select", { id: space.id });
    else run("space.new", { folder: checkout.path, machine: "" });
  }

  createFeatureDialog() {
    openOverlay({ mod: "feature-workspaces", kind: "dialog", width: 420, height: 180, props: { dialog: "create-feature" } });
  }

  toggleFeature(featureId, cx) {
    if (this.collapsedFeatures.has(featureId)) this.collapsedFeatures.delete(featureId);
    else this.collapsedFeatures.add(featureId);
    cx.notify();
  }

  toggleAddWorktree(featureId, cx) {
    this.addingTo = this.addingTo === featureId ? null : featureId;
    cx.notify();
  }

  attach(featureId, checkout, cx) {
    const feature = this.state().features.find((item) => item.id === featureId);
    if (!feature) return;
    cx.spawn(async (cx) => {
      try {
        if (feature.rootPath) {
          await this.featureRootCommand("add", feature.rootPath, feature.id, JSON.stringify(this.rootMember(checkout)));
        }
        this.saveState(attachWorktree(this.state(), featureId, checkout.path));
        this.addingTo = null;
        this.error = "";
      } catch (error) {
        this.error = String(error?.message ?? error);
      }
      cx.notify();
    });
  }

  detach(featureId, path, cx) {
    cx.stop_propagation();
    cx.spawn(async (cx) => {
      const feature = this.state().features.find((item) => item.id === featureId);
      try {
        if (feature?.rootPath) await this.featureRootCommand("remove", feature.rootPath, feature.id, path);
        this.saveState(detachWorktree(this.state(), featureId, path));
        this.error = "";
      } catch (error) {
        this.error = String(error?.message ?? error);
      }
      cx.notify();
    });
  }

  forgetFeature(featureId, cx) {
    this.saveState(removeFeature(this.state(), featureId));
    this.collapsedFeatures.delete(featureId);
    this.addingTo = null;
    cx.stop_propagation();
    cx.notify();
  }

  checkoutForAgent(agent) {
    const pane = panes().find((candidate) => candidate.pane === agent.pane);
    const path = pane?.cwd ? normalizePath(pane.cwd) : null;
    if (!path) return null;
    return this.worktrees
      .filter((checkout) => path === checkout.path || path.startsWith(`${checkout.path}/`))
      .sort((a, b) => b.path.length - a.path.length)[0] ?? null;
  }

  renderAttention(t, state) {
    const waiting = needsYouAgents(agents());
    return v_flex().flex_none().px(8).pb(8).gap(2)
      .child(h_flex().h(28).px(4).items_center().justify_between()
        .child(div().text_size(11).font_semibold().text_color(waiting.length ? t.blocked : t.dim).child("Needs you"))
        .when(waiting.length > 0, (el) => el.child(div().text_size(10).text_color(t.dim).child(String(waiting.length)))))
      .when(waiting.length === 0, (el) => el.child(div().px(4).pb(4).text_size(11).text_color(t.dim).child("No agents waiting for you.")))
      .children(waiting.map((agent) => {
        const checkout = this.checkoutForAgent(agent);
        const feature = checkout ? featureForWorktree(state, checkout.path) : null;
        const label = agent.title || agent.program?.name || agent.app || "Agent";
        return h_flex().id(`attention-${agent.address}`).h(30).px(7).gap(7).items_center().rounded(6).cursor_pointer()
          .hover((el) => el.bg(t.hover))
          .tooltip(`${agent.space_name || "workspace"}${feature ? ` · ${feature.name}` : ""}`)
          .on_click(() => run("pane.focus", { pane: agent.pane }))
          .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(label))
          .when(Boolean(feature), (el) => el.child(div().flex_none().max_w(80).truncate().text_size(10).text_color(t.dim).child(feature.name)))
          .child(div().flex_none().text_size(10).text_color(agent.status === "blocked" ? t.blocked : t.done).child(attentionLabel(agent.status)));
      }));
  }

  renderCheckout(checkout, feature, t, index, depth = 0, externalParent = null) {
    const cached = this.prCache.get(checkout.path);
    const space = spaceFor(checkout, spaces(), panes());
    const featureName = feature?.name ?? "";
    const parent = externalParent ? this.worktrees.find((item) => item.path === externalParent) : null;
    const parentLabel = parent?.branch ?? (externalParent ? shortPath(externalParent) : null);
    const tooltip = [
      tooltipFor(checkout, cached),
      featureName ? `feature: ${featureName}` : null,
      parentLabel ? `child of: ${parentLabel}` : null,
    ].filter(Boolean).join("\n");
    const branch = checkout.branch ?? "detached";
    return h_flex().id(`member-${feature?.id ?? "stale"}-${index}`).h(31).px(7).ml(9 + depth * 13).gap(6).items_center().rounded(6).cursor_pointer()
      .when(space?.active, (el) => el.bg(t.selected))
      .when(!space?.active, (el) => el.hover((s) => s.bg(t.hover)))
      .tooltip(tooltip)
      .on_hover((hovered, cx) => {
        if (hovered) this.loadPullRequest(checkout, cx);
      })
      .on_click(() => this.openWorktree(checkout))
      .when(depth > 0, (el) => el.child(div().flex_none().text_size(10).text_color(t.dim).child("↳")))
      .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(space?.active ? t.foreground : t.muted).child(branch))
      .when(Boolean(cached?.kind === "found"), (el) => el.child(div().flex_none().px(5).h(18).rounded(5).bg(t.raised).text_size(10).text_color(t.accent).cursor_pointer()
        .tooltip(tooltip)
        .on_click((_event, cx) => {
          cx.stop_propagation();
          cx.open_url(cached.url);
        })
        .child(`PR #${cached.number}`)))
      .when(Boolean(space?.status), (el) => el.child(div().flex_none().text_size(9.5).text_color(t[space.status] ?? t.dim).child(attentionLabel(space.status))))
      .when(Boolean(feature), (el) => el.child(div().id(`child-${feature.id}-${index}`).size(20).flex_none().flex().items_center().justify_center().rounded(4).cursor_pointer()
        .tooltip("Create a child branch from this worktree's committed HEAD; uncommitted changes are not copied")
        .hover((s) => s.bg(t.raised).text_color(t.foreground))
        .on_click((_event, cx) => {
          cx.stop_propagation();
          this.startChildCreation(checkout.path, feature.id, cx);
        })
        .child(div().text_size(10).text_color(t.dim).child("↳+"))))
      .child(div().id(`detach-${feature?.id ?? "stale"}-${index}`).size(20).flex_none().flex().items_center().justify_center().rounded(4).cursor_pointer()
        .tooltip("Remove from this feature only; keeps the Git worktree")
        .hover((s) => s.bg(t.raised).text_color(t.foreground))
        .on_click((_event, cx) => feature && this.detach(feature.id, checkout.path, cx))
        .child(div().text_size(12).text_color(t.dim).child("×")));
  }

  renderFeature(feature, t, state, worktreeByPath, index) {
    const expanded = !this.collapsedFeatures.has(feature.id);
    const members = orderedMembers(feature, state, worktreeByPath);
    const memberPaths = new Set(feature.worktrees);
    const candidates = this.worktrees.filter((checkout) => !memberPaths.has(checkout.path));
    const missing = members.filter(({ member }) => member.missing).length;
    const memberRows = members.flatMap(({ member, depth, externalParent }, memberIndex) => {
      const row = member.missing
        ? h_flex().id(`missing-${feature.id}-${memberIndex}`).h(31).px(7).ml(9 + depth * 13).gap(6).items_center()
          .child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(shortPath(member.path)))
          .when(Boolean(externalParent), (el) => el.child(div().flex_none().max_w(70).truncate().text_size(9).text_color(t.dim).child(`child of ${repoName(externalParent)}`)))
          .child(div().flex_none().text_size(9).text_color(t.unknown).child("missing"))
          .child(div().size(20).flex_none().flex().items_center().justify_center().rounded(4).cursor_pointer().tooltip("Detach stale path")
            .on_click((_event, cx) => this.detach(feature.id, member.path, cx)).child("×"))
        : this.renderCheckout(member, feature, t, memberIndex, depth, externalParent);
      if (this.childCreation?.featureId === feature.id && this.childCreation.parentPath === member.path) {
        return [row, this.renderChildInput(feature.id, member.path, t)];
      }
      return [row];
    });
    return v_flex().id(`feature-${feature.id}`).flex_none().gap(2)
      .child(h_flex().id(`feature-head-${feature.id}`).h(34).px(7).gap(4).items_center().rounded(7).hover((s) => s.bg(t.hover))
        .child(div().id(`feature-toggle-${feature.id}`).flex_1().min_w(0).cursor_pointer()
          .on_click((_event, cx) => this.toggleFeature(feature.id, cx))
          .child(h_flex().gap(6).items_center()
            .child(div().flex_none().text_color(t.dim).child(expanded ? "▾" : "›"))
            .child(div().flex_1().min_w(0).truncate().font_semibold().text_color(t.foreground).child(feature.name))
            .child(div().flex_none().text_size(10).text_color(t.dim).child(String(members.length)))))
        .child(div().id(`feature-root-${feature.id}`).h(22).px(5).flex_none().flex().items_center().justify_center().rounded(5).cursor_pointer()
          .tooltip(this.rootCreating.has(feature.id) ? "Creating the feature directory…" : feature.rootPath ? `Open feature directory: ${shortPath(feature.rootPath)}` : "Create a feature directory with worktree symlinks and shared context.md")
          .hover((s) => s.bg(t.raised).text_color(t.foreground))
          .on_click((_event, cx) => { cx.stop_propagation(); this.createFeatureRoot(feature.id, cx); })
          .child(div().text_size(9).text_color(feature.rootPath ? t.accent : t.dim).child(this.rootCreating.has(feature.id) ? "…" : feature.rootPath ? "open" : "root")))
        .child(div().id(`feature-add-${feature.id}`).size(22).flex_none().flex().items_center().justify_center().rounded(5).cursor_pointer()
          .tooltip("Add an existing worktree to this feature")
          .hover((s) => s.bg(t.raised).text_color(t.foreground))
          .on_click((_event, cx) => { cx.stop_propagation(); this.toggleAddWorktree(feature.id, cx); })
          .child(div().text_size(15).child("+")))
        .child(div().id(`feature-remove-${feature.id}`).size(22).flex_none().flex().items_center().justify_center().rounded(5).cursor_pointer()
          .tooltip("Forget this group; keeps worktrees and any generated feature directory")
          .hover((s) => s.bg(t.raised).text_color(t.foreground))
          .on_click((_event, cx) => this.forgetFeature(feature.id, cx))
          .child(div().text_size(12).text_color(t.dim).child("×"))))
      .when(expanded, (el) => el
        .when(Boolean(feature.rootPath), (el) => el.child(div().px(27).pb(3).truncate().text_size(9.5).text_color(t.dim).child(shortPath(feature.rootPath))))
        .when(members.length === 0, (el) => el.child(div().px(27).py(4).text_size(10.5).text_color(t.dim).child("No worktrees attached yet.")))
        .children(memberRows)
        .when(this.addingTo === feature.id, (el) => el
          .child(div().px(17).pt(5).pb(2).text_size(10).text_color(t.dim).child("Add an existing worktree"))
          .when(candidates.length === 0, (el) => el.child(div().px(17).pb(5).text_size(10.5).text_color(t.dim).child("Every registered worktree is already attached.")))
          .children(candidates.map((checkout, candidateIndex) => h_flex().id(`candidate-${feature.id}-${candidateIndex}`).h(29).px(7).ml(9).gap(6).items_center().rounded(6).cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .on_click((_event, cx) => this.attach(feature.id, checkout, cx))
            .child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.muted).child(`${repoName(checkout.repository)} · ${checkout.branch ?? "detached"}`))
            .child(div().flex_none().text_size(10).text_color(t.accent).child("add")))))
        .when(missing > 0, (el) => el.child(div().px(17).pt(3).text_size(10).text_color(t.dim).child(`${missing} stale worktree path${missing === 1 ? "" : "s"}`))));
  }

  renderDialog(t) {
    return v_flex().id("feature-dialog").size_full().p(16).gap(10).bg(t.popover).text_size(13)
      .child(div().font_semibold().text_color(t.foreground).child("New feature"))
      .child(div().text_color(t.muted).child("Group worktrees from one or more repositories."))
      .child(Input.new(this.input).h(32).px(10).items_center().rounded(6).border(1)
        .border_color(this.inputFocused ? t.accent : t.input).bg(t.background).text_color(t.foreground))
      .when(Boolean(this.error), (el) => el.child(div().text_size(11).text_color(t.blocked).child(this.error)))
      .child(div().flex_1())
      .child(h_flex().justify_end().gap(7).text_size(11).text_color(t.dim)
        .child(div().cursor_pointer().px(8).py(5).rounded(5).hover((s) => s.bg(t.hover)).on_click(() => closeOverlay(props().overlay)).child("cancel"))
        .child(div().cursor_pointer().px(8).py(5).rounded(5).bg(t.raised).text_color(t.foreground).on_click((_event, cx) => this.submitFeature(cx)).child("create")));
  }

  render() {
    const t = theme();
    if (this.isDialog) return this.renderDialog(t);

    const state = this.state();
    const worktreeByPath = new Map(this.worktrees.map((checkout) => [checkout.path, checkout]));
    const repositories = this.repositories();
    return v_flex().id("feature-workspaces").size_full().min_h(0).bg(t.chrome).text_size(13)
      .child(h_flex().h(32).pl(14).pr(9).items_center().justify_between().text_size(11.5).text_color(t.dim)
        .child("Features")
        .child(div().id("feature-create").size(25).flex_none().flex().items_center().justify_center().rounded(6).cursor_pointer()
          .tooltip("Create a cross-repository feature group")
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click(() => this.createFeatureDialog())
          .child(div().text_size(16).child("+"))))
      .when(Boolean(this.error), (el) => el.child(div().mx(10).mb(4).px(7).py(5).rounded(5).bg(t.raised).text_size(10).text_color(t.blocked).child(this.error)))
      .child(v_flex().flex_1().min_h(0).overflow_y_scrollbar().mode("always").track_scroll(this.scroll)
        .child(this.renderAttention(t, state))
        .child(v_flex().flex_none().px(8).pb(10).gap(3)
          .child(h_flex().h(26).px(4).items_center().justify_between()
            .child(div().text_size(11).font_semibold().text_color(t.dim).child("Feature groups"))
            .when(this.loading, (el) => el.child(div().text_size(10).text_color(t.dim).child("refreshing…"))))
          .when(repositories.length === 0, (el) => el.child(div().px(4).pb(5).text_size(10.5).text_color(t.dim).child("Add repositories in Projects to discover worktrees.")))
          .children(Object.entries(this.errors).map(([repository, error]) => div().px(4).pb(4).text_size(10).text_color(t.blocked).child(`${repoName(repository)}: ${error}`)))
          .when(state.features.length === 0, (el) => el.child(div().px(4).pb(6).text_size(10.5).text_color(t.dim).child("Create a feature, then attach existing worktrees from any registered repository.")))
          .children(state.features.map((feature, index) => this.renderFeature(feature, t, state, worktreeByPath, index)))));
  }
}
