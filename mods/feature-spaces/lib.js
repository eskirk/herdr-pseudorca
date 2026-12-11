import {
  appHome, exec, focused, hc, home, notify, panes, readTextFile, run, setShared, shared, spaces, terminals, window, writeTextFile,
} from "herdr";
import {
  aggregatePullRequestStatus, applyDragDrop, applyFeatureReorder, attentionForSpaces, basename,
  candidateSiblingRepoPaths, cleanAgentSummaryText, collectDueReminders, computeFeatureBasePlan, computeHerdrMoveIndex,
  computeHerdrMovePlan, computeSpaceSelection, createFolderId, descendantIds, encodePiSessionDirName,
  fallbackPullRequestRefs, featureSpaceLayoutFlags, featureTree, findWorktreeMatch, folderDescendantSpaceIds, forkFocusedPiSession,
  formatActivityAge, formatReminderBadge, formatReminderDetail, isPiTerminal, joinPath, latestActivityForSpaces,
  matchPendingSpaceParent, matchRemoteForRepo, matchRepositoryForPullRequest, newSpaceAgentArgs, normalizeFollowUpEntry,
  normalizeFollowUpMap, normalizePath, otherSpacesTree, parseGitRemoteRepo, parseGitRemotes, parsePiArgvFlags,
  parsePullRequestDetails, parsePullRequestReference, parseReminderDuration, pathKey, primaryWorktreeIndex,
  pullRequestUpstreamConfig, reparentOnDelete, resolveParentLabel, shouldCheckBranchPR, slug, spaceTree,
  summarizeFollowUps, summarizeSpaceAgents, trackActivity, wouldIntroduceCycle,
} from "./model.js";

export {
  aggregatePullRequestStatus, applyDragDrop, applyFeatureReorder, attentionForSpaces, basename,
  candidateSiblingRepoPaths, cleanAgentSummaryText, collectDueReminders, computeFeatureBasePlan, computeHerdrMoveIndex,
  computeHerdrMovePlan, computeSpaceSelection, createFolderId, descendantIds, encodePiSessionDirName,
  fallbackPullRequestRefs, featureSpaceLayoutFlags, featureTree, findWorktreeMatch, folderDescendantSpaceIds, forkFocusedPiSession,
  formatActivityAge, formatReminderBadge, formatReminderDetail, isPiTerminal, joinPath, latestActivityForSpaces,
  matchPendingSpaceParent, matchRemoteForRepo, matchRepositoryForPullRequest, newSpaceAgentArgs, normalizeFollowUpEntry,
  normalizeFollowUpMap, normalizePath, otherSpacesTree, parseGitRemoteRepo, parseGitRemotes, parsePiArgvFlags,
  parsePullRequestDetails, parsePullRequestReference, parseReminderDuration, pathKey, primaryWorktreeIndex,
  pullRequestUpstreamConfig, reparentOnDelete, resolveParentLabel, shouldCheckBranchPR, slug, spaceTree,
  summarizeFollowUps, summarizeSpaceAgents, trackActivity, wouldIntroduceCycle,
};

export const PREFERENCES_KEY = "feature-spaces.preferences";
export const PENDING_SPACE_PARENT_KEY = "feature-spaces.pending-space-parent";
export const CLEAR_SELECTION_KEY = "feature-spaces.clear-selection-seq";

export function signalClearSelection() {
  const prev = Number(shared(CLEAR_SELECTION_KEY) ?? 0);
  setShared(CLEAR_SELECTION_KEY, prev + 1);
}
export const FEATURE_COLORS = [
  { name: "Blue", value: "#5b9dff" },
  { name: "Purple", value: "#ad82ff" },
  { name: "Teal", value: "#42c9b5" },
  { name: "Green", value: "#75c978" },
  { name: "Yellow", value: "#e7bc50" },
  { name: "Orange", value: "#ef9455" },
  { name: "Red", value: "#ee7777" },
  { name: "Pink", value: "#e78bc2" },
];

export function preferences() {
  const value = shared(PREFERENCES_KEY);
  const state = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const rawFolders = Array.isArray(state.spaceFolders) ? state.spaceFolders : [];
  const spaceFolders = rawFolders
    .filter((folder) => folder && typeof folder === "object" && typeof folder.id === "string" && folder.id.trim())
    .map((folder) => ({ id: folder.id, name: String(folder.name ?? "").trim() || "Folder" }));
  return {
    pinnedFeatures: Array.isArray(state.pinnedFeatures) ? state.pinnedFeatures : [],
    pinnedSpaces: Array.isArray(state.pinnedSpaces) ? state.pinnedSpaces : [],
    pinnedFolders: Array.isArray(state.pinnedFolders) ? state.pinnedFolders : [],
    featureParents: state.featureParents && typeof state.featureParents === "object" ? state.featureParents : {},
    featureOrder: Array.isArray(state.featureOrder) ? state.featureOrder : [],
    spaceParents: state.spaceParents && typeof state.spaceParents === "object" ? state.spaceParents : {},
    spaceFolders,
    spaceOrder: Array.isArray(state.spaceOrder) ? state.spaceOrder : [],
    featureIssues: state.featureIssues && typeof state.featureIssues === "object" ? state.featureIssues : {},
    featureColors: state.featureColors && typeof state.featureColors === "object" ? state.featureColors : {},
    spaceColors: state.spaceColors && typeof state.spaceColors === "object" ? state.spaceColors : {},
    folderColors: state.folderColors && typeof state.folderColors === "object" ? state.folderColors : {},
    featureFollowUps: normalizeFollowUpMap(state.featureFollowUps),
    spaceFollowUps: normalizeFollowUpMap(state.spaceFollowUps),
  };
}

