import { emitKeypressEvents } from "node:readline";
import { createInterface } from "node:readline/promises";
import { realpath } from "node:fs/promises";
import {
  addFeatureRootMember, createFeatureRoot, defaultFeatureRoot, defaultFeaturesDirectory,
  removeFeatureRootMember,
} from "./feature-root.js";
import {
  createChildWorktree, currentWorkspaceDirectory, discoverRepository, ensureFeatureContextTab, ensureFeatureMemberTab,
  ensureFeatureWorkspace, focusAgent, focusHerdrTab, focusHerdrWorkspace, listHerdrAgents, listRepositoryWorktrees,
  lookupPullRequestsAsync, openWorktree, openWorktreeInWorkspace, readWorktreeHead,
  runCommand, sanitizeTerminalText, terminalLink, validateChildBranch,
} from "./commands.js";
import {
  addRepository, attachWorktree, detachWorktree, featureWorktreeRows, isPathWithin,
  needsYouAgents, normalizePath, normalizeState, parentForWorktree, removeFeature, removeRepository,
  setFeatureRoot, setFeatureWorkspaceAnchorPath, setFeatureWorkspaceId,
} from "./model.js";
import { createFeatureWithWorktrees, defaultFeatureBranch } from "./feature-creation.js";
import { boardRowIndexAtPosition, createSgrMouseParser } from "./mouse.js";
import { loadState, pluginStateDirectory, updateState } from "./store.js";

const stdin = process.stdin;
const stdout = process.stdout;
const PR_CACHE_MS = 5 * 60 * 1000;
let wakePendingInput = null;
let mouseTrackingEnabled = false;
let ignoringMouseKeypress = false;

function setMouseTracking(enabled) {
  if (mouseTrackingEnabled === enabled) return;
  mouseTrackingEnabled = enabled;
  stdout.write(enabled ? "\u001b[?1000h\u001b[?1006h" : "\u001b[?1006l\u001b[?1000l");
}

function listenForMouseInput(onMouse) {
  const parseMouseReport = createSgrMouseParser(onMouse);
  stdin.on("data", parseMouseReport);
  return () => stdin.removeListener("data", parseMouseReport);
}

function rowKey(row) {
  if (row.kind === "agent") return `agent:${row.agent.pane_id}`;
  if (row.kind === "feature") return `feature:${row.feature.id}`;
  if (row.kind === "worktree") return `worktree:${row.featureId ?? "unassigned"}:${row.worktree.path}`;
  if (row.kind === "repository") return `repo:${row.repository}`;
  return row.kind;
}

function featureIdsForWorktree(state, worktreePath) {
  return state.features.filter((feature) => feature.worktrees.includes(worktreePath)).map((feature) => feature.id);
}

function buildRows(state, snapshot, collapsed) {
  const rows = [];
  const attention = needsYouAgents(snapshot.agents);
  if (attention.length) {
    rows.push({ kind: "section", label: `needs you (${attention.length})` });
    for (const agent of attention) rows.push({ kind: "agent", agent });
  } else {
    rows.push({ kind: "section", label: "needs you (none)" });
  }

  rows.push({ kind: "section", label: `features (${state.features.length})` });
  const attached = new Set();
  for (const feature of state.features) {
    rows.push({ kind: "feature", feature });
    for (const path of feature.worktrees) attached.add(path);
    if (collapsed.has(feature.id)) continue;
    for (const { worktree, depth, externalParent } of featureWorktreeRows(feature, state, snapshot.worktrees)) {
      rows.push({ kind: "worktree", featureId: feature.id, worktree, depth, externalParent });
    }
  }

  const unassigned = snapshot.worktrees.filter((worktree) => !attached.has(worktree.path));
  rows.push({ kind: "section", label: `unassigned worktrees (${unassigned.length})` });
  const unassignedGroup = { id: "__unassigned__", worktrees: unassigned.map((worktree) => worktree.path) };
  for (const { worktree, depth, externalParent } of featureWorktreeRows(unassignedGroup, state, snapshot.worktrees)) {
    rows.push({ kind: "worktree", featureId: null, worktree, depth, externalParent });
  }

  rows.push({ kind: "section", label: `repositories (${state.repositories.length})` });
  for (const repository of state.repositories) rows.push({ kind: "repository", repository });
  return rows;
}

