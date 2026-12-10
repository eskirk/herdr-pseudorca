export const STATE_KEY = "feature-workspaces.state.v1";
export const REPOSITORIES_KEY = "projects.repositories";

export function normalizePath(value) {
  return String(value ?? "").replace(/\\/g, "/").replace(/\/+$/, "") || "/";
}

export function isPathWithin(root, path) {
  const normalizedRoot = normalizePath(root);
  const normalizedPath = normalizePath(path);
  return normalizedRoot === "/"
    ? normalizedPath.startsWith("/")
    : normalizedPath === normalizedRoot || normalizedPath.startsWith(`${normalizedRoot}/`);
}

export function parseWorktrees(text, repository) {
  return String(text ?? "")
    .split(/\n\n+/)
    .map((block) => {
      const lines = block.split("\n");
      const path = lines.find((line) => line.startsWith("worktree "))?.slice(9);
      if (!path?.trim() || lines.some((line) => line === "bare" || line.startsWith("prunable"))) return null;
      const branch = lines.find((line) => line.startsWith("branch "))?.slice(7).replace(/^refs\/heads\//, "") ?? null;
      return { path: normalizePath(path), repository: normalizePath(repository), branch, main: false };
    })
    .filter(Boolean)
    .map((worktree, index) => ({ ...worktree, main: index === 0 }));
}

function repoName(path) {
  return normalizePath(path).split("/").at(-1) || path;
}

export function branchPathName(branch) {
  const normalized = branch.normalize("NFC");
  const name = normalized.replace(/[^\p{L}\p{M}\p{N}._-]+/gu, "-").replace(/^-+|-+$/g, "");
  if (name) return name;
  let hash = 2166136261;
  for (const char of normalized) hash = Math.imul(hash ^ char.codePointAt(0), 16777619);
  return `branch-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

export async function createChildWorktree({ parent, branch, worktrees, execCommand, getWorktreeDirectory }) {
  const valid = await execCommand("git", ["check-ref-format", "--branch", branch], { cwd: parent.path });
  if (valid.code !== 0) throw new Error(valid.stderr || "That is not a valid Git branch name.");
  const existing = await execCommand("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: parent.path });
  if (existing.code === 0) throw new Error(`Branch ${branch} already exists in this repository.`);

  let hasWorktrunk = false;
  try {
    const version = await execCommand("wt", ["--version"], { cwd: parent.path, timeout: 5000 });
    hasWorktrunk = version.code === 0;
  } catch {}

  if (hasWorktrunk) {
    const result = await execCommand("wt", ["switch", "--create", branch, "--base", "@", "--no-cd", "--format=json"], {
      cwd: parent.path,
      timeout: 600000,
    });
    if (result.code !== 0) throw new Error(result.stderr || "Worktrunk could not create the child worktree.");
    let worktrunkResult = {};
    try { worktrunkResult = JSON.parse(result.stdout ?? "{}"); } catch {}
    let path = null;
    try {
      const listed = await execCommand("git", ["worktree", "list", "--porcelain"], { cwd: parent.path });
      if (listed.code === 0) path = parseWorktrees(listed.stdout, parent.repository).find((checkout) => checkout.branch === branch)?.path ?? null;
    } catch {}
    const reportedPath = typeof worktrunkResult.path === "string" ? worktrunkResult.path : null;
    if (!path && reportedPath && (reportedPath.startsWith("/") || /^[A-Za-z]:[\\/]/.test(reportedPath))) path = normalizePath(reportedPath);
    if (!path) throw new Error("Worktrunk created the branch but did not report its worktree path.");
    return { path, repository: parent.repository, branch, main: false };
  }

  const directory = normalizePath(await getWorktreeDirectory());
  const primary = worktrees.find((checkout) => checkout.repository === parent.repository && checkout.main);
  const path = `${directory}/${repoName(primary?.path ?? parent.repository)}/${branchPathName(branch)}`;
  const result = await execCommand("git", ["worktree", "add", "-b", branch, path, "HEAD"], {
    cwd: parent.path,
    timeout: 600000,
  });
  if (result.code !== 0) throw new Error(result.stderr || "git worktree add failed.");
  const listed = await execCommand("git", ["worktree", "list", "--porcelain"], { cwd: parent.path });
  const createdPath = listed.code === 0
    ? parseWorktrees(listed.stdout, parent.repository).find((checkout) => checkout.branch === branch)?.path
    : null;
  return { path: createdPath ?? path, repository: parent.repository, branch, main: false };
}

export function normalizeState(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { version: 1, features: [], worktreeParents: {} };

  const seen = new Set();
  const features = Array.isArray(value.features) ? value.features.flatMap((feature) => {
    if (!feature || typeof feature !== "object" || typeof feature.id !== "string" || typeof feature.name !== "string") return [];
    const id = feature.id.trim();
    const name = feature.name.trim();
    if (!id || !name || seen.has(id)) return [];
    seen.add(id);
    const worktrees = Array.isArray(feature.worktrees)
      ? [...new Set(feature.worktrees.filter((path) => typeof path === "string" && path.trim()).map(normalizePath))]
      : [];
    const rootPath = typeof feature.rootPath === "string" && feature.rootPath.trim() ? normalizePath(feature.rootPath) : null;
    return [{ id, name, worktrees, rootPath }];
  }) : [];

  const worktreeParents = {};
  if (value.worktreeParents && typeof value.worktreeParents === "object" && !Array.isArray(value.worktreeParents)) {
    for (const [childPath, parentPath] of Object.entries(value.worktreeParents)) {
      if (typeof childPath === "string" && childPath.trim() && typeof parentPath === "string" && parentPath.trim()) {
        worktreeParents[normalizePath(childPath)] = normalizePath(parentPath);
      }
    }
  }

  return { version: 1, features, worktreeParents };
}

function slug(value) {
  return value.normalize("NFC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "") || "feature";
}

export function createFeature(state, name, suffix = Date.now().toString(36)) {
  const cleanName = String(name ?? "").trim();
  if (!cleanName) return null;
  const current = normalizeState(state);
  const base = `feature-${slug(cleanName)}`;
  let id = `${base}-${suffix}`;
  let index = 2;
  while (current.features.some((feature) => feature.id === id)) id = `${base}-${suffix}-${index++}`;
  const feature = { id, name: cleanName, worktrees: [], rootPath: null };
  return { state: { ...current, features: [...current.features, feature] }, feature };
}

export function attachWorktree(state, featureId, path) {
  const normalizedPath = normalizePath(path);
  if (!normalizedPath || normalizedPath === "/") return normalizeState(state);
  const current = normalizeState(state);
  return {
    ...current,
    features: current.features.map((feature) => feature.id === featureId && !feature.worktrees.includes(normalizedPath)
      ? { ...feature, worktrees: [...feature.worktrees, normalizedPath] }
      : feature),
  };
}

export function detachWorktree(state, featureId, path) {
  const normalizedPath = normalizePath(path);
  const current = normalizeState(state);
  return {
    ...current,
    features: current.features.map((feature) => feature.id === featureId
      ? { ...feature, worktrees: feature.worktrees.filter((member) => member !== normalizedPath) }
      : feature),
  };
}

export function removeFeature(state, featureId) {
  const current = normalizeState(state);
  return { ...current, features: current.features.filter((feature) => feature.id !== featureId) };
}

export function setFeatureRoot(state, featureId, rootPath) {
  const current = normalizeState(state);
  const normalizedPath = typeof rootPath === "string" && rootPath.trim() ? normalizePath(rootPath) : null;
  return {
    ...current,
    features: current.features.map((feature) => feature.id === featureId ? { ...feature, rootPath: normalizedPath } : feature),
  };
}

export function setWorktreeParent(state, childPath, parentPath, worktrees) {
  const child = normalizePath(childPath);
  const parent = normalizePath(parentPath);
  if (child === parent) return null;
  const checkouts = Array.isArray(worktrees) ? worktrees : [];
  const childWorktree = checkouts.find((worktree) => normalizePath(worktree.path) === child);
  const parentWorktree = checkouts.find((worktree) => normalizePath(worktree.path) === parent);
  if (!childWorktree || !parentWorktree || normalizePath(childWorktree.repository) !== normalizePath(parentWorktree.repository)) return null;

  const current = normalizeState(state);
  let cursor = parent;
  const visited = new Set();
  while (cursor && !visited.has(cursor)) {
    if (cursor === child) return null;
    visited.add(cursor);
    cursor = current.worktreeParents[cursor];
  }
  if (cursor) return null;

  return {
    ...current,
    worktreeParents: { ...current.worktreeParents, [child]: parent },
  };
}

export function parentForWorktree(state, path) {
  return normalizeState(state).worktreeParents[normalizePath(path)] ?? null;
}

export function needsYouAgents(agents) {
  return (Array.isArray(agents) ? agents : [])
    .filter((agent) => agent?.status === "blocked" || agent?.status === "done")
    .sort((a, b) => (a.status === b.status ? (b.seq ?? 0) - (a.seq ?? 0) : a.status === "blocked" ? -1 : 1));
}

export function setBoundedCache(cache, key, value, limit = 100) {
  cache.delete(key);
  cache.set(key, value);
  const maxEntries = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : 100;
  while (cache.size > maxEntries) cache.delete(cache.keys().next().value);
}

export function parsePullRequest(result) {
  if (!result || result.code !== 0) {
    const detail = String(result?.stderr ?? result?.stdout ?? "").trim();
    return /no pull request found/i.test(detail)
      ? { kind: "none" }
      : { kind: "unavailable", detail };
  }

  try {
    const value = JSON.parse(result.stdout ?? "{}");
    if (!value.url || value.number == null) return { kind: "none" };
    const url = new URL(value.url);
    const number = Number(value.number);
    if (url.protocol !== "https:" || !url.hostname) return { kind: "unavailable", detail: "invalid PR URL" };
    if (!Number.isSafeInteger(number) || number < 1) return { kind: "unavailable", detail: "invalid PR number" };
    return {
      kind: "found",
      number,
      title: String(value.title ?? "").trim(),
      state: String(value.state ?? "OPEN").toLowerCase(),
      reviewDecision: String(value.reviewDecision ?? "").toLowerCase(),
      url: url.href,
    };
  } catch {
    return { kind: "unavailable", detail: "could not parse gh output" };
  }
}

export function featureForWorktree(state, path) {
  const normalizedPath = normalizePath(path);
  return normalizeState(state).features.find((feature) => feature.worktrees.includes(normalizedPath)) ?? null;
}