export function savePreferences(next) {
  setShared(PREFERENCES_KEY, next);
}

function followUpKey(targetType) {
  return targetType === "feature" ? "featureFollowUps" : "spaceFollowUps";
}

export function setNeedsInput(targetType, idOrIds, needsInput) {
  const ids = [...new Set((Array.isArray(idOrIds) ? idOrIds : [idOrIds]).filter(Boolean))];
  if (!ids.length) return;
  const current = preferences();
  const key = followUpKey(targetType);
  const nextMap = { ...current[key] };
  for (const id of ids) {
    const existing = nextMap[id] ?? { needsInput: false, remindAt: null, note: "", notifiedAt: null };
    const updated = normalizeFollowUpEntry({ ...existing, needsInput: Boolean(needsInput) });
    if (updated) nextMap[id] = updated;
    else delete nextMap[id];
  }
  savePreferences({ ...current, [key]: nextMap });
}

export function setReminder(targetType, targetId, { remindAt = null, note } = {}) {
  if (!targetId) return;
  const current = preferences();
  const key = followUpKey(targetType);
  const nextMap = { ...current[key] };
  const existing = nextMap[targetId] ?? { needsInput: false, remindAt: null, note: "", notifiedAt: null };
  const nextNote = note !== undefined ? String(note ?? "").trim() : existing.note;
  const updated = normalizeFollowUpEntry({
    ...existing,
    remindAt,
    note: remindAt ? nextNote : (existing.needsInput ? nextNote : ""),
    notifiedAt: null,
  });
  if (updated) nextMap[targetId] = updated;
  else delete nextMap[targetId];
  savePreferences({ ...current, [key]: nextMap });
}

export function clearFollowUp(targetType, targetId, { clearNeedsInput = false, clearReminder = false } = {}) {
  if (!targetId) return;
  const current = preferences();
  const key = followUpKey(targetType);
  const existing = current[key][targetId];
  if (!existing) return;
  const nextMap = { ...current[key] };
  const updated = normalizeFollowUpEntry({
    ...existing,
    needsInput: clearNeedsInput ? false : existing.needsInput,
    remindAt: clearReminder ? null : existing.remindAt,
    notifiedAt: clearReminder ? null : existing.notifiedAt,
    note: (clearNeedsInput || !existing.needsInput) && (clearReminder || !existing.remindAt) ? "" : existing.note,
  });
  if (updated) nextMap[targetId] = updated;
  else delete nextMap[targetId];
  savePreferences({ ...current, [key]: nextMap });
}

export function createSpaceFolder(rawName, { initialSpaceId = null, initialSpaceIds = null, parentId = null } = {}) {
  const name = String(rawName ?? "").trim();
  if (!name) throw new Error("enter a folder name");
  const current = preferences();
  if (current.spaceFolders.some((folder) => folder.name.toLowerCase() === name.toLowerCase())) {
    throw new Error(`a folder named “${name}” already exists`);
  }
  const folder = { id: createFolderId(name, current.spaceFolders), name };
  const spaceParents = { ...current.spaceParents };
  if (parentId && !wouldIntroduceCycle(spaceParents, folder.id, parentId)) {
    spaceParents[folder.id] = parentId;
  }
  const spaceOrder = [...current.spaceOrder];
  const ids = [...new Set([
    ...(Array.isArray(initialSpaceIds) ? initialSpaceIds : []),
    ...(initialSpaceId ? [initialSpaceId] : []),
  ].filter(Boolean))];
  if (ids.length) {
    const idSet = new Set(ids);
    // keep spaces nested under another selected space instead of flattening them
    const topIds = ids.filter((id) => {
      let cursor = spaceParents[id] ?? null;
      const seen = new Set([id]);
      while (cursor) {
        if (idSet.has(cursor)) return false;
        if (seen.has(cursor)) break;
        seen.add(cursor);
        cursor = spaceParents[cursor] ?? null;
      }
      return true;
    });
    const firstId = topIds[0] ?? ids[0];
    const existingParent = spaceParents[firstId] ?? null;
    if (!parentId && existingParent && topIds.every((id) => (spaceParents[id] ?? null) === existingParent) && !wouldIntroduceCycle(spaceParents, folder.id, existingParent)) {
      spaceParents[folder.id] = existingParent;
    }
    for (const id of topIds) spaceParents[id] = folder.id;
    const pinnedSpaces = current.pinnedSpaces.filter((id) => !topIds.includes(id));
    const at = spaceOrder.indexOf(firstId);
    if (at >= 0) spaceOrder.splice(at, 0, folder.id);
    else spaceOrder.unshift(folder.id);
    savePreferences({
      ...current,
      spaceFolders: [...current.spaceFolders, folder],
      spaceParents,
      spaceOrder,
      pinnedSpaces,
    });
    return folder;
  }
  spaceOrder.unshift(folder.id);
  savePreferences({
    ...current,
    spaceFolders: [...current.spaceFolders, folder],
    spaceParents,
    spaceOrder,
  });
  return folder;
}

