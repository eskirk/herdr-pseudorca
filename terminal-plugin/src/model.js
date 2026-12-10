import path from "node:path";
import { randomUUID } from "node:crypto";

export const STATE_VERSION = 1;

export function normalizePath(value) {
  const input = String(value ?? "").trim();
  if (!input) return "";
  const normalized = path.normalize(input.replace(/\\/g, path.sep));
  return normalized === path.parse(normalized).root ? normalized : normalized.replace(/[\\/]+$/, "");
}

export function isPathWithin(root, candidate) {
  const parent = normalizePath(root);
  const child = normalizePath(candidate);
  if (!parent || !child) return false;
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

export function branchPathName(branch) {
  const normalized = String(branch ?? "").normalize("NFC");
  const value = normalized.replace(/[^\p{L}\p{M}\p{N}._-]+/gu, "-").replace(/^-+|-+$/g, "");
  if (value) return value;
  let hash = 2166136261;
  for (const char of normalized) hash = Math.imul(hash ^ char.codePointAt(0), 16777619);
  return `branch-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

export function parseWorktrees(text, repository) {
  const blocks = String(text ?? "").split(/\n\s*\n+/);
  const parsed = blocks.flatMap((block) => {
    const lines = block.split(/\r?\n/);
    const worktreeLine = lines.find((line) => line.startsWith("worktree "));
    const worktreePath = worktreeLine?.slice("worktree ".length).trim();
    if (!worktreePath || lines.includes("bare")) return [];
    const branchLine = lines.find((line) => line.startsWith("branch "));
    const branch = branchLine?.slice("branch ".length).replace(/^refs\/heads\//, "") ?? null;
    return [{
      path: normalizePath(worktreePath),
      repository: normalizePath(repository),
      branch,
      detached: lines.includes("detached"),
      locked: lines.some((line) => line === "locked" || line.startsWith("locked ")),
      prunable: lines.some((line) => line === "prunable" || line.startsWith("prunable ")),
      main: false,
    }];
  });
  return parsed.map((worktree, index) => ({ ...worktree, main: index === 0 }));
}

export function normalizeState(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { version: STATE_VERSION, repositories: [], features: [], worktreeParents: {}, agentStatuses: {} };
  }

  const repositories = [...new Set((Array.isArray(value.repositories) ? value.repositories : [])
    .filter((entry) => typeof entry === "string" && entry.trim())
    .map(normalizePath))];
  const seenFeatures = new Set();
  const features = (Array.isArray(value.features) ? value.features : []).flatMap((feature) => {
    if (!feature || typeof feature !== "object" || Array.isArray(feature)) return [];
    const id = String(feature.id ?? "").trim();
    const name = String(feature.name ?? "").trim();
    if (!id || !name || seenFeatures.has(id)) return [];
    seenFeatures.add(id);
    return [{
      id,
      name,
      worktrees: [...new Set((Array.isArray(feature.worktrees) ? feature.worktrees : [])
        .filter((entry) => typeof entry === "string" && entry.trim())
        .map(normalizePath))],
      rootPath: typeof feature.rootPath === "string" && feature.rootPath.trim()
        ? normalizePath(feature.rootPath)
        : null,
      workspaceAnchorPath: typeof feature.workspaceAnchorPath === "string" && feature.workspaceAnchorPath.trim()
        ? normalizePath(feature.workspaceAnchorPath)
        : null,
      workspaceId: typeof feature.workspaceId === "string" && feature.workspaceId.trim()
        ? feature.workspaceId.trim()
        : null,
    }];
  });

  const worktreeParents = {};
  if (value.worktreeParents && typeof value.worktreeParents === "object" && !Array.isArray(value.worktreeParents)) {
    for (const [child, parent] of Object.entries(value.worktreeParents)) {
      const normalizedChild = normalizePath(child);
      const normalizedParent = normalizePath(parent);
      if (normalizedChild && normalizedParent && normalizedChild !== normalizedParent) {
        worktreeParents[normalizedChild] = normalizedParent;
      }
    }
  }

  const agentStatuses = {};
  if (value.agentStatuses && typeof value.agentStatuses === "object" && !Array.isArray(value.agentStatuses)) {
    for (const [paneId, status] of Object.entries(value.agentStatuses).slice(-512)) {
      if (paneId.trim() && typeof status === "string") agentStatuses[paneId] = status;
    }
  }

  return { version: STATE_VERSION, repositories, features, worktreeParents, agentStatuses };
}

export function createFeature(state, name, id = `feature-${randomUUID()}`) {
  const cleanName = String(name ?? "").trim();
  if (!cleanName) return null;
  const current = normalizeState(state);
  let uniqueId = id;
  let suffix = 2;
  while (current.features.some((feature) => feature.id === uniqueId)) uniqueId = `${id}-${suffix++}`;
  const feature = { id: uniqueId, name: cleanName, worktrees: [], rootPath: null, workspaceAnchorPath: null, workspaceId: null };
  return { ...current, features: [...current.features, feature] };
}

export function addRepository(state, repositoryPath) {
  const repository = normalizePath(repositoryPath);
  if (!repository) return normalizeState(state);
  const current = normalizeState(state);
  if (current.repositories.includes(repository)) return current;
  return { ...current, repositories: [...current.repositories, repository] };
}

export function removeRepository(state, repositoryPath) {
  const repository = normalizePath(repositoryPath);
  const current = normalizeState(state);
  return { ...current, repositories: current.repositories.filter((entry) => entry !== repository) };
}

export function attachWorktree(state, featureId, worktreePath) {
  const worktree = normalizePath(worktreePath);
  if (!worktree) return normalizeState(state);
  const current = normalizeState(state);
  return {
    ...current,
    features: current.features.map((feature) => feature.id === featureId && !feature.worktrees.includes(worktree)
      ? { ...feature, worktrees: [...feature.worktrees, worktree] }
      : feature),
  };
}

export function detachWorktree(state, featureId, worktreePath) {
  const worktree = normalizePath(worktreePath);
  const current = normalizeState(state);
  return {
    ...current,
    features: current.features.map((feature) => feature.id === featureId
      ? { ...feature, worktrees: feature.worktrees.filter((entry) => entry !== worktree) }
      : feature),
  };
}

export function removeFeature(state, featureId) {
  const current = normalizeState(state);
  return { ...current, features: current.features.filter((feature) => feature.id !== featureId) };
}

export function setFeatureRoot(state, featureId, rootPath) {
  const current = normalizeState(state);
  const normalizedRoot = typeof rootPath === "string" && rootPath.trim() ? normalizePath(rootPath) : null;
  return {
    ...current,
    features: current.features.map((feature) => feature.id === featureId
      ? { ...feature, rootPath: normalizedRoot }
      : feature),
  };
}

export function setFeatureWorkspaceId(state, featureId, workspaceId) {
  const current = normalizeState(state);
  const normalizedId = typeof workspaceId === "string" && workspaceId.trim() ? workspaceId.trim() : null;
  return {
    ...current,
    features: current.features.map((feature) => feature.id === featureId
      ? { ...feature, workspaceId: normalizedId }
      : feature),
  };
}

export function setFeatureWorkspaceAnchorPath(state, featureId, anchorPath) {
  const current = normalizeState(state);
  const normalizedPath = typeof anchorPath === "string" && anchorPath.trim() ? normalizePath(anchorPath) : null;
  return {
    ...current,
    features: current.features.map((feature) => feature.id === featureId
      ? { ...feature, workspaceAnchorPath: normalizedPath }
      : feature),
  };
}

export function setWorktreeParent(state, childPath, parentPath, worktrees) {
  const child = normalizePath(childPath);
  const parent = normalizePath(parentPath);
  if (!child || !parent || child === parent) return null;
  const childWorktree = worktrees.find((worktree) => normalizePath(worktree.path) === child);
  const parentWorktree = worktrees.find((worktree) => normalizePath(worktree.path) === parent);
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
  return { ...current, worktreeParents: { ...current.worktreeParents, [child]: parent } };
}

export function parentForWorktree(state, worktreePath) {
  return normalizeState(state).worktreeParents[normalizePath(worktreePath)] ?? null;
}

export function recordAgentStatus(state, paneId, status) {
  const current = normalizeState(state);
  const id = String(paneId ?? "").trim();
  const value = String(status ?? "").trim();
  if (!id || !value) return { state: current, changed: false };
  const agentStatuses = { ...current.agentStatuses };
  const changed = agentStatuses[id] !== value;
  if (!changed) return { state: current, changed };
  delete agentStatuses[id];
  agentStatuses[id] = value;
  const entries = Object.entries(agentStatuses).slice(-512);
  return { state: { ...current, agentStatuses: Object.fromEntries(entries) }, changed };
}

export function featureWorktreeRows(feature, state, allWorktrees) {
  const worktreeByPath = new Map(allWorktrees.map((worktree) => [normalizePath(worktree.path), worktree]));
  const members = feature.worktrees.map((worktreePath) => worktreeByPath.get(normalizePath(worktreePath)) ?? {
    path: normalizePath(worktreePath), repository: "", branch: null, missing: true,
  });
  const memberPaths = new Set(members.map((worktree) => worktree.path));
  const children = new Map();
  const roots = [];
  for (const worktree of members) {
    const parentPath = parentForWorktree(state, worktree.path);
    if (parentPath && memberPaths.has(parentPath)) children.set(parentPath, [...(children.get(parentPath) ?? []), worktree]);
    else roots.push({ worktree, parentPath: parentPath && !memberPaths.has(parentPath) ? parentPath : null });
  }

  const rows = [];
  const visited = new Set();
  const visit = (worktree, depth, externalParent = null) => {
    if (visited.has(worktree.path)) return;
    visited.add(worktree.path);
    rows.push({ worktree, depth, externalParent });
    for (const child of children.get(worktree.path) ?? []) visit(child, depth + 1);
  };
  for (const root of roots) visit(root.worktree, 0, root.parentPath);
  for (const member of members) visit(member, 0);
  return rows;
}

export function needsYouAgents(agents) {
  return (Array.isArray(agents) ? agents : [])
    .filter((agent) => ["blocked", "done"].includes(agent?.agent_status ?? agent?.status))
    .sort((left, right) => {
      const a = left.agent_status ?? left.status;
      const b = right.agent_status ?? right.status;
      if (a !== b) return a === "blocked" ? -1 : 1;
      return (right.state_change_seq ?? right.seq ?? 0) - (left.state_change_seq ?? left.seq ?? 0);
    });
}

export function parseWorktrunkList(text, worktreePath) {
  let envelope;
  try { envelope = JSON.parse(text); } catch { return { kind: "unavailable", message: "Worktrunk returned invalid JSON." }; }
  if (!Array.isArray(envelope?.items)) return { kind: "unavailable", message: "Worktrunk output did not contain an items list." };
  const targetPath = normalizePath(worktreePath);
  const item = envelope.items.find((candidate) => normalizePath(candidate?.worktree?.path) === targetPath);
  if (!item) return { kind: "unavailable", message: "Worktrunk did not return this worktree." };
  if (!item.pr) {
    return item.checks === null
      ? { kind: "unavailable", message: "Worktrunk could not fetch forge details." }
      : { kind: "none" };
  }
  const number = Number(item.pr.number);
  const url = safeWebUrl(item.pr.url);
  if (!url || !Number.isSafeInteger(number) || number < 1) {
    return { kind: "unavailable", message: "Worktrunk returned an invalid PR/MR reference." };
  }
  return {
    kind: "found",
    number,
    title: String(item.pr.title ?? "").trim(),
    url,
    review: String(item.pr.review ?? "").trim(),
    mergeable: item.pr.mergeable ?? null,
    checks: item.checks?.status ?? null,
    stale: Boolean(item.checks?.stale),
    provider: envelope.repo?.forge?.provider ?? "forge",
  };
}

export function parseGhPullRequest(result) {
  if (!result || result.code !== 0) {
    const detail = String(result?.stderr ?? result?.stdout ?? "").trim();
    return /no pull request found|no pull requests found/i.test(detail)
      ? { kind: "none" }
      : { kind: "unavailable", message: detail || "GitHub CLI could not fetch pull request details." };
  }
  try {
    const value = JSON.parse(result.stdout ?? "{}");
    const url = safeWebUrl(value.url);
    const number = Number(value.number);
    if (!url || !Number.isSafeInteger(number) || number < 1) {
      return { kind: "unavailable", message: "GitHub CLI returned invalid pull request data." };
    }
    return {
      kind: "found",
      number,
      title: String(value.title ?? "").trim(),
      url,
      review: String(value.reviewDecision ?? "").toLowerCase(),
      checks: null,
      stale: false,
      provider: "github",
    };
  } catch {
    return { kind: "unavailable", message: "GitHub CLI returned invalid JSON." };
  }
}

function safeWebUrl(value) {
  try {
    const url = new URL(String(value ?? ""));
    if (url.protocol !== "https:" || !url.hostname || /[\u0000-\u001f\u007f]/.test(url.href)) return null;
    return url.href;
  } catch {
    return null;
  }
}

export function featureSlug(value) {
  return String(value ?? "").normalize("NFC").toLowerCase()
    .replace(/[^\p{L}\p{N}._-]+/gu, "-").replace(/^-+|-+$/g, "") || "feature";
}