function render(snapshot, state, rows, selectedIndex, collapsed, prCache, message) {
  const width = Math.max(40, stdout.columns ?? 100);
  const height = Math.max(12, stdout.rows ?? 30);
  const selected = rows[selectedIndex];
  const details = renderDetails(selected, state, snapshot, prCache, width);
  const leftWidth = Math.max(26, Math.min(Math.floor(width * 0.62), width - 34));
  const listLines = [];
  for (const [index, row] of rows.entries()) {
    if (row.kind === "section") {
      listLines.push(`\u001b[36m${row.label}\u001b[0m`);
      continue;
    }
    const marker = index === selectedIndex ? "›" : " ";
    const prefix = row.kind === "worktree" ? `${"  ".repeat(Math.min(row.depth, 4))}${row.depth ? "└ " : "• "}` : "  ";
    const label = rowLabel(row, state, prCache, collapsed);
    listLines.push(truncate(`${marker}${prefix}${label}`, leftWidth - 1));
  }

  const detailLines = details.slice(0, height - 8);
  const contentLines = [];
  const visibleListCount = Math.max(1, height - 8);
  const start = Math.max(0, Math.min(selectedIndex - Math.floor(visibleListCount / 2), listLines.length - visibleListCount));
  for (let offset = 0; offset < visibleListCount; offset++) {
    const left = listLines[start + offset] ?? "";
    const right = detailLines[offset] ?? "";
    contentLines.push(`${padVisible(left, leftWidth)}  │ ${truncate(right, width - leftWidth - 4)}`);
  }

  const header = `\u001b[1mfeature workspaces\u001b[0m  ${snapshot.worktrees.length} worktrees · ${snapshot.errors.length} repo errors`;
  const help = "click select · ↑/↓ move · enter open/toggle · space collapse · a repo · u remove repo · f feature+worktree · m attach · c child · x detach · d forget · r root · o open feature space · p refresh PR/MR · R refresh · q quit";
  const footer = message ? `\u001b[33m${truncate(sanitizeTerminalText(message), width)}\u001b[0m` : truncate(help, width);
  const output = ["\u001b[2J\u001b[H", header, "─".repeat(Math.min(width, 120)), ...contentLines, "─".repeat(Math.min(width, 120)), footer];
  stdout.write(output.join("\n"));
}