export function setSpaceColors(spaceIds, color) {
  const ids = [...new Set((spaceIds ?? []).filter(Boolean))];
  if (!ids.length) return;
  const current = preferences();
  const spaceColors = { ...current.spaceColors };
  for (const id of ids) {
    if (color) spaceColors[id] = color;
    else delete spaceColors[id];
  }
  savePreferences({ ...current, spaceColors });
}

export function setSpacesPinned(spaceIds, pinned) {
  const ids = [...new Set((spaceIds ?? []).filter(Boolean))];
  if (!ids.length) return;
  const current = preferences();
  const next = new Set(current.pinnedSpaces);
  for (const id of ids) {
    if (pinned) next.add(id);
    else next.delete(id);
  }
  savePreferences({ ...current, pinnedSpaces: [...next] });
}

export function moveSpacesToParent(spaceIds, parentId) {
  const ids = [...new Set((spaceIds ?? []).filter(Boolean))];
  if (!ids.length) return 0;
  const current = preferences();
  const spaceParents = { ...current.spaceParents };
  const idSet = new Set(ids);
  let moved = 0;
  for (const id of ids) {
    // skip spaces whose ancestor is also being moved so relative nesting stays intact
    let cursor = spaceParents[id] ?? null;
    let ancestorSelected = false;
    const seen = new Set([id]);
    while (cursor) {
      if (idSet.has(cursor)) { ancestorSelected = true; break; }
      if (seen.has(cursor)) break;
      seen.add(cursor);
      cursor = spaceParents[cursor] ?? null;
    }
    if (ancestorSelected) continue;
    if (parentId && wouldIntroduceCycle(spaceParents, id, parentId)) continue;
    if (parentId) spaceParents[id] = parentId;
    else delete spaceParents[id];
    moved += 1;
  }
  const pinnedSpaces = parentId
    ? current.pinnedSpaces.filter((id) => !idSet.has(id))
    : current.pinnedSpaces;
  savePreferences({ ...current, spaceParents, pinnedSpaces });
  return moved;
}

export function renameSpaceFolder(folderId, rawName) {
  const name = String(rawName ?? "").trim();
  if (!name) throw new Error("enter a folder name");
  const current = preferences();
  if (current.spaceFolders.some((folder) => folder.id !== folderId && folder.name.toLowerCase() === name.toLowerCase())) {
    throw new Error(`a folder named “${name}” already exists`);
  }
  savePreferences({
    ...current,
    spaceFolders: current.spaceFolders.map((folder) => folder.id === folderId ? { ...folder, name } : folder),
  });
  return name;
}

export function deleteSpaceFolder(folderId) {
  const current = preferences();
  const folderColors = { ...current.folderColors };
  delete folderColors[folderId];
  savePreferences({
    ...current,
    spaceFolders: current.spaceFolders.filter((folder) => folder.id !== folderId),
    spaceParents: reparentOnDelete(current.spaceParents, folderId),
    spaceOrder: current.spaceOrder.filter((id) => id !== folderId),
    pinnedFolders: current.pinnedFolders.filter((id) => id !== folderId),
    folderColors,
  });
}

export function recordPendingSpaceParent({ parentId, folder, name, existingIds }) {
  if (!parentId) return;
  setShared(PENDING_SPACE_PARENT_KEY, {
    parentId,
    folder: pathKey(folder),
    name: String(name ?? "").trim(),
    existingIds: [...(existingIds ?? [])],
    createdAt: Date.now(),
  });
}

export function consumePendingSpaceParent(currentSpaces) {
  const pending = shared(PENDING_SPACE_PARENT_KEY);
  const match = matchPendingSpaceParent(pending, currentSpaces);
  if (!match) return null;
  setShared(PENDING_SPACE_PARENT_KEY, null);
  if (match.expired || !match.spaceId) return null;
  const current = preferences();
  if (wouldIntroduceCycle(current.spaceParents, match.spaceId, match.parentId)) return null;
  savePreferences({
    ...current,
    spaceParents: { ...current.spaceParents, [match.spaceId]: match.parentId },
  });
  return match;
}

export async function renameFeature(statePath, featureId, nextName) {
  const name = String(nextName ?? "").trim();
  if (!name) throw new Error("enter a feature name");
  await updateRegistry(statePath, (state) => {
    if (state.features.some((feature) => feature.id !== featureId && String(feature.name).toLowerCase() === name.toLowerCase())) {
      throw new Error(`a feature named “${name}” already exists`);
    }
    return {
      ...state,
      features: state.features.map((feature) => feature.id === featureId ? { ...feature, name } : feature),
    };
  });
  return name;
}

export function statePathFrom(options = {}) {
  return normalizePath(options.statePath) || joinPath(home(), ".local/state/herdr/plugins/herdr.feature-workspaces/feature-workspaces.json");
}

export function normalizeRegistry(value) {
  const state = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  if (Number(state.version ?? 0) > 1) throw new Error(`feature state version ${state.version} is newer than this mod`);
  return {
    ...state,
    version: 1,
    repositories: [...new Set((Array.isArray(state.repositories) ? state.repositories : [])
      .filter((item) => typeof item === "string" && item.trim()).map(normalizePath))],
    features: (Array.isArray(state.features) ? state.features : []).filter((item) => item && typeof item === "object"),
    worktreeParents: state.worktreeParents && typeof state.worktreeParents === "object" && !Array.isArray(state.worktreeParents)
      ? state.worktreeParents : {},
    agentStatuses: state.agentStatuses && typeof state.agentStatuses === "object" && !Array.isArray(state.agentStatuses)
      ? state.agentStatuses : {},
  };
}

export async function readRegistry(path) {
  const text = await readTextFile(path);
  let value = null;
  try { value = text ? JSON.parse(text) : null; }
  catch (error) { throw new Error(`could not parse feature state: ${error.message}`); }
  return { raw: text, state: normalizeRegistry(value) };
}

export async function updateRegistry(path, transform) {
  let lastError;
  for (let attempt = 0; attempt < 4; attempt++) {
    const { raw, state } = await readRegistry(path);
    const next = normalizeRegistry(await transform(state));
    const directory = path.slice(0, path.lastIndexOf("/")) || ".";
    const madeDirectory = await exec("mkdir", ["-p", directory]);
    if (madeDirectory.code !== 0) throw new Error(madeDirectory.stderr.trim() || "could not create the feature state directory");
    try {
      await writeTextFile(path, `${JSON.stringify(next, null, 2)}\n`, raw);
      return next;
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`feature state changed while saving; reload and retry${lastError ? ` (${lastError.message})` : ""}`);
}

export async function runGit(cwd, args, timeout) {
  const result = await exec("git", args, { cwd, ...(timeout === undefined ? {} : { timeout }) });
  if (result.code !== 0) throw new Error((result.stderr || result.stdout || "git command failed").trim());
  return String(result.stdout ?? "").trim();
}

export function parseWorktrees(text, repository) {
  return String(text ?? "").split(/\n\s*\n+/).flatMap((block) => {
    const lines = block.split(/\r?\n/);
    const worktreeLine = lines.find((line) => line.startsWith("worktree "));
    const path = worktreeLine?.slice("worktree ".length).trim();
    if (!path || lines.includes("bare")) return [];
    const branch = lines.find((line) => line.startsWith("branch "))?.slice("branch ".length).replace(/^refs\/heads\//, "") ?? null;
    return [{
      path: normalizePath(path),
      repository: normalizePath(repository),
      branch,
      detached: lines.includes("detached"),
      prunable: lines.some((line) => line === "prunable" || line.startsWith("prunable ")),
    }];
  });
}

export async function listRepositoryWorktrees(repository) {
  const text = await runGit(repository, ["worktree", "list", "--porcelain"]);
  return parseWorktrees(text, repository).filter((item) => !item.prunable);
}

export async function listRepositoryRemotes(repository) {
  const result = await exec("git", ["remote", "-v"], { cwd: repository });
  if (result.code !== 0) return [];
  return parseGitRemotes(result.stdout);
}

export async function discoverRepository(directory) {
  const topResult = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: directory });
  let root = normalizePath(topResult.stdout);
  if (topResult.code !== 0) {
    const bareResult = await exec("git", ["rev-parse", "--is-bare-repository"], { cwd: directory });
    if (bareResult.code !== 0 || bareResult.stdout.trim() !== "true") {
      throw new Error(topResult.stderr.trim() || "choose a directory inside a Git repository");
    }
    root = normalizePath(directory);
  }
  const text = await runGit(root, ["worktree", "list", "--porcelain"]);
  const worktrees = parseWorktrees(text, root);
  const main = worktrees.find((item) => !item.prunable);
  if (!main) throw new Error("this repository has no usable checkout; create an initial worktree first");
  return { repository: main.path, worktrees: await listRepositoryWorktrees(main.path) };
}

export function defaultFeatureBranch(name) {
  return `feature/${slug(name).replace(/\.+/g, "-").replace(/^-+|-+$/g, "") || "feature"}`;
}