function renderDetails(row, state, snapshot, prCache, width) {
  if (!row || row.kind === "section") return ["select a feature, worktree, agent, or repository"];
  if (row.kind === "agent") {
    const agent = row.agent;
    return [
      "\u001b[1mneeds you\u001b[0m",
      `status: ${sanitizeTerminalText(agent.agent_status ?? agent.status)}`,
      `agent: ${sanitizeTerminalText(agent.display_agent ?? agent.agent ?? agent.name ?? "agent")}`,
      `title: ${sanitizeTerminalText(agent.title ?? agent.terminal_title ?? "") || "(no title)"}`,
      `workspace: ${sanitizeTerminalText(agent.workspace_id ?? "")}`,
      `pane: ${sanitizeTerminalText(agent.pane_id ?? "")}`,
      "",
      "enter focuses this agent",
    ];
  }
  if (row.kind === "feature") {
    return [
      "\u001b[1mfeature\u001b[0m",
      `name: ${sanitizeTerminalText(row.feature.name)}`,
      `worktrees: ${row.feature.worktrees.length}`,
      `shared root: ${row.feature.rootPath ? shortPath(row.feature.rootPath) : "not created"}`,
      "",
      "m attach an existing worktree",
      "f create a feature with an initial worktree",
      "r create a context directory and symlink members",
      "o focus its Herdr workspace (shared context tab inside)",
    ];
  }
  if (row.kind === "repository") {
    const error = snapshot.errors.find((entry) => entry.repository === row.repository)?.message;
    return [
      "\u001b[1mrepository\u001b[0m",
      shortPath(row.repository),
      "",
      error ? `error: ${sanitizeTerminalText(error)}` : "worktree list is available",
      "u remove from repository list",
    ];
  }
  if (row.kind === "worktree") {
    const worktree = row.worktree;
    const parent = parentForWorktree(state, worktree.path);
    const featureNames = state.features.filter((feature) => feature.worktrees.includes(worktree.path)).map((feature) => feature.name);
    const pr = prCache.get(worktree.path);
    const lines = [
      "\u001b[1mworktree\u001b[0m",
      `repo: ${sanitizeTerminalText(pathName(worktree.repository) || "unknown")}`,
      `branch: ${sanitizeTerminalText(worktree.branch ?? "detached")}`,
      `path: ${shortPath(worktree.path)}`,
      `parent: ${parent ? shortPath(parent) : "none"}`,
      `features: ${featureNames.map(sanitizeTerminalText).join(", ") || "unassigned"}`,
      "",
    ];
    if (!worktree.branch) lines.push("PR/MR lookup requires a branch");
    else if (!pr || pr.kind === "loading") lines.push("checking for PR/MR and checks…");
    else if (pr.kind === "found") {
      lines.push(`PR/MR: ${terminalLink(pr.url, `#${pr.number} ${pr.title}`)}`);
      lines.push(`review: ${sanitizeTerminalText(pr.review || "not reported")}`);
      lines.push(`checks: ${sanitizeTerminalText(pr.checks || "not reported")}${pr.stale ? " (stale)" : ""}`);
      lines.push(`mergeable: ${pr.mergeable === false ? "no" : pr.mergeable === true ? "yes" : "not reported"}`);
    } else if (pr.kind === "none") lines.push("PR/MR: none found");
    else lines.push(`PR/MR unavailable: ${sanitizeTerminalText(pr.message)}`);
    lines.push("", "p refresh repo PR/MR · enter/o open · c create child · m attach to feature · x detach");
    return lines;
  }
  return [];
}

function rowLabel(row, state, prCache, collapsed) {
  if (row.kind === "agent") {
    const agent = row.agent;
    const status = agent.agent_status ?? agent.status;
    return `[${sanitizeTerminalText(status)}] ${sanitizeTerminalText(agent.name ?? agent.display_agent ?? agent.agent ?? "agent")} · ${sanitizeTerminalText(agent.title ?? "")}`;
  }
  if (row.kind === "feature") {
    const prsByUrl = new Map();
    for (const path of row.feature.worktrees) {
      const pr = prCache.get(path);
      if (pr?.kind === "found") prsByUrl.set(pr.url, pr);
    }
    const prLinks = [...prsByUrl.values()].map((pr) => terminalLink(pr.url, `↗#${pr.number}`)).join(" ");
    const label = `${collapsed.has(row.feature.id) ? "▸" : "▾"} ${sanitizeTerminalText(row.feature.name)} (${row.feature.worktrees.length})`;
    return prLinks ? `${label} ${prLinks}` : label;
  }
  if (row.kind === "worktree") {
    const worktree = row.worktree;
    const repository = pathName(worktree.repository);
    const branch = worktree.branch ?? "detached";
    const pr = prCache.get(worktree.path);
    const suffix = pr?.kind === "found" ? ` ${terminalLink(pr.url, `↗#${pr.number}`)}` : worktree.missing ? " · missing" : "";
    return `${sanitizeTerminalText(repository)}: ${sanitizeTerminalText(branch)}${suffix}`;
  }
  if (row.kind === "repository") return `${pathName(row.repository)} · ${shortPath(row.repository)}`;
  return "";
}

function truncate(value, width) {
  const plain = String(value ?? "");
  if (visibleLength(plain) <= width) return plain;

  let visible = 0;
  let linkOpen = false;
  let output = "";
  const maxVisible = Math.max(0, width - 1);
  const tokens = plain.match(/\u001b\]8;;.*?\u001b\\|\u001b\[[0-9;]*m|[\s\S]/g) ?? [];
  for (const token of tokens) {
    if (token.startsWith("\u001b]8;;")) {
      output += token;
      linkOpen = token !== "\u001b]8;;\u001b\\";
    } else if (token.startsWith("\u001b[")) output += token;
    else if (visible < maxVisible) {
      output += token;
      visible++;
    } else break;
  }
  if (linkOpen) output += "\u001b]8;;\u001b\\";
  return `${output}…`;
}

function visibleLength(value) {
  return String(value ?? "").replace(/\u001b\[[0-9;]*m/g, "").replace(/\u001b\]8;;.*?\u001b\\/g, "").length;
}

function padVisible(value, width) {
  const difference = Math.max(0, width - visibleLength(value));
  return `${value}${" ".repeat(difference)}`;
}

function pathName(value) {
  return sanitizeTerminalText(normalizePath(value).split(/[\\/]/).filter(Boolean).at(-1) ?? "");
}

function shortPath(value) {
  const normalized = normalizePath(value);
  const home = normalizePath(process.env.HOME ?? "");
  const display = home && (normalized === home || normalized.startsWith(`${home}/`))
    ? `~${normalized.slice(home.length)}`
    : normalized;
  return sanitizeTerminalText(display);
}

function refreshSnapshot(state) {
  const worktrees = [];
  const errors = [];
  for (const repository of state.repositories) {
    try { worktrees.push(...listRepositoryWorktrees(repository)); }
    catch (error) { errors.push({ repository, message: error.message }); }
  }
  let agents = [];
  try { agents = listHerdrAgents(); } catch (error) { errors.push({ repository: "Herdr agents", message: error.message }); }
  return { worktrees, errors, agents };
}

async function ask(question) {
  const restoreMouseTracking = mouseTrackingEnabled;
  setMouseTracking(false);
  if (stdin.isTTY && typeof stdin.setRawMode === "function") stdin.setRawMode(false);
  stdout.write("\u001b[?25h");
  const interfaceHandle = createInterface({ input: stdin, output: stdout });
  try { return await interfaceHandle.question(question); }
  finally {
    interfaceHandle.close();
    if (stdin.isTTY && typeof stdin.setRawMode === "function") stdin.setRawMode(true);
    stdin.resume();
    if (restoreMouseTracking) setMouseTracking(true);
  }
}

async function choose(question, choices, label) {
  if (!choices.length) return null;
  stdout.write(`\n${question}\n`);
  choices.forEach((choice, index) => stdout.write(`  ${index + 1}. ${label(choice)}\n`));
  const answer = await ask("select number (blank cancels): ");
  if (!answer.trim()) return null;
  const index = Number(answer.trim()) - 1;
  if (!Number.isInteger(index) || index < 0 || index >= choices.length) throw new Error("Choose one of the listed numbers.");
  return choices[index];
}

function selectedFeature(row, state) {
  if (row?.kind === "feature") return state.features.find((feature) => feature.id === row.feature.id) ?? null;
  if (row?.kind === "worktree" && row.featureId) return state.features.find((feature) => feature.id === row.featureId) ?? null;
  return null;
}

function selectedWorktree(row, snapshot) {
  return row?.kind === "worktree" ? snapshot.worktrees.find((item) => item.path === row.worktree.path) ?? row.worktree : null;
}

async function runAction(action) {
  const result = action();
  return result && typeof result.then === "function" ? result : result;
}

export async function runBoard() {
  if (!stdin.isTTY || !stdout.isTTY || typeof stdin.setRawMode !== "function") {
    stdout.write("Feature workspaces is an interactive Herdr terminal pane.\n");
    return;
  }

  const stateDirectory = pluginStateDirectory();
  let state = await loadState(stateDirectory);
  let snapshot = refreshSnapshot(state);
  let rows = [];
  let selectedIndex = 0;
  let message = "";
  let dirty = true;
  let done = false;
  const collapsed = new Set();
  const prCache = new Map();
  const prLookupRequests = new Map();
  const prLookupController = new AbortController();

  const refresh = async () => {
    state = normalizeState(await loadState(stateDirectory));
    snapshot = refreshSnapshot(state);
    rows = buildRows(state, snapshot, collapsed);
    selectedIndex = Math.max(0, Math.min(selectedIndex, rows.length - 1));
    autoLookupPullRequests();
    dirty = true;
  };

  const save = async (next) => {
    state = await updateState(() => next, stateDirectory);
  };

  function featureMembers(feature) {
    return snapshot.worktrees.filter((worktree) => feature.worktrees.includes(worktree.path) && !worktree.missing);
  }

  function featureWorkspaceAnchor(feature, members = featureMembers(feature)) {
    const firstMember = members[0];
    if (!firstMember) throw new Error("This feature has no available worktrees to anchor its Herdr workspace.");
    const path = feature.workspaceAnchorPath ?? firstMember.path;
    const worktree = snapshot.worktrees.find((item) => item.path === path)
      ?? members.find((item) => item.path === path);
    if (!worktree) throw new Error(`The feature workspace anchor is unavailable: ${path}`);
    return { path, repository: worktree.repository };
  }

  function openFeatureMember(feature, worktree, options = {}) {
    const anchor = featureWorkspaceAnchor(feature);
    if (worktree.path === anchor.path) {
      return options.focus ? focusHerdrWorkspace(feature.workspaceId) : feature.workspaceId;
    }
    if (normalizePath(worktree.repository) === normalizePath(anchor.repository)) {
      return openWorktreeInWorkspace(worktree, feature.workspaceId, options);
    }
    const tabId = ensureFeatureMemberTab(feature.workspaceId, worktree);
    return options.focus ? focusHerdrTab(tabId) : tabId;
  }

  async function ensureSharedFeatureWorkspace(feature, members = featureMembers(feature)) {
    const anchor = featureWorkspaceAnchor(feature, members);
    const workspaceId = ensureFeatureWorkspace(feature, anchor.path, anchor.repository);
    if (feature.workspaceId !== workspaceId || feature.workspaceAnchorPath !== anchor.path) {
      state = await updateState((current) => setFeatureWorkspaceAnchorPath(
        setFeatureWorkspaceId(current, feature.id, workspaceId), feature.id, anchor.path,
      ), stateDirectory);
    }
    for (const worktree of members) openFeatureMember({ ...feature, workspaceId, workspaceAnchorPath: anchor.path }, worktree);
    ensureFeatureContextTab(feature, workspaceId);
    return workspaceId;
  }

  async function openSharedFeatureWorkspace(feature) {
    const workspaceId = await ensureSharedFeatureWorkspace(feature);
    return focusHerdrWorkspace(workspaceId);
  }

  async function addRepo() {
    const contextPath = currentWorkspaceDirectory();
    const input = await ask(`repository directory [${contextPath}]: `);
    const chosen = input.trim() || contextPath;
    const repository = normalizePath(await realpath(discoverRepository(chosen)));
    if (state.repositories.includes(repository)) throw new Error("That repository is already registered.");
    state = await updateState((current) => addRepository(current, repository), stateDirectory);
    await refresh();
    message = `registered ${repository}`;
  }

  async function unregisterRepo(row) {
    if (row?.kind !== "repository") throw new Error("Select a repository row to remove it.");
    const answer = await ask(`remove ${row.repository} from the repository list? Git worktrees and feature data stay untouched [y/N]: `);
    if (!/^y(es)?$/i.test(answer.trim())) return;
    state = await updateState((current) => removeRepository(current, row.repository), stateDirectory);
    await refresh();
    message = `removed ${row.repository} from the repository list; Git worktrees were not changed`;
  }

  async function currentRepositoryContext() {
    let contextPath = currentWorkspaceDirectory();
    try { contextPath = normalizePath(await realpath(contextPath)); } catch {}
    let repository = "";
    try { repository = normalizePath(await realpath(discoverRepository(contextPath))); } catch {}
    if (repository && !state.repositories.includes(repository)) {
      state = await updateState((current) => addRepository(current, repository), stateDirectory);
    }
    snapshot = refreshSnapshot(state);
    return { contextPath, repository };
  }

  async function selectFeatureRepositories(context) {
    let choices = state.repositories.filter((repository) => snapshot.worktrees.some((worktree) => worktree.repository === repository));
    if (choices.length === 0) {
      const directory = await ask(`repository directory to register [${context.contextPath}]: `);
      const repository = normalizePath(await realpath(discoverRepository(directory.trim() || context.contextPath)));
      state = await updateState((current) => addRepository(current, repository), stateDirectory);
      snapshot = refreshSnapshot(state);
      choices = state.repositories.filter((item) => snapshot.worktrees.some((worktree) => worktree.repository === item));
      if (choices.length === 0) {
        const error = snapshot.errors.find((item) => item.repository === repository);
        throw new Error(error?.message ?? "No worktrees were found for that repository.");
      }
    }

    choices.sort((left, right) => left === context.repository ? -1 : right === context.repository ? 1 : 0);
    const labelRepository = (repository) => `${pathName(repository)} · ${shortPath(repository)}`;
    const first = await choose("select a repository for this feature", choices, labelRepository);
    if (!first) return null;
    const selected = [first];
    while (selected.length < choices.length) {
      const answer = await ask("include another repository? [y/N]: ");
      if (!/^y(es)?$/i.test(answer.trim())) break;
      const remaining = choices.filter((repository) => !selected.includes(repository));
      const next = await choose("select another repository", remaining, labelRepository);
      if (!next) break;
      selected.push(next);
    }
    return selected;
  }

  async function selectFeatureParent(repository, context) {
    const candidates = snapshot.worktrees.filter((worktree) => worktree.repository === repository);
    if (candidates.length === 0) {
      const error = snapshot.errors.find((item) => item.repository === repository);
      throw new Error(error?.message ?? `No worktrees are available for ${repository}.`);
    }
    if (repository === context.repository) {
      const active = candidates
        .filter((worktree) => isPathWithin(worktree.path, context.contextPath))
        .sort((left, right) => right.path.length - left.path.length)[0];
      if (active) return active;
    }
    if (candidates.length === 1) return candidates[0];
    return choose(`base worktree in ${pathName(repository)}?`, candidates, (item) => `${item.branch ?? "detached"} · ${shortPath(item.path)}`);
  }

  async function newFeature() {
    const name = (await ask("feature name: ")).trim();
    if (!name) throw new Error("Enter a feature name.");
    const context = await currentRepositoryContext();
    const repositories = await selectFeatureRepositories(context);
    if (!repositories) return;
    const parents = [];
    for (const repository of repositories) {
      const parent = await selectFeatureParent(repository, context);
      if (!parent) return;
      parents.push(parent);
    }

    const defaultBranch = defaultFeatureBranch(name);
    const branchInput = await ask(`branch in each repo [${defaultBranch}]: `);
    const branch = branchInput.trim() || defaultBranch;
    for (const parent of parents) {
      validateChildBranch({ parent, branch });
      readWorktreeHead({ parent });
    }

    const latest = normalizeState(await loadState(stateDirectory));
    message = `creating ${branch} in ${parents.length} repos...`;
    dirty = true;
    render(snapshot, state, rows, selectedIndex, collapsed, prCache, message);
    const created = createFeatureWithWorktrees({
      state: latest,
      name,
      branch,
      parents,
      worktrees: snapshot.worktrees,
    });
    const parentLinks = Object.fromEntries(created.created.map(({ parent, worktree }) => [worktree.path, parent.path]));
    state = await updateState((current) => ({
      ...current,
      repositories: [...new Set([...current.repositories, ...repositories])],
      features: current.features.some((feature) => feature.id === created.feature.id)
        ? current.features
        : [...current.features, created.feature],
      worktreeParents: { ...current.worktreeParents, ...parentLinks },
    }), stateDirectory);

    let sharedSpaceStatus = "";
    if (repositories.length > 1) {
      try {
        const rootPath = defaultFeatureRoot(defaultFeaturesDirectory(), created.feature);
        const members = created.created.map(({ parent, worktree }) => ({ ...worktree, repository: parent.repository }));
        await createFeatureRoot({
          rootPath,
          featureId: created.feature.id,
          name: created.feature.name,
          members: members.map((worktree) => ({ path: worktree.path, repository: pathName(worktree.repository), branch: worktree.branch })),
          featuresDirectory: defaultFeaturesDirectory(),
        });
        state = await updateState((current) => setFeatureRoot(current, created.feature.id, rootPath), stateDirectory);
        const feature = state.features.find((item) => item.id === created.feature.id);
        await ensureSharedFeatureWorkspace(feature, members);
        sharedSpaceStatus = `; shared space ready (press o to focus)`;
      } catch (error) {
        sharedSpaceStatus = `; shared space setup failed: ${error.message}`;
      }
    }

    await refresh();
    if (created.failed) {
      message = `created feature in ${created.created.length}/${parents.length} repos; ${pathName(created.failed.parent.repository)} failed: ${created.failed.error.message}${sharedSpaceStatus}`;
    } else {
      message = `created feature ${created.feature.name} in ${repositories.map(pathName).join(", ")}${sharedSpaceStatus}`;
    }
  }

  async function attachMember(row) {
    const feature = selectedFeature(row, state)
      ?? await choose("attach to which feature?", state.features, (item) => item.name);
    if (!feature) throw new Error("Create or select a feature first.");
    const choices = snapshot.worktrees.filter((worktree) => !feature.worktrees.includes(worktree.path));
    const worktree = row?.kind === "worktree" && !feature.worktrees.includes(row.worktree.path)
      ? row.worktree
      : await choose("attach which worktree?", choices, (item) => `${pathName(item.repository)} · ${item.branch ?? "detached"} · ${shortPath(item.path)}`);
    if (!worktree) return;
    const latest = normalizeState(await loadState(stateDirectory));
    const updated = attachWorktree(latest, feature.id, worktree.path);
    if (feature.rootPath) {
      try {
        await addFeatureRootMember({
          rootPath: feature.rootPath,
          featureId: feature.id,
          member: { path: worktree.path, repository: pathName(worktree.repository), branch: worktree.branch },
          featuresDirectory: defaultFeaturesDirectory(),
        });
        if (feature.workspaceId) openFeatureMember(feature, worktree);
      } catch (error) {
        message = `attached; feature space not updated: ${error.message}`;
      }
    }
    await save(updated);
    await refresh();
    if (!message) message = `attached ${worktree.branch ?? worktree.path} to ${feature.name}`;
  }

  async function detachMember(row) {
    const worktree = selectedWorktree(row, snapshot);
    const feature = selectedFeature(row, state);
    if (!worktree || !feature) throw new Error("Select a worktree inside a feature to detach it.");
    if (feature.rootPath) {
      try {
        await removeFeatureRootMember({
          rootPath: feature.rootPath,
          featureId: feature.id,
          worktreePath: worktree.path,
          featuresDirectory: defaultFeaturesDirectory(),
        });
      } catch (error) {
        message = `membership removed; feature symlink left unchanged: ${error.message}`;
      }
    }
    const latest = normalizeState(await loadState(stateDirectory));
    await save(detachWorktree(latest, feature.id, worktree.path));
    await refresh();
    if (!message) message = `detached ${worktree.branch ?? worktree.path}`;
  }

  async function forgetFeature(row) {
    const feature = row?.kind === "feature" ? row.feature : null;
    if (!feature) throw new Error("Select a feature to forget.");
    const answer = await ask(`forget ${feature.name} metadata only? its directory and links stay in place [y/N]: `);
    if (!/^y(es)?$/i.test(answer.trim())) return;
    const latest = normalizeState(await loadState(stateDirectory));
    await save(removeFeature(latest, feature.id));
    await refresh();
    message = `forgot ${feature.name}; no worktrees or directories were removed`;
  }

  async function createChild(row) {
    const parent = selectedWorktree(row, snapshot);
    if (!parent || parent.missing) throw new Error("Select an existing worktree first.");
    const branch = await ask(`child branch from ${parent.branch ?? "detached HEAD"}: `);
    if (!branch.trim()) return;
    const existingFeatures = featureIdsForWorktree(state, parent.path);
    let targetFeature = null;
    if (existingFeatures.length === 1) targetFeature = state.features.find((feature) => feature.id === existingFeatures[0]);
    else if (existingFeatures.length > 1) {
      targetFeature = await choose("add the child to which feature?", state.features.filter((feature) => existingFeatures.includes(feature.id)), (item) => item.name);
    }
    const child = createChildWorktree({ parent, branch, worktrees: snapshot.worktrees });
    const allWorktrees = [...snapshot.worktrees, child];
    const latest = normalizeState(await loadState(stateDirectory));
    const withParent = setWorktreeParent(latest, child.path, parent.path, allWorktrees);
    if (!withParent) throw new Error("Created the checkout, but could not record its same-repository parent link.");
    const next = targetFeature ? attachWorktree(withParent, targetFeature.id, child.path) : withParent;
    await save(next);
    if (targetFeature?.rootPath) {
      try {
        await addFeatureRootMember({
          rootPath: targetFeature.rootPath,
          featureId: targetFeature.id,
          member: { path: child.path, repository: pathName(child.repository), branch: child.branch },
          featuresDirectory: defaultFeaturesDirectory(),
        });
        if (targetFeature.workspaceId) openFeatureMember(targetFeature, child);
      } catch (error) {
        message = `child created; feature space not updated: ${error.message}`;
      }
    }
    await refresh();
    if (!message) message = `created ${child.branch} from ${parent.branch ?? "HEAD"}`;
  }

  async function createRoot(row) {
    const feature = selectedFeature(row, state);
    if (!feature) throw new Error("Select a feature first.");
    if (feature.rootPath) {
      const answer = await ask(`open existing feature root ${feature.rootPath}? [Y/n]: `);
      if (!/^n(o)?$/i.test(answer.trim())) await openSharedFeatureWorkspace(feature);
      return;
    }
    const defaultRoot = defaultFeatureRoot(defaultFeaturesDirectory(), feature);
    const answer = await ask(`feature directory [${defaultRoot}]: `);
    const rootPath = normalizePath(answer.trim() || defaultRoot);
    const members = snapshot.worktrees.filter((worktree) => feature.worktrees.includes(worktree.path));
    const result = await createFeatureRoot({
      rootPath,
      featureId: feature.id,
      name: feature.name,
      members: members.map((worktree) => ({ path: worktree.path, repository: pathName(worktree.repository), branch: worktree.branch })),
      featuresDirectory: defaultFeaturesDirectory(),
    });
    state = await updateState((current) => setFeatureRoot(current, feature.id, result.rootPath), stateDirectory);
    const updatedFeature = state.features.find((item) => item.id === feature.id);
    try {
      await ensureSharedFeatureWorkspace(updatedFeature, members);
      message = `created ${result.rootPath}; press o to focus the Herdr workspace`;
    } catch (error) {
      message = `created ${result.rootPath}; shared workspace setup failed: ${error.message}`;
    }
    await refresh();
  }

  function lookupRepositoryPullRequests(repository, force = false) {
    const checkouts = snapshot.worktrees.filter((worktree) => worktree.repository === repository && worktree.branch && !worktree.missing);
    if (!checkouts.length || prLookupRequests.has(repository)) return false;
    const needsRefresh = force || checkouts.some((worktree) => {
      const cached = prCache.get(worktree.path);
      return !cached || Date.now() - cached.loadedAt >= PR_CACHE_MS;
    });
    if (!needsRefresh) return false;

    for (const worktree of checkouts) prCache.set(worktree.path, { kind: "loading", loadedAt: Date.now() });
    dirty = true;
    const request = lookupPullRequestsAsync(checkouts, { signal: prLookupController.signal });
    prLookupRequests.set(repository, request);
    request.then((results) => {
      if (done || prLookupRequests.get(repository) !== request) return;
      for (const worktree of checkouts) {
        const result = results.get(worktree.path) ?? { kind: "unavailable", message: "No PR/MR lookup result was returned." };
        prCache.set(worktree.path, { ...result, loadedAt: Date.now() });
      }
      dirty = true;
      wakeBoard();
    }).catch((error) => {
      if (done || prLookupRequests.get(repository) !== request) return;
      for (const worktree of checkouts) {
        prCache.set(worktree.path, {
          kind: "unavailable",
          message: String(error?.message ?? error),
          loadedAt: Date.now(),
        });
      }
      dirty = true;
      wakeBoard();
    }).finally(() => {
      if (prLookupRequests.get(repository) === request) prLookupRequests.delete(repository);
    });
    return true;
  }

  function autoLookupPullRequests() {
    const repositories = [...new Set(snapshot.worktrees
      .filter((worktree) => worktree.branch && !worktree.missing)
      .map((worktree) => worktree.repository))];
    for (const repository of repositories) lookupRepositoryPullRequests(repository);
  }

  async function showPullRequest(row) {
    const worktree = selectedWorktree(row, snapshot);
    if (!worktree || worktree.missing || !worktree.branch) throw new Error("Select a branch worktree to look up a PR/MR.");
    if (prLookupRequests.has(worktree.repository)) {
      message = "PR/MR lookup is already in progress for this repository";
      return;
    }
    message = lookupRepositoryPullRequests(worktree.repository, true) ? "refreshing PR/MR details" : "PR/MR details are already up to date";
  }

  async function activate(row) {
    if (row?.kind === "agent") return focusAgent(row.agent);
    if (row?.kind === "worktree" && !row.worktree.missing) {
      const feature = selectedFeature(row, state);
      if (feature?.workspaceId) return openFeatureMember(feature, row.worktree, { focus: true });
      return openWorktree(row.worktree);
    }
    if (row?.kind === "feature") {
      collapsed.has(row.feature.id) ? collapsed.delete(row.feature.id) : collapsed.add(row.feature.id);
      return;
    }
    if (row?.kind === "repository") {
      return;
    }
  }

  const removeMouseListener = listenForMouseInput((mouse) => {
    if (mouse.action === "press" && mouse.button === 0) {
      wakePendingInput?.({ text: "", key: { name: "mouse" }, mouse });
    }
  });

  try {
    emitKeypressEvents(stdin);
    stdin.setRawMode(true);
    stdin.resume();
    stdout.write("\u001b[?25l");
    setMouseTracking(true);
    await refresh();
    while (!done) {
      if (dirty) {
        render(snapshot, state, rows, selectedIndex, collapsed, prCache, message);
        dirty = false;
      }
      const { text, key, mouse } = await nextKey();
      message = "";
      const selected = rows[selectedIndex];
      try {
        if (mouse) {
          const width = Math.max(40, stdout.columns ?? 100);
          const height = Math.max(12, stdout.rows ?? 30);
          const clickedIndex = boardRowIndexAtPosition({
            x: mouse.x, y: mouse.y, rows, selectedIndex, width, height,
          });
          if (clickedIndex !== null) selectedIndex = clickedIndex;
        }
        else if (key.ctrl && key.name === "c" || key.name === "escape" || text === "q") done = true;
        else if (key.name === "up") selectedIndex = Math.max(0, selectedIndex - 1);
        else if (key.name === "down") selectedIndex = Math.min(rows.length - 1, selectedIndex + 1);
        else if (key.name === "pageup") selectedIndex = Math.max(0, selectedIndex - 10);
        else if (key.name === "pagedown") selectedIndex = Math.min(rows.length - 1, selectedIndex + 10);
        else if (key.name === "return") await runAction(() => activate(selected));
        else if (text === "R") await refresh();
        else if (text === "a") await addRepo();
        else if (text === "u") await unregisterRepo(selected);
        else if (text === "f") await newFeature();
        else if (text === "m") await attachMember(selected);
        else if (text === "x") await detachMember(selected);
        else if (text === "d") await forgetFeature(selected);
        else if (text === "c") await createChild(selected);
        else if (text === "r") await createRoot(selected);
        else if (text === "o") {
          if (selected?.kind === "feature") {
            if (!selected.feature.rootPath) throw new Error("Create a shared feature directory first.");
            await openSharedFeatureWorkspace(selected.feature);
          } else await activate(selected);
        }
        else if (text === "p") await showPullRequest(selected);
        else if (text === " ") {
          if (selected?.kind === "feature") collapsed.has(selected.feature.id) ? collapsed.delete(selected.feature.id) : collapsed.add(selected.feature.id);
        }
      } catch (error) {
        message = error.message || String(error);
      }
      if (!done) {
        rows = buildRows(state, snapshot, collapsed);
        const preserveSelection = Boolean(mouse) || !["up", "down", "pageup", "pagedown"].includes(key.name);
        const currentKey = preserveSelection
          ? rowKey(mouse ? rows[selectedIndex] : selected)
          : null;
        const nextIndex = currentKey ? rows.findIndex((row) => rowKey(row) === currentKey) : -1;
        if (nextIndex >= 0) selectedIndex = nextIndex;
        selectedIndex = Math.max(0, Math.min(selectedIndex, rows.length - 1));
        dirty = true;
      }
    }
  } finally {
    prLookupController.abort();
    setMouseTracking(false);
    removeMouseListener();
    stdout.write("\u001b[0m\u001b[?25h\n");
    if (stdin.isTTY && typeof stdin.setRawMode === "function") stdin.setRawMode(false);
  }
}

function wakeBoard() {
  wakePendingInput?.();
}

function isMouseKeypress(text, key) {
  const sequence = String(key?.sequence ?? "");
  if (!ignoringMouseKeypress && !sequence.startsWith("\u001b[<")) return false;
  if (sequence.startsWith("\u001b[<")) ignoringMouseKeypress = !/[Mm]$/.test(sequence);
  else if (text === "M" || text === "m") ignoringMouseKeypress = false;
  return true;
}

function nextKey() {
  return new Promise((resolve) => {
    const onKeypress = (text, key) => {
      if (isMouseKeypress(text, key)) return;
      stdin.removeListener("keypress", onKeypress);
      if (wakePendingInput === wake) wakePendingInput = null;
      resolve({ text: text ?? "", key: key ?? {} });
    };
    const wake = (input = { text: "", key: { name: "redraw" } }) => {
      stdin.removeListener("keypress", onKeypress);
      if (wakePendingInput === wake) wakePendingInput = null;
      resolve(input);
    };
    wakePendingInput = wake;
    stdin.on("keypress", onKeypress);
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runBoard().catch((error) => {
    stdout.write(`\nfeature workspaces: ${sanitizeTerminalText(error.message)}\n`);
    process.exitCode = 1;
  });
}