export function createFeatureId(name, state) {
  const safeName = slug(name);
  let id;
  do {
    id = `feature-${safeName}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  } while (state.features.some((feature) => feature.id === id));
  return id;
}

export async function worktreesDirectory(options = {}) {
  if (options.worktreesDirectory) return expandHome(options.worktreesDirectory);
  const text = await readTextFile(`${appHome()}/settings.json`);
  let configured = "~/.herdr/worktrees";
  try { configured = JSON.parse(text ?? "{}").worktrees?.directory ?? configured; }
  catch (error) { throw new Error(`could not read worktree settings: ${error.message}`); }
  return expandHome(configured);
}

function expandHome(value) {
  const path = String(value ?? "").trim().replace(/\\/g, "/");
  if (path === "~") return normalizePath(home());
  if (path.startsWith("~/")) return joinPath(home(), path.slice(2));
  if (!path.startsWith("/") && !/^[A-Za-z]:\//.test(path)) {
    throw new Error("worktrees.directory must be an absolute path or start with ~/.");
  }
  return normalizePath(path);
}

export async function validateBranch(parent, branch) {
  const valid = await exec("git", ["check-ref-format", "--branch", branch], { cwd: parent.path });
  if (valid.code !== 0) throw new Error(valid.stderr.trim() || `invalid branch name: ${branch}`);
  const existing = await exec("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: parent.path });
  if (existing.code === 0) throw new Error(`branch ${branch} already exists in ${parent.repository}`);
  if (existing.code !== 1) throw new Error(existing.stderr.trim() || `could not check branch ${branch}`);
  await runGit(parent.path, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
}

async function addWorktreeFromCommit(parent, branch, commit, worktreeDirectoryPath, repositoryFolder) {
  const directory = joinPath(worktreeDirectoryPath, slug(repositoryFolder || basename(parent.repository)));
  const path = joinPath(directory, slug(branch));
  const madeDirectory = await exec("mkdir", ["-p", directory]);
  if (madeDirectory.code !== 0) throw new Error(madeDirectory.stderr.trim() || `could not create ${directory}`);
  await runGit(parent.path, ["worktree", "add", "-b", branch, path, commit], 600_000);
  const realPath = await exec("realpath", [path]);
  if (realPath.code === 0) return { path: normalizePath(realPath.stdout), repository: parent.repository, branch };
  const refreshed = await listRepositoryWorktrees(parent.repository);
  const created = refreshed.find((worktree) => worktree.branch === branch);
  if (!created) throw new Error(`created ${branch}, but could not resolve its worktree path`);
  return created;
}

export async function createChildWorktree(parent, branch, worktreeDirectoryPath, repositoryFolder = basename(parent.repository)) {
  await validateBranch(parent, branch);
  return addWorktreeFromCommit(parent, branch, "HEAD", worktreeDirectoryPath, repositoryFolder);
}

export async function resolveGitHubIssue(reference, cwd) {
  const input = String(reference ?? "").trim();
  const normalizedReference = /^#\d+$/.test(input) ? input.slice(1) : input;
  const result = await exec("gh", ["issue", "view", normalizedReference, "--json", "number,title,url"], { cwd, timeout: 60_000 });
  if (result.code !== 0) throw new Error(result.stderr.trim() || `could not resolve issue ${reference}`);
  let issue;
  try { issue = JSON.parse(result.stdout ?? "{}"); }
  catch { throw new Error("GitHub returned invalid issue data"); }
  const number = Number(issue.number);
  let url;
  try { url = new URL(issue.url); }
  catch { throw new Error("GitHub returned an invalid issue URL"); }
  if (!Number.isSafeInteger(number) || number < 1 || url.protocol !== "https:") {
    throw new Error("GitHub returned an invalid issue reference");
  }
  return { number, title: String(issue.title ?? "").trim(), url: url.href };
}

export async function resolveRepositoryForPullRequest({
  reference,
  repositories = [],
  selectedRepositoryPath = null,
  extraDirs = [],
}) {
  const parsed = parsePullRequestReference(reference);
  if (!parsed) throw new Error("enter a GitHub PR URL, owner/repo#123, or PR number");

  const withRemotes = await Promise.all((repositories ?? []).map(async (repo) => {
    if (Array.isArray(repo.remotes)) return repo;
    try {
      return { ...repo, remotes: await listRepositoryRemotes(repo.path) };
    } catch {
      return { ...repo, remotes: [] };
    }
  }));

  if (parsed.repo) {
    const matched = matchRepositoryForPullRequest(parsed, withRemotes);
    if (matched) {
      return { repository: matched.repository, remote: matched.remote, parsed, autoDiscovered: false };
    }
    // check sibling directories of registered repos and open spaces in case the repo isn't registered yet
    const knownPaths = withRemotes.map((repo) => repo.path);
    const candidates = candidateSiblingRepoPaths(parsed.repo, knownPaths, extraDirs);
    for (const candidate of candidates) {
      const exists = await exec("test", ["-d", candidate]);
      if (exists.code !== 0) continue;
      let discovered;
      try { discovered = await discoverRepository(candidate); } catch { continue; }
      const remotes = await listRepositoryRemotes(discovered.repository);
      const remote = matchRemoteForRepo(remotes, parsed.repo, parsed.host);
      if (!remote) continue;
      return {
        repository: { path: discovered.repository, worktrees: discovered.worktrees, remotes, error: "" },
        remote,
        parsed,
        autoDiscovered: true,
      };
    }
    throw new Error(`no local repository found for ${parsed.repo} — click “+ register” to add your local clone`);
  }

  const usable = withRemotes.filter((repo) => !repo.error && repo.worktrees?.length > 0);
  const selected = withRemotes.find((repo) => pathKey(repo.path) === pathKey(selectedRepositoryPath))
    ?? (usable.length === 1 ? usable[0] : null);
  if (!selected) throw new Error("select a repository below, or paste a full PR URL / owner/repo#123");
  if (selected.error || !selected.worktrees?.length) throw new Error("the selected repository has no usable worktrees");
  return { repository: selected, remote: null, parsed, autoDiscovered: false };
}

export async function createWorktreeFromPR(parent, reference, branchOverride, worktreeDirectoryPath, repositoryFolder, options = {}) {
  const input = String(reference ?? "").trim();
  const parsed = parsePullRequestReference(input);
  const normalizedReference = parsed?.normalized ?? (/^#?\d+$/.test(input) ? input.replace(/^#/, "") : input);
  const viewArgs = parsed?.kind === "shorthand"
    ? ["pr", "view", String(parsed.number), "--repo", parsed.repo, "--json", "number,title,url,headRefName,isCrossRepository"]
    : ["pr", "view", normalizedReference, "--json", "number,title,url,headRefName,isCrossRepository"];
  const result = await exec("gh", viewArgs, { cwd: parent.path, timeout: 60_000 });
  if (result.code !== 0) throw new Error(result.stderr.trim() || `could not resolve pull request ${reference}`);
  let pullRequest;
  try { pullRequest = JSON.parse(result.stdout ?? "{}"); }
  catch { throw new Error("GitHub returned invalid pull request data"); }
  const number = Number(pullRequest.number);
  const headRefName = String(pullRequest.headRefName ?? "").trim();
  const isCrossRepository = Boolean(pullRequest.isCrossRepository);
  if (!Number.isSafeInteger(number) || number < 1 || !headRefName) throw new Error("GitHub returned an invalid pull request");

  const pullUrl = new URL(pullRequest.url);
  const segments = pullUrl.pathname.split("/").filter(Boolean);
  const pullIndex = segments.lastIndexOf("pull");
  const pullRepo = pullIndex >= 2 ? `${segments[pullIndex - 2]}/${segments[pullIndex - 1]}` : "";
  const pullHost = pullUrl.hostname.toLowerCase();
  if (!pullRepo) throw new Error("GitHub returned an invalid pull request URL");

  const localRemotes = await listRepositoryRemotes(parent.path);
  let matchedRemote = matchRemoteForRepo(localRemotes, pullRepo, pullHost)?.name ?? "";
  if (!matchedRemote) {
    const repoResult = await exec("gh", ["repo", "view", "--json", "nameWithOwner"], { cwd: parent.path, timeout: 60_000 });
    if (repoResult.code !== 0) throw new Error(repoResult.stderr.trim() || "could not identify the selected GitHub repository");
    let selectedRepo;
    try { selectedRepo = JSON.parse(repoResult.stdout ?? "{}").nameWithOwner; }
    catch { throw new Error("GitHub returned invalid repository data"); }
    if (String(selectedRepo).toLowerCase() !== pullRepo.toLowerCase()) {
      throw new Error(`pull request #${number} belongs to ${pullRepo}, not ${selectedRepo}`);
    }
  }

  const remotes = (await runGit(parent.path, ["remote"])).split(/\r?\n/).filter(Boolean);
  const preferredRemote = String(options.preferredRemote ?? "").trim();
  const remote = (matchedRemote && remotes.includes(matchedRemote) ? matchedRemote : "")
    || (preferredRemote && remotes.includes(preferredRemote) ? preferredRemote : "")
    || (remotes.includes("origin") ? "origin" : remotes[0]);
  if (!remote) throw new Error("the selected repository has no Git remote for fetching pull requests");
  const temporaryRef = `refs/feature-spaces/pulls/${number}-${Date.now().toString(36)}`;
  const fetched = await exec("git", ["fetch", remote, `+pull/${number}/head:${temporaryRef}`], { cwd: parent.path, timeout: 600_000 });
  if (fetched.code !== 0) throw new Error(fetched.stderr.trim() || `could not fetch pull request #${number}`);
  let commit;
  try { commit = await runGit(parent.path, ["rev-parse", `${temporaryRef}^{commit}`]); }
  finally { await exec("git", ["update-ref", "-d", temporaryRef], { cwd: parent.path }); }
  const requestedBranch = String(branchOverride ?? "").trim();
  let branch = requestedBranch || `pr/${number}-${slug(headRefName)}`;
  if (!requestedBranch) {
    const base = branch;
    let suffix = 2;
    for (;;) {
      const existing = await exec("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: parent.path });
      if (existing.code === 1) break;
      if (existing.code !== 0) throw new Error(existing.stderr.trim() || `could not check branch ${branch}`);
      branch = `${base}-${suffix++}`;
    }
  }
  await validateBranch(parent, branch);
  const worktree = await addWorktreeFromCommit(parent, branch, commit, worktreeDirectoryPath, repositoryFolder);
  // wire upstream tracking to the pull request ref so gh pr view, sidebar badges, and git pull work
  const upstream = pullRequestUpstreamConfig({ remote, number, branch, headRefName, isCrossRepository });
  if (upstream) {
    await exec("git", ["config", `branch.${branch}.remote`, upstream.remote], { cwd: worktree.path });
    await exec("git", ["config", `branch.${branch}.merge`, upstream.merge], { cwd: worktree.path });
  }
  return {
    ...worktree,
    pullRequest: { number, title: String(pullRequest.title ?? "").trim(), url: pullUrl.href, headRefName, repo: pullRepo, isCrossRepository },
  };
}

export async function inspectWorktree(path) {
  const requested = pathKey(path);
  if (!requested) return null;
  const rootResult = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: requested });
  if (rootResult.code !== 0) return null;
  const root = normalizePath(rootResult.stdout);
  const listing = await runGit(root, ["worktree", "list", "--porcelain"]);
  const worktrees = parseWorktrees(listing, root);
  const index = worktrees.findIndex((item) => pathKey(item.path) === pathKey(root));
  if (index < 0) return null;
  return {
    path: root,
    repository: worktrees[0]?.path ?? root,
    branch: worktrees[index].branch,
    primary: index === 0,
  };
}

export async function checkWorktreeClean(worktree) {
  const result = await exec("git", ["status", "--porcelain", "--untracked-files=normal"], { cwd: worktree.path });
  if (result.code !== 0) throw new Error(result.stderr.trim() || `could not inspect ${worktree.path}`);
  if (String(result.stdout ?? "").trim()) throw new Error(`${worktree.path} has uncommitted or untracked changes`);
}

export async function removeWorktree(worktree) {
  if (worktree.primary) throw new Error(`cannot remove the primary worktree ${worktree.path}`);
  await checkWorktreeClean(worktree);
  const result = await exec("git", ["worktree", "remove", worktree.path], { cwd: worktree.repository, timeout: 600_000 });
  if (result.code !== 0) throw new Error(result.stderr.trim() || `could not remove worktree ${worktree.path}`);
}

export function defaultFeatureRoot(featuresDirectory, feature) {
  const suffix = String(feature.id).slice(-8).replace(/[^a-zA-Z0-9-]/g, "-");
  return joinPath(featuresDirectory, `${slug(feature.name)}-${suffix || "feature"}`);
}

function contextText(name) {
  return [
    `# ${name}`,
    "",
    "## shared context",
    "",
    "Add research, decisions, and planning notes shared by this feature's repositories.",
    "",
    "Each repository is available in a sibling directory. Git changes stay in that repository's worktree.",
    "",
  ].join("\n");
}

export async function createFeatureRoot({ rootPath, feature, members, featuresDirectory }) {
  const identities = await Promise.all((members ?? []).map((member) =>
    runGit(member.path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).then(pathKey),
  ));
  if (new Set(identities).size < 2) throw new Error("shared context is only available for features with multiple repositories");
  const root = normalizePath(rootPath);
  const base = normalizePath(featuresDirectory);
  if (!root.startsWith(`${base}/`) || root.slice(base.length + 1).includes("/")) {
    throw new Error("the shared context directory must be a new child of the configured feature directory");
  }
  const directory = await exec("mkdir", ["-p", base]);
  if (directory.code !== 0) throw new Error(directory.stderr.trim() || `could not create ${base}`);
  const realBaseResult = await exec("realpath", [base]);
  if (realBaseResult.code !== 0) throw new Error(realBaseResult.stderr.trim() || `could not resolve ${base}`);
  const realBase = normalizePath(realBaseResult.stdout);
  const created = await exec("mkdir", [root]);
  if (created.code !== 0) throw new Error(created.stderr.trim() || `could not create ${root}`);
  const realRootResult = await exec("realpath", [root]);
  if (realRootResult.code !== 0) {
    await exec("rmdir", [root]);
    throw new Error(realRootResult.stderr.trim() || `could not resolve ${root}`);
  }
  const realRoot = normalizePath(realRootResult.stdout);
  const realParent = realRoot.slice(0, realRoot.lastIndexOf("/")) || "/";
  if (realParent !== realBase) {
    await exec("rmdir", [root]);
    throw new Error("the shared context directory must resolve to a direct child of the feature directory");
  }
  const links = [];
  const used = new Set(["context.md", ".herdr-feature-workspaces.json"]);
  try {
    for (const member of members) {
      const targetResult = await exec("realpath", [member.path]);
      if (targetResult.code !== 0) throw new Error(targetResult.stderr.trim() || `could not resolve ${member.path}`);
      const target = normalizePath(targetResult.stdout);
      const isDirectory = await exec("test", ["-d", target]);
      if (isDirectory.code !== 0) throw new Error(`worktree path is not a directory: ${target}`);
      const prefix = slug(`${basename(member.repository)}-${member.branch ?? basename(member.path)}`);
      let alias = prefix;
      let suffix = 2;
      while (used.has(alias)) alias = `${prefix}-${suffix++}`;
      used.add(alias);
      const linkPath = joinPath(root, alias);
      const link = await exec("ln", ["-s", target, linkPath]);
      if (link.code !== 0) throw new Error(link.stderr.trim() || `could not link ${target}`);
      links.push({ name: alias, target });
    }
    await writeTextFile(joinPath(root, "context.md"), contextText(feature.name), null);
    await writeTextFile(joinPath(root, ".herdr-feature-workspaces.json"), `${JSON.stringify({
      marker: "herdr-feature-workspaces/v1",
      featureId: feature.id,
      links,
    }, null, 2)}\n`, null);
    return root;
  } catch (error) {
    for (const link of links) await exec("rm", ["-f", joinPath(root, link.name)]).catch(() => {});
    await exec("rm", ["-f", joinPath(root, "context.md"), joinPath(root, ".herdr-feature-workspaces.json")]).catch(() => {});
    await exec("rmdir", [root]).catch(() => {});
    throw error;
  }
}

export async function ensureFeatureContext(feature, options = {}) {
  if (feature.rootPath) return normalizePath(feature.rootPath);
  if (!Array.isArray(feature.worktrees) || !feature.worktrees.length) throw new Error("this feature has no worktrees yet");
  const statePath = statePathFrom(options);
  const { state } = await readRegistry(statePath);
  const latest = state.features.find((item) => item.id === feature.id);
  if (!latest) throw new Error("this feature was removed; reload the feature list");
  const identities = await Promise.all(latest.worktrees.map((path) =>
    runGit(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).then(pathKey),
  ));
  if (new Set(identities).size < 2) throw new Error("shared context is only available for features with multiple repositories");
  if (latest.rootPath) return normalizePath(latest.rootPath);
  const featuresDirectory = normalizePath(options.featuresDirectory) || joinPath(home(), ".herdr/features");
  const rootPath = defaultFeatureRoot(featuresDirectory, latest);
  const members = await Promise.all(latest.worktrees.map(async (path) => {
    const parts = normalizePath(path).split("/").filter(Boolean);
    const branch = await runGit(path, ["branch", "--show-current"]).catch(() => basename(path));
    return { path, repository: parts.at(-2) ?? basename(path), branch: branch || basename(path) };
  }));
  await createFeatureRoot({ rootPath, feature: latest, members, featuresDirectory });
  await updateRegistry(statePath, (current) => ({
    ...current,
    features: current.features.map((item) => item.id === latest.id ? { ...item, rootPath } : item),
  }));
  return rootPath;
}

const PR_FIELDS = "number,title,url,state,isDraft,reviewDecision,headRefName,statusCheckRollup";

export async function resolvePullRequestFallbackRefs(path) {
  const cwd = normalizePath(path);
  if (!cwd) return [];
  const branchResult = await exec("git", ["branch", "--show-current"], { cwd, timeout: 5_000 }).catch(() => ({ code: 1, stdout: "" }));
  const branch = branchResult.code === 0 ? String(branchResult.stdout ?? "").trim() : "";
  if (!branch) return [];
  const mergeResult = await exec("git", ["config", "--get", `branch.${branch}.merge`], { cwd, timeout: 5_000 }).catch(() => ({ code: 1, stdout: "" }));
  const upstreamMerge = mergeResult.code === 0 ? String(mergeResult.stdout ?? "").trim() : "";
  return fallbackPullRequestRefs(branch, upstreamMerge);
}

export async function fetchPullRequestForPath(path) {
  const cwd = normalizePath(path);
  if (!cwd) return { kind: "none", pr: null };
  const query = async (ref = null) => {
    const args = ref ? ["pr", "view", ref, "--json", PR_FIELDS] : ["pr", "view", "--json", PR_FIELDS];
    const result = await exec("gh", args, { cwd, timeout: 15_000 });
    if (result.code === 0) {
      let data;
      try { data = JSON.parse(result.stdout ?? "{}"); }
      catch { return { kind: "unavailable", pr: null, error: "invalid PR JSON" }; }
      const pr = parsePullRequestDetails(data);
      return pr ? { kind: "found", pr } : { kind: "unavailable", pr: null, error: "invalid PR metadata" };
    }
    const stderr = String(result.stderr ?? "").trim();
    if (/no pull requests? found/i.test(stderr)) return { kind: "none", pr: null };
    return { kind: "unavailable", pr: null, error: stderr || "PR lookup unavailable" };
  };
  try {
    const direct = await query();
    if (direct.kind !== "none") return direct;
    // retry via upstream tracking ref or pr/<number>-* branch prefix when local name differs from PR head branch
    const fallbackRefs = await resolvePullRequestFallbackRefs(cwd);
    for (const ref of fallbackRefs) {
      const attempt = await query(ref);
      if (attempt.kind === "found") return attempt;
    }
    return direct;
  } catch (error) {
    return { kind: "unavailable", pr: null, error: String(error?.message ?? error) };
  }
}

export async function forkPiSessionInHerdr({ direction = "right" } = {}) {
  try {
    const shellResult = await exec("/bin/sh", ["-c", 'printf %s "${SHELL:-}"']).catch(() => ({ code: 1, stdout: "" }));
    const result = await forkFocusedPiSession({
      direction,
      focusedState: focused(),
      allPanes: panes(),
      allSpaces: spaces(),
      allTerminals: terminals(),
      homeDir: home(),
      platform: window()?.platform ?? "macos",
      shell: shellResult.code === 0 ? String(shellResult.stdout ?? "").trim() : "",
      getTerminalDetail: async (address) => {
        const response = await hc(["get", address, "--json"]);
        if (response.code !== 0) return null;
        try { return JSON.parse(response.stdout ?? "{}"); } catch { return null; }
      },
      fileExists: async (file) => (await exec("test", ["-f", file])).code === 0,
      listSessionFiles: async (directory) => {
        const response = await exec("/bin/sh", ["-c", 'ls -1t "$1"/*.jsonl 2>/dev/null || true', "sh", directory]);
        return response.code === 0 ? String(response.stdout ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean) : [];
      },
      readSessionHead: async (file) => {
        const response = await exec("head", ["-n", "40", file]);
        return response.code === 0 ? String(response.stdout ?? "") : "";
      },
      runCommand: run,
    });
    notify({
      title: "Forked Pi session",
      body: `Opened in a split pane from ${basename(result.sessionFile)}.`,
      level: "success",
    });
    return result;
  } catch (error) {
    notify({
      title: "Could not fork Pi session",
      body: String(error?.message ?? error),
      level: "warning",
    });
    return null;
  }
}
