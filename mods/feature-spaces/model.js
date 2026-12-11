// pure helpers for feature-spaces sidebar, pull requests, nested trees, and Pi session forking

export const normalizePath = (value) => {
  const path = String(value ?? "").trim().replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  return path === "/" ? path : path.replace(/\/+$/, "");
};

export const basename = (value) => normalizePath(value).split("/").filter(Boolean).at(-1) ?? "";
export const pathKey = (value) => normalizePath(value).replace(/^\/private(?=\/)/, "");

export const joinPath = (...parts) => parts.map((part, index) => {
  const value = String(part ?? "").replace(/\\/g, "/");
  return index === 0 ? value.replace(/\/+$/, "") : value.replace(/^\/+|\/+$/g, "");
}).filter(Boolean).join("/");

export function slug(value) {
  const normalized = String(value ?? "").normalize("NFC");
  const result = normalized.toLowerCase().replace(/[^\p{L}\p{M}\p{N}._-]+/gu, "-").replace(/^-+|-+$/g, "");
  return result || "feature";
}

export function reparentOnDelete(parents, deletedId) {
  const next = { ...(parents ?? {}) };
  const grandparent = next[deletedId] ?? null;
  delete next[deletedId];
  for (const [childId, parentId] of Object.entries(next)) {
    if (parentId === deletedId) {
      if (grandparent && grandparent !== childId) next[childId] = grandparent;
      else delete next[childId];
    }
  }
  return next;
}

export function wouldIntroduceCycle(parents, childId, targetParentId) {
  if (!childId || !targetParentId) return false;
  if (childId === targetParentId) return true;
  const seen = new Set([childId]);
  let cursor = targetParentId;
  while (cursor) {
    if (seen.has(cursor)) return true;
    seen.add(cursor);
    cursor = parents?.[cursor] ?? null;
  }
  return false;
}

export function descendantIds(rootId, items, parents, fallbackParent = () => null) {
  const children = new Map();
  const byId = new Map(items.map((item) => [item.id, item]));
  for (const item of items) {
    const parentId = parents?.[item.id] ?? fallbackParent(item);
    if (parentId && parentId !== item.id && byId.has(parentId)) {
      const list = children.get(parentId) ?? [];
      list.push(item.id);
      children.set(parentId, list);
    }
  }
  const result = [];
  const visited = new Set([rootId]);
  const walk = (id) => {
    for (const childId of children.get(id) ?? []) {
      if (visited.has(childId)) continue;
      visited.add(childId);
      result.push(childId);
      walk(childId);
    }
  };
  walk(rootId);
  return result;
}

function buildTree(items, parents, pinnedIds, collapsedIds, fallbackParent = () => null, customOrder = []) {
  const naturalOrder = new Map(items.map((item, index) => [item.id, index]));
  const explicitOrder = new Map((customOrder ?? []).map((id, index) => [id, index]));
  const rank = (item) => explicitOrder.has(item.id)
    ? [0, explicitOrder.get(item.id)]
    : [1, naturalOrder.get(item.id)];
  const byId = new Map(items.map((item) => [item.id, item]));
  const children = new Map();
  const roots = [];
  for (const item of items) {
    const parentId = parents?.[item.id] ?? fallbackParent(item);
    const parent = parentId ? byId.get(parentId) : null;
    if (parent && parent.id !== item.id) {
      const group = children.get(parent.id) ?? [];
      group.push(item);
      children.set(parent.id, group);
    } else {
      roots.push(item);
    }
  }
  const sort = (list) => [...list].sort((a, b) => {
    const pinDiff = Number(pinnedIds.has(b.id)) - Number(pinnedIds.has(a.id));
    if (pinDiff) return pinDiff;
    const [aTier, aIdx] = rank(a);
    const [bTier, bIdx] = rank(b);
    return (aTier - bTier) || (aIdx - bIdx);
  });
  const result = [];
  const visited = new Set();
  const markSubtree = (id) => {
    for (const child of children.get(id) ?? []) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      markSubtree(child.id);
    }
  };
  const visit = (item, depth, parentId = null, lead = [], isLast = true) => {
    if (visited.has(item.id)) return;
    visited.add(item.id);
    const directChildren = sort(children.get(item.id) ?? []).filter((child) => !visited.has(child.id));
    const lines = depth > 0 ? [...lead, isLast ? "└" : "├"] : [];
    result.push({ item, depth, parentId, hasChildren: directChildren.length > 0, isLast, lines });
    if (collapsedIds.has(item.id)) {
      markSubtree(item.id);
      return;
    }
    const nextLead = depth > 0 ? [...lead, isLast ? "" : "│"] : [];
    directChildren.forEach((child, index) => {
      visit(child, depth + 1, item.id, nextLead, index === directChildren.length - 1);
    });
  };
  const sortedRoots = sort(roots);
  sortedRoots.forEach((root, index) => visit(root, 0, null, [], index === sortedRoots.length - 1));
  // keep cyclic nodes visible rather than dropping them
  for (const item of sort(items)) visit(item, 0, null, [], true);
  return result;
}

export function createFolderId(name, existingFolders = []) {
  const existing = new Set((existingFolders ?? []).map((folder) => folder.id));
  const base = `fld-${slug(name)}`;
  if (!existing.has(base)) return base;
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!existing.has(candidate)) return candidate;
  }
  return `${base}-${Date.now()}`;
}

export function featureTree(features, parents, pinnedIds, collapsedIds, featureOrder = []) {
  return buildTree(features, parents, pinnedIds, collapsedIds, (feature) => feature.parentId, featureOrder)
    .map(({ item, depth, hasChildren, lines }) => ({ feature: item, depth, hasChildren, lines }));
}

export function spaceTree(spaceList, parents, pinnedIds, collapsedIds, spaceOrder = []) {
  return buildTree(spaceList, parents, pinnedIds, collapsedIds, () => null, spaceOrder)
    .map(({ item, depth, hasChildren, lines }) => ({ space: item, depth, hasChildren, lines }));
}

export function otherSpacesTree({
  spaces = [],
  folders = [],
  spaceParents = {},
  spaceOrder = [],
  pinnedSpaces = new Set(),
  pinnedFolders = new Set(),
  collapsedIds = new Set(),
}) {
  const pinned = new Set([...pinnedSpaces, ...pinnedFolders]);
  const nodes = [
    ...(folders ?? []).map((folder) => ({ id: folder.id, kind: "folder", folder })),
    ...(spaces ?? []).map((space) => ({ id: space.id, kind: "space", space })),
  ];
  return buildTree(nodes, spaceParents, pinned, collapsedIds, () => null, spaceOrder)
    .map(({ item, depth, parentId, hasChildren, isLast, lines }) => ({
      ...item,
      depth,
      parentId,
      hasChildren,
      isLast,
      lines,
    }));
}

export function folderDescendantSpaceIds(folderId, spaces = [], folders = [], spaceParents = {}) {
  const nodes = [
    ...(folders ?? []).map((folder) => ({ id: folder.id, kind: "folder" })),
    ...(spaces ?? []).map((space) => ({ id: space.id, kind: "space" })),
  ];
  const spaceSet = new Set((spaces ?? []).map((space) => space.id));
  return descendantIds(folderId, nodes, spaceParents).filter((id) => spaceSet.has(id));
}

export function computeSpaceSelection({
  clickedId,
  visibleIds = [],
  selectedIds = [],
  anchorId = null,
  activeSpaceId = null,
  shift = false,
  toggle = false,
}) {
  if (!clickedId) return { selectedIds: [], anchorId: null };
  const visible = [...new Set((visibleIds ?? []).filter(Boolean))];
  const visibleSet = new Set(visible);
  const current = (selectedIds ?? []).filter((id) => visibleSet.has(id));

  if (shift) {
    const anchor = (anchorId && visibleSet.has(anchorId))
      ? anchorId
      : (activeSpaceId && visibleSet.has(activeSpaceId) ? activeSpaceId : clickedId);
    const start = visible.indexOf(anchor);
    const end = visible.indexOf(clickedId);
    if (start === -1 || end === -1) {
      return { selectedIds: [clickedId], anchorId: clickedId };
    }
    const [from, to] = start <= end ? [start, end] : [end, start];
    const range = visible.slice(from, to + 1);
    if (toggle) {
      const merged = new Set([...current, ...range]);
      return { selectedIds: visible.filter((id) => merged.has(id)), anchorId: anchor };
    }
    return { selectedIds: range, anchorId: anchor };
  }

  if (toggle) {
    const next = new Set(current);
    if (!next.size && activeSpaceId && activeSpaceId !== clickedId && visibleSet.has(activeSpaceId)) {
      next.add(activeSpaceId);
    }
    if (next.has(clickedId)) next.delete(clickedId);
    else next.add(clickedId);
    return { selectedIds: visible.filter((id) => next.has(id)), anchorId: clickedId };
  }

  return { selectedIds: [], anchorId: clickedId };
}

function reorderList(order, dragId, targetId, position) {
  return reorderBlock(order, [dragId], targetId, position);
}

function reorderBlock(order, movedIds, targetId, position) {
  const movedSet = new Set(movedIds);
  const list = order.filter((id) => !movedSet.has(id));
  if (position === "start") return [...movedIds, ...list];
  if (position === "end" || !targetId) return [...list, ...movedIds];
  const index = list.indexOf(targetId);
  if (index === -1) return [...list, ...movedIds];
  const insertAt = position === "after" ? index + 1 : index;
  list.splice(insertAt, 0, ...movedIds);
  return list;
}

function hasAncestorInSet(id, parents, idSet) {
  const seen = new Set([id]);
  let cursor = parents?.[id] ?? null;
  while (cursor) {
    if (idSet.has(cursor)) return true;
    if (seen.has(cursor)) return false;
    seen.add(cursor);
    cursor = parents?.[cursor] ?? null;
  }
  return false;
}

export function applyDragDrop({
  drag,
  dragIds = null,
  target,
  visibleIds = [],
  allItemIds = [],
  spaceParents = {},
  spaceOrder = [],
  pinnedSpaces = [],
  pinnedFolders = [],
  folderIds = [],
}) {
  const rawDragIds = Array.isArray(dragIds) && dragIds.length ? dragIds : (drag?.id ? [drag.id] : []);
  if (!rawDragIds.length || !target?.kind) return null;

  const folderSet = new Set(folderIds ?? []);
  const nextParents = { ...(spaceParents ?? {}) };
  const nextPinnedSpaces = new Set(pinnedSpaces ?? []);
  const nextPinnedFolders = new Set(pinnedFolders ?? []);
  const isPinned = (id) => nextPinnedSpaces.has(id) || nextPinnedFolders.has(id);
  const setPinned = (id, value) => {
    const bucket = folderSet.has(id) ? nextPinnedFolders : nextPinnedSpaces;
    if (value) bucket.add(id);
    else bucket.delete(id);
  };

  // seed a full order list so items that haven't been moved before keep their visual order
  const baseOrder = [];
  const seen = new Set();
  for (const id of [...(visibleIds ?? []), ...(spaceOrder ?? []), ...(allItemIds ?? [])]) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    baseOrder.push(id);
  }
  for (const id of rawDragIds) {
    if (id && !seen.has(id)) {
      seen.add(id);
      baseOrder.push(id);
    }
  }

  const rawSet = new Set(rawDragIds.filter(Boolean));
  // keep child spaces nested under their selected parent rather than flattening them
  const movedIds = baseOrder.filter((id) => rawSet.has(id) && !hasAncestorInSet(id, nextParents, rawSet));
  if (!movedIds.length) return null;
  const movedSet = new Set(movedIds);
  if (target.id && movedSet.has(target.id)) return null;

  let nextOrder = baseOrder;
  let expandFolderId = null;

  if (target.kind === "root-top") {
    for (const id of movedIds) delete nextParents[id];
    nextOrder = reorderBlock(baseOrder, movedIds, null, "start");
  } else if (target.kind === "root-bottom") {
    for (const id of movedIds) {
      delete nextParents[id];
      setPinned(id, false);
    }
    nextOrder = reorderBlock(baseOrder, movedIds, null, "end");
  } else if (target.kind === "folder" && target.position === "inside") {
    if (!target.id) return null;
    if (movedIds.some((id) => wouldIntroduceCycle(nextParents, id, target.id))) return null;
    for (const id of movedIds) {
      nextParents[id] = target.id;
      setPinned(id, false);
    }
    const existingChildren = baseOrder.filter((id) => !movedSet.has(id) && nextParents[id] === target.id);
    const anchor = existingChildren.at(-1) ?? target.id;
    nextOrder = reorderBlock(baseOrder, movedIds, anchor, "after");
    expandFolderId = target.id;
  } else {
    if (!target.id) return null;
    const targetParent = nextParents[target.id] ?? null;
    if (targetParent && movedIds.some((id) => wouldIntroduceCycle(nextParents, id, targetParent))) return null;
    const targetPinned = isPinned(target.id);
    for (const id of movedIds) {
      if (targetParent) nextParents[id] = targetParent;
      else delete nextParents[id];
      setPinned(id, targetPinned);
    }
    nextOrder = reorderBlock(baseOrder, movedIds, target.id, target.position === "after" ? "after" : "before");
  }

  return {
    spaceParents: nextParents,
    spaceOrder: nextOrder,
    pinnedSpaces: [...nextPinnedSpaces],
    pinnedFolders: [...nextPinnedFolders],
    expandFolderId,
    movedIds,
  };
}

export function applyFeatureReorder({
  dragId,
  targetId,
  position = "before",
  visibleIds = [],
  featureOrder = [],
  featureParents = {},
  pinnedFeatures = [],
}) {
  if (!dragId || !targetId || dragId === targetId) return null;
  const nextParents = { ...(featureParents ?? {}) };
  const targetParent = nextParents[targetId] ?? null;
  if (targetParent && wouldIntroduceCycle(nextParents, dragId, targetParent)) return null;
  if (targetParent) nextParents[dragId] = targetParent;
  else delete nextParents[dragId];

  const baseOrder = [];
  const seen = new Set();
  for (const id of [...(visibleIds ?? []), ...(featureOrder ?? [])]) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    baseOrder.push(id);
  }
  const nextPinned = new Set(pinnedFeatures ?? []);
  if (nextPinned.has(targetId)) nextPinned.add(dragId);
  else nextPinned.delete(dragId);

  return {
    featureParents: nextParents,
    featureOrder: reorderList(baseOrder, dragId, targetId, position === "after" ? "after" : "before"),
    pinnedFeatures: [...nextPinned],
  };
}

export function computeHerdrMoveIndex(dragSpaceId, orderedSpaceIds, currentSpaces) {
  const current = currentSpaces ?? [];
  const dragged = current.find((space) => space.id === dragSpaceId);
  if (!dragged) return null;
  const sameMachine = current.filter((space) => (space.machine ?? null) === (dragged.machine ?? null));
  const sameMachineSet = new Set(sameMachine.map((space) => space.id));
  const visualOrder = (orderedSpaceIds ?? []).filter((id) => sameMachineSet.has(id));
  const visualIndex = visualOrder.indexOf(dragSpaceId);
  if (visualIndex === -1) return null;
  const currentIds = current.map((space) => space.id);
  const currentPos = currentIds.indexOf(dragSpaceId);
  // map the desired neighbor within the same machine back to a 1-based global space.move index
  const remaining = current.filter((space) => space.id !== dragSpaceId);
  const beforeId = visualOrder[visualIndex - 1] ?? null;
  const afterId = visualOrder[visualIndex + 1] ?? null;
  let targetZeroBased = null;
  if (beforeId) {
    const idx = remaining.findIndex((space) => space.id === beforeId);
    if (idx !== -1) targetZeroBased = idx + 1;
  } else if (afterId) {
    const idx = remaining.findIndex((space) => space.id === afterId);
    if (idx !== -1) targetZeroBased = idx;
  }
  if (targetZeroBased === null || targetZeroBased === currentPos) return null;
  return targetZeroBased + 1;
}

export function computeHerdrMovePlan(movedSpaceIds, orderedSpaceIds, currentSpaces) {
  const simulated = [...(currentSpaces ?? [])];
  const pending = new Set((movedSpaceIds ?? []).filter(Boolean));
  const moves = [];
  for (const id of movedSpaceIds ?? []) {
    pending.delete(id);
    // ignore other not-yet-moved items when picking an anchor neighbor
    const anchorOrder = (orderedSpaceIds ?? []).filter((itemId) => itemId === id || !pending.has(itemId));
    const index = computeHerdrMoveIndex(id, anchorOrder, simulated);
    if (index === null) continue;
    moves.push({ id, index });
    const from = simulated.findIndex((space) => space.id === id);
    if (from !== -1) {
      const [item] = simulated.splice(from, 1);
      simulated.splice(index - 1, 0, item);
    }
  }
  return moves;
}

export function matchPendingSpaceParent(pending, currentSpaces, now = Date.now()) {
  if (!pending || typeof pending !== "object" || !pending.parentId) return null;
  if (now - Number(pending.createdAt ?? 0) > 20_000) return { expired: true, spaceId: null };
  const existing = new Set(Array.isArray(pending.existingIds) ? pending.existingIds : []);
  const added = currentSpaces.filter((space) => !existing.has(space.id));
  if (!added.length) return null;
  const targetFolder = pathKey(pending.folder);
  const targetName = String(pending.name ?? "").trim();
  const matched = added.find((space) => targetFolder && pathKey(space.folder) === targetFolder)
    ?? (targetName ? added.find((space) => space.name === targetName) : null)
    ?? (added.length === 1 ? added[0] : null);
  return matched ? { expired: false, spaceId: matched.id, parentId: pending.parentId } : null;
}

export function attentionForSpaces(spaceIds, allSpaces, allAgents) {
  const ids = new Set((spaceIds ?? []).filter(Boolean));
  if (!ids.size) {
    return { status: null, count: 0, agent: null, working: false, workingCount: 0, workingAgent: null };
  }
  const matchingSpaces = (allSpaces ?? []).filter((space) => ids.has(space.id));
  const waiting = (allAgents ?? []).filter((agent) =>
    ids.has(agent.space) && (agent.status === "blocked" || agent.status === "done"),
  );
  waiting.sort((a, b) =>
    Number(b.status === "blocked") - Number(a.status === "blocked") || Number(b.seq ?? 0) - Number(a.seq ?? 0),
  );
  const running = (allAgents ?? []).filter((agent) => ids.has(agent.space) && agent.status === "working");
  running.sort((a, b) => Number(b.seq ?? 0) - Number(a.seq ?? 0));
  const spaceWorking = matchingSpaces.some((space) => space.status === "working");
  const working = running.length > 0 || spaceWorking;
  const workingCount = running.length || (spaceWorking ? 1 : 0);
  const workingAgent = running[0] ?? null;

  if (waiting.length) {
    return { status: waiting[0].status, count: waiting.length, agent: waiting[0], working, workingCount, workingAgent };
  }
  if (matchingSpaces.some((space) => space.status === "blocked")) {
    return { status: "blocked", count: 1, agent: null, working, workingCount, workingAgent };
  }
  if (matchingSpaces.some((space) => space.status === "done")) {
    return { status: "done", count: 1, agent: null, working, workingCount, workingAgent };
  }
  return { status: null, count: 0, agent: null, working, workingCount, workingAgent };
}

const ACTIVITY_RETENTION_MS = 30 * 86_400_000;

function positiveMs(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function formatActivityAge(ms) {
  if (!Number.isFinite(ms)) return null;
  const clamped = Math.max(0, ms);
  const minutes = Math.floor(clamped / 60_000);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

function spaceActivitySignature(space, spacePanes) {
  const tabIds = (space.tabs ?? []).map((tab) => tab.id).join(",");
  const paneParts = [...spacePanes]
    .sort((a, b) => String(a.pane ?? "").localeCompare(String(b.pane ?? "")))
    .map((pane) => {
      // skip title for agent panes so working-spinner title frames do not thrash activity timestamps
      const title = pane.status == null ? String(pane.title ?? "") : "";
      return [
        pane.pane ?? "",
        pane.terminal ?? "",
        pane.program?.key ?? "",
        pane.cwd ?? "",
        pane.branch ?? "",
        title,
      ].join("\u001f");
    })
    .join("\u001e");
  return `${tabIds}\u001d${paneParts}`;
}

// tracks last activity per agent and per space using core timestamps plus non-focus pane changes
export function trackActivity(prevState, { spaces = [], agents = [], panes = [], terminals = [], now = Date.now() } = {}) {
  const prevAgents = prevState && typeof prevState.agents === "object" && !Array.isArray(prevState.agents) ? prevState.agents : {};
  const prevSpaces = prevState && typeof prevState.spaces === "object" && !Array.isArray(prevState.spaces) ? prevState.spaces : {};
  const nextAgents = { ...prevAgents };
  const nextSpaces = { ...prevSpaces };
  let changed = false;

  const termByAddress = new Map();
  const terminalsBySpace = new Map();
  const addSpaceTerminal = (spaceId, term) => {
    if (!spaceId || !term) return;
    const list = terminalsBySpace.get(spaceId) ?? [];
    if (!list.includes(term)) list.push(term);
    terminalsBySpace.set(spaceId, list);
  };
  for (const term of terminals ?? []) {
    if (!term?.address) continue;
    termByAddress.set(term.address, term);
    const labeledSpace = term.labels?.["herdr.space"];
    if (labeledSpace) addSpaceTerminal(labeledSpace, term);
  }

  const tabToSpace = new Map();
  for (const space of spaces ?? []) {
    for (const tab of space.tabs ?? []) tabToSpace.set(tab.id, space.id);
  }
  const panesBySpace = new Map();
  for (const pane of panes ?? []) {
    const spaceId = tabToSpace.get(pane.tab);
    if (!spaceId) continue;
    const list = panesBySpace.get(spaceId) ?? [];
    list.push(pane);
    panesBySpace.set(spaceId, list);
    if (pane.terminal && termByAddress.has(pane.terminal)) {
      addSpaceTerminal(spaceId, termByAddress.get(pane.terminal));
    }
  }

  const agentsBySpace = new Map();
  for (const agent of agents ?? []) {
    if (!agent?.address) continue;
    if (agent.space) {
      const list = agentsBySpace.get(agent.space) ?? [];
      list.push(agent);
      agentsBySpace.set(agent.space, list);
    }
    // done and idle count as one so viewing a finished agent does not reset its age
    const status = agent.status === "done" ? "idle" : String(agent.status ?? "idle");
    const term = termByAddress.get(agent.address);
    const nativeSince = positiveMs(agent.since) ?? positiveMs(term?.agent_since) ?? positiveMs(term?.status_ms);
    const prev = nextAgents[agent.address];
    if (nativeSince) {
      if (!prev || prev.s !== status || nativeSince > Number(prev.at ?? 0)) {
        nextAgents[agent.address] = { s: status, at: nativeSince };
        changed = true;
      }
    } else if (!prev || prev.s !== status) {
      nextAgents[agent.address] = { s: status, at: now };
      changed = true;
    }
  }

  const activityBySpace = new Map();
  for (const space of spaces ?? []) {
    const spacePanes = panesBySpace.get(space.id) ?? [];
    const spaceAgents = agentsBySpace.get(space.id) ?? [];
    const spaceTerminals = terminalsBySpace.get(space.id) ?? [];
    let nativeBest = 0;
    const consider = (value) => {
      const ms = positiveMs(value);
      if (ms && ms > nativeBest) nativeBest = ms;
    };
    for (const agent of spaceAgents) {
      consider(nextAgents[agent.address]?.at);
      consider(agent.since);
    }
    for (const tab of space.tabs ?? []) {
      consider(tab.changed_at);
      consider(tab.working_since);
    }
    for (const term of spaceTerminals) {
      consider(term.agent_since);
      consider(term.status_ms);
      consider(term.finished_ms);
      consider(term.created_ms);
    }

    const sig = spaceActivitySignature(space, spacePanes);
    const prev = nextSpaces[space.id];
    let at = 0;
    if (!prev) {
      at = nativeBest;
      nextSpaces[space.id] = { sig, at };
      changed = true;
    } else if (prev.sig !== sig) {
      at = Math.max(now, nativeBest, Number(prev.at ?? 0));
      nextSpaces[space.id] = { sig, at };
      changed = true;
    } else if (nativeBest > Number(prev.at ?? 0)) {
      at = nativeBest;
      nextSpaces[space.id] = { sig, at };
      changed = true;
    } else {
      at = Number(prev.at ?? 0);
    }
    if (at > 0) activityBySpace.set(space.id, at);
  }

  const liveAgents = new Set((agents ?? []).map((agent) => agent?.address).filter(Boolean));
  for (const [address, entry] of Object.entries(nextAgents)) {
    if (!liveAgents.has(address) && now - Number(entry?.at ?? 0) > ACTIVITY_RETENTION_MS) {
      delete nextAgents[address];
      changed = true;
    }
  }
  const liveSpaces = new Set((spaces ?? []).map((space) => space?.id).filter(Boolean));
  for (const [spaceId, entry] of Object.entries(nextSpaces)) {
    if (!liveSpaces.has(spaceId) && now - Number(entry?.at ?? 0) > ACTIVITY_RETENTION_MS) {
      delete nextSpaces[spaceId];
      changed = true;
    }
  }

  return { state: { agents: nextAgents, spaces: nextSpaces }, changed, activityBySpace };
}

export function latestActivityForSpaces(spaceIds, activityBySpace) {
  let latest = 0;
  for (const id of spaceIds ?? []) {
    const at = Number(activityBySpace?.get?.(id) ?? 0);
    if (at > latest) latest = at;
  }
  return latest > 0 ? latest : null;
}

const FAILING_CONCLUSIONS = new Set([
  "FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE",
]);
const PASSING_CONCLUSIONS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const FAILING_STATES = new Set(["FAILURE", "ERROR"]);
const PENDING_STATES = new Set(["PENDING", "EXPECTED"]);
const DEFAULT_BRANCHES = new Set(["main", "master", "HEAD"]);

export function shouldCheckBranchPR(branch) {
  const name = String(branch ?? "").trim();
  return Boolean(name) && !DEFAULT_BRANCHES.has(name);
}

export function repoFromPullUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return "";
    const parts = parsed.pathname.split("/").filter(Boolean);
    const pullIndex = parts.lastIndexOf("pull");
    return pullIndex >= 2 ? `${parts[pullIndex - 2]}/${parts[pullIndex - 1]}` : "";
  } catch {
    return "";
  }
}

export function parseGitRemoteRepo(rawUrl) {
  const input = String(rawUrl ?? "").trim();
  if (!input) return null;
  let host = "";
  let pathPart = "";
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(input)) {
    try {
      const parsed = new URL(input);
      if (!["https:", "http:", "ssh:", "git:"].includes(parsed.protocol)) return null;
      host = parsed.hostname.toLowerCase();
      pathPart = parsed.pathname;
    } catch {
      return null;
    }
  } else {
    const scp = /^[^@\s:/]+@([^:\s/]+):(.+)$/.exec(input);
    if (!scp) return null;
    host = scp[1].toLowerCase();
    pathPart = scp[2];
  }
  const cleaned = pathPart.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/i, "");
  const parts = cleaned.split("/").filter(Boolean);
  if (!host || parts.length !== 2 || parts.some((part) => part === "." || part === "..")) return null;
  return { host, repo: `${parts[0]}/${parts[1]}` };
}

export function parseGitRemotes(output) {
  const byName = new Map();
  for (const line of String(output ?? "").split(/\r?\n/)) {
    const match = /^(\S+)\s+(\S+)(?:\s+\((fetch|push)\))?/.exec(line.trim());
    if (!match) continue;
    const [, name, url, kind] = match;
    if (byName.has(name) && kind === "push") continue;
    const parsed = parseGitRemoteRepo(url);
    if (!parsed) continue;
    byName.set(name, { name, url, host: parsed.host, repo: parsed.repo });
  }
  return [...byName.values()];
}

export function parsePullRequestReference(input) {
  const raw = String(input ?? "").trim();
  if (!raw) return null;
  const bareNumber = /^#?(\d+)$/.exec(raw);
  if (bareNumber) {
    const number = Number(bareNumber[1]);
    if (!Number.isSafeInteger(number) || number < 1) return null;
    return { kind: "number", host: "", repo: "", number, normalized: String(number) };
  }
  const shorthandHash = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/.exec(raw);
  if (shorthandHash) {
    const number = Number(shorthandHash[2]);
    if (!Number.isSafeInteger(number) || number < 1) return null;
    return { kind: "shorthand", host: "", repo: shorthandHash[1], number, normalized: String(number) };
  }
  const shorthandPull = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)(?:\/.*)?$/i.exec(raw);
  if (shorthandPull) {
    const number = Number(shorthandPull[2]);
    if (!Number.isSafeInteger(number) || number < 1) return null;
    return { kind: "shorthand", host: "", repo: shorthandPull[1], number, normalized: String(number) };
  }
  const candidateUrl = /^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\/[^/\s]+\/[^/\s]+\/pull\/\d+/i.test(raw)
    ? `https://${raw}`
    : raw;
  try {
    const parsed = new URL(candidateUrl);
    if (parsed.protocol !== "https:") return null;
    const parts = parsed.pathname.split("/").filter(Boolean);
    const pullIndex = parts.findIndex((part) => part.toLowerCase() === "pull");
    if (pullIndex < 2 || !parts[pullIndex + 1] || !/^\d+$/.test(parts[pullIndex + 1])) return null;
    const number = Number(parts[pullIndex + 1]);
    if (!Number.isSafeInteger(number) || number < 1) return null;
    const owner = parts[pullIndex - 2];
    const name = parts[pullIndex - 1];
    const repo = `${owner}/${name}`;
    const host = parsed.hostname.toLowerCase();
    return {
      kind: "url",
      host,
      repo,
      number,
      normalized: `${parsed.origin}/${owner}/${name}/pull/${number}`,
    };
  } catch {
    return null;
  }
}

function remotePriority(name) {
  if (name === "origin") return 0;
  if (name === "upstream") return 1;
  return 2;
}

export function matchRemoteForRepo(remotes, targetRepo, targetHost = "") {
  const wantRepo = String(targetRepo ?? "").trim().toLowerCase();
  const wantHost = String(targetHost ?? "").trim().toLowerCase();
  if (!wantRepo) return null;
  const list = Array.isArray(remotes) ? remotes : [];
  const repoMatches = list.filter((remote) => String(remote?.repo ?? "").toLowerCase() === wantRepo);
  if (!repoMatches.length) return null;
  // prefer exact host match first, then fall back to repo-only for custom ssh host aliases
  const hostMatches = wantHost
    ? repoMatches.filter((remote) => String(remote?.host ?? "").toLowerCase() === wantHost)
    : repoMatches;
  const pool = hostMatches.length ? hostMatches : repoMatches;
  return [...pool].sort((a, b) => remotePriority(a.name) - remotePriority(b.name))[0] ?? null;
}

export function matchRepositoryForPullRequest(parsedRef, repositories) {
  if (!parsedRef?.repo) return null;
  const wantHost = String(parsedRef.host ?? "").trim().toLowerCase();
  const candidates = [];
  for (const repository of repositories ?? []) {
    const remote = matchRemoteForRepo(repository?.remotes, parsedRef.repo, wantHost);
    if (!remote) continue;
    const hostExact = Boolean(wantHost && String(remote.host ?? "").toLowerCase() === wantHost);
    candidates.push({ repository, remote, hostExact, priority: remotePriority(remote.name) });
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => Number(b.hostExact) - Number(a.hostExact) || a.priority - b.priority);
  return { repository: candidates[0].repository, remote: candidates[0].remote };
}

function parentDirectory(path) {
  const normalized = normalizePath(path);
  const index = normalized.lastIndexOf("/");
  if (index <= 0) return "";
  return normalized.slice(0, index);
}

export function candidateSiblingRepoPaths(repoFullName, knownRepoPaths = [], extraDirs = []) {
  const parts = String(repoFullName ?? "").trim().split("/").filter(Boolean);
  const repoName = parts.length === 2 ? parts[1] : "";
  if (!repoName || repoName === "." || repoName === ".." || /[\\/]/.test(repoName)) return [];
  const known = new Set((knownRepoPaths ?? []).map(pathKey).filter(Boolean));
  const parents = new Set();
  for (const path of [...(knownRepoPaths ?? []), ...(extraDirs ?? [])]) {
    const dir = parentDirectory(path);
    if (dir) parents.add(dir);
  }
  const results = [];
  const seen = new Set();
  for (const dir of parents) {
    const candidate = joinPath(dir, repoName);
    const key = pathKey(candidate);
    if (!key || known.has(key) || seen.has(key)) continue;
    seen.add(key);
    results.push(candidate);
  }
  return results;
}

export function pullRequestUpstreamConfig({ remote, number, branch, headRefName, isCrossRepository }) {
  if (!remote || !Number.isSafeInteger(number) || number < 1) return null;
  if (!isCrossRepository && headRefName && branch === headRefName) {
    return { remote, merge: `refs/heads/${headRefName}` };
  }
  return { remote, merge: `refs/pull/${number}/head` };
}

export function parsePullRequestDetails(raw) {
  if (!raw || typeof raw !== "object") return null;
  const number = Number(raw.number);
  let url;
  try { url = new URL(raw.url); } catch { return null; }
  if (!Number.isSafeInteger(number) || number < 1 || url.protocol !== "https:") return null;
  const state = String(raw.state ?? "OPEN").toUpperCase();
  const isDraft = Boolean(raw.isDraft);
  const statusKind = state === "MERGED" ? "merged"
    : state === "CLOSED" ? "closed"
    : isDraft ? "draft"
    : "open";
  const rollup = Array.isArray(raw.statusCheckRollup) ? raw.statusCheckRollup : [];
  let passedCount = 0;
  let failedCount = 0;
  let pendingCount = 0;
  const failingChecks = [];
  for (const check of rollup) {
    if (!check || typeof check !== "object") continue;
    const type = check.__typename;
    const name = String(check.name || check.context || check.workflowName || "").trim();
    if (type === "StatusContext" || (!type && typeof check.state === "string" && !("conclusion" in check))) {
      const checkState = String(check.state ?? "").toUpperCase();
      if (FAILING_STATES.has(checkState)) {
        failedCount += 1;
        if (name && !failingChecks.includes(name)) failingChecks.push(name);
      } else if (PENDING_STATES.has(checkState)) {
        pendingCount += 1;
      } else if (checkState === "SUCCESS") {
        passedCount += 1;
      }
      continue;
    }
    const status = String(check.status ?? "").toUpperCase();
    const conclusion = String(check.conclusion ?? "").toUpperCase();
    if (FAILING_CONCLUSIONS.has(conclusion)) {
      failedCount += 1;
      if (name && !failingChecks.includes(name)) failingChecks.push(name);
    } else if (status && status !== "COMPLETED") {
      pendingCount += 1;
    } else if (PASSING_CONCLUSIONS.has(conclusion)) {
      passedCount += 1;
    } else if (!conclusion) {
      pendingCount += 1;
    }
  }
  const totalCount = passedCount + failedCount + pendingCount;
  const checksState = totalCount === 0 ? "none"
    : failedCount > 0 ? "failing"
    : pendingCount > 0 ? "pending"
    : "passing";
  return {
    number,
    title: String(raw.title ?? "").trim() || `PR #${number}`,
    url: url.href,
    repo: repoFromPullUrl(url.href),
    state,
    isDraft,
    statusKind,
    reviewDecision: String(raw.reviewDecision ?? "").toUpperCase(),
    headRefName: String(raw.headRefName ?? "").trim(),
    checksState,
    passedCount,
    failedCount,
    pendingCount,
    totalCount,
    failingChecks: failingChecks.slice(0, 3),
  };
}

export function aggregatePullRequestStatus(prs) {
  const list = (prs ?? []).filter(Boolean);
  if (!list.length) return null;
  const checksState = list.some((pr) => pr.checksState === "failing") ? "failing"
    : list.some((pr) => pr.checksState === "pending") ? "pending"
    : list.some((pr) => pr.checksState === "passing") ? "passing"
    : "none";
  const statusKind = list.some((pr) => pr.statusKind === "open") ? "open"
    : list.some((pr) => pr.statusKind === "draft") ? "draft"
    : list.some((pr) => pr.statusKind === "merged") ? "merged"
    : "closed";
  const changesRequested = list.some((pr) => pr.statusKind === "open" && pr.reviewDecision === "CHANGES_REQUESTED");
  const openPrs = list.filter((pr) => pr.statusKind === "open");
  const approved = openPrs.length > 0 && openPrs.every((pr) => pr.reviewDecision === "APPROVED");
  return { count: list.length, statusKind, checksState, changesRequested, approved };
}

export function encodePiSessionDirName(cwd) {
  const normalized = normalizePath(cwd);
  return `--${normalized.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

export function parsePiArgvFlags(argv) {
  const args = Array.isArray(argv) ? argv.map(String) : [];
  let noSession = false;
  let session = null;
  let sessionDir = null;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === "--no-session") noSession = true;
    else if (token === "--session" && args[index + 1]) session = args[++index];
    else if (token.startsWith("--session=")) session = token.slice("--session=".length);
    else if (token === "--session-dir" && args[index + 1]) sessionDir = args[++index];
    else if (token.startsWith("--session-dir=")) sessionDir = token.slice("--session-dir=".length);
  }
  return { noSession, session, sessionDir };
}

export function shellWrapCommand(commandArgs, { platform = "macos", shell = "" } = {}) {
  const cmd = (commandArgs ?? []).map(String);
  if (platform === "windows") return cmd;
  const login = platform === "macos";
  const chosen = String(shell || (platform === "macos" ? "/bin/zsh" : "/bin/sh")).trim();
  const name = basename(chosen);
  if (name === "fish") {
    return [chosen, login ? "-lic" : "-ic", login ? "command $argv[2..]; exec $argv[1] -li" : "command $argv[2..]; exec $argv[1] -i", chosen, ...cmd];
  }
  if (["sh", "bash", "zsh", "dash", "ksh"].includes(name)) {
    return [chosen, login ? "-lic" : "-ic", login ? '"$@"; exec "$0" -li' : '"$@"; exec "$0" -i', chosen, ...cmd];
  }
  return ["/bin/sh", login ? "-lc" : "-c", '"$@"; exec "$0" -i', chosen || "/bin/sh", ...cmd];
}

export function isPiTerminal(pane, terminal) {
  const values = [
    pane?.app,
    pane?.program?.key,
    terminal?.status?.app,
    terminal?.agent,
    basename(terminal?.foreground?.argv?.[0] ?? ""),
    basename(terminal?.argv?.[0] ?? ""),
  ];
  return values.some((value) => ["pi", "pi-coding-agent", "pi coding agent"].includes(String(value ?? "").trim().toLowerCase()));
}

function extractTitleHint(title) {
  const text = String(title ?? "").trim();
  const segments = text.split(/\s+[—–-]\s+/).map((part) => part.trim()).filter(Boolean);
  const tail = segments.length >= 3 ? segments.slice(2).join(" — ") : "";
  return tail.replace(/[…]+$/, "").trim().toLowerCase();
}

function sessionMatchesHint(content, hint) {
  if (!hint || hint.length < 4 || !content) return false;
  const lines = String(content).split(/\r?\n/).filter(Boolean).slice(0, 40);
  for (const line of lines) {
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    if (record.type === "session_info" && String(record.name ?? "").toLowerCase().includes(hint)) return true;
    if (record.type === "message" && record.message?.role === "user") {
      const body = record.message.content;
      const text = typeof body === "string"
        ? body
        : Array.isArray(body) ? body.map((part) => part?.text ?? "").join(" ") : "";
      if (text.trim().toLowerCase().includes(hint)) return true;
    }
  }
  return false;
}

export async function resolvePiSessionForTerminal({
  pane,
  terminal,
  allTerminals = [],
  homeDir,
  fileExists,
  listSessionFiles,
  readSessionHead,
}) {
  const labels = terminal?.labels ?? {};
  const labeledFile = String(labels["pi.session_file"] ?? "").trim();
  const labeledDir = String(labels["pi.session_dir"] ?? "").trim() || null;
  if (labeledFile === "ephemeral") {
    throw new Error("this Pi session is ephemeral and cannot be forked");
  }
  if (labeledFile && labeledFile.startsWith("/") && await fileExists(labeledFile)) {
    return { sessionFile: labeledFile, sessionDir: labeledDir };
  }

  const fgFlags = parsePiArgvFlags(terminal?.foreground?.argv);
  const topFlags = parsePiArgvFlags(terminal?.argv);
  if (fgFlags.noSession || topFlags.noSession) {
    throw new Error("this Pi session is ephemeral and cannot be forked");
  }
  const sessionDir = fgFlags.sessionDir || topFlags.sessionDir || labeledDir || null;
  const flaggedSession = fgFlags.session || topFlags.session;
  if (flaggedSession && flaggedSession.startsWith("/") && await fileExists(flaggedSession)) {
    return { sessionFile: flaggedSession, sessionDir };
  }

  const cwd = normalizePath(terminal?.foreground?.cwd || pane?.cwd || terminal?.cwd);
  if (!cwd) throw new Error("could not determine the Pi session working directory");
  const directory = sessionDir || joinPath(homeDir, ".pi/agent/sessions", encodePiSessionDirName(cwd));
  const files = (await listSessionFiles(directory)).filter(Boolean);
  if (!files.length) {
    throw new Error(`no saved Pi session file was found for ${cwd}`);
  }

  const peersInSameCwd = (allTerminals ?? []).filter((item) =>
    item?.state === "live"
    && isPiTerminal(null, item)
    && pathKey(item.foreground?.cwd || item.cwd) === pathKey(cwd),
  );
  if (peersInSameCwd.length > 1) {
    const hint = extractTitleHint(terminal?.title || pane?.title);
    if (hint && readSessionHead) {
      for (const file of files.slice(0, 8)) {
        const content = await readSessionHead(file);
        if (sessionMatchesHint(content, hint)) return { sessionFile: file, sessionDir };
      }
    }
    throw new Error("multiple Pi sessions share this folder; run /fork-pane in that Pi pane or reload Pi with the terminal-plugin extension so Herdr knows which session belongs to this pane");
  }
  return { sessionFile: files[0], sessionDir };
}

export async function forkFocusedPiSession({
  direction = "right",
  focusedState,
  allPanes,
  allSpaces,
  allTerminals,
  homeDir,
  platform = "macos",
  shell = "",
  getTerminalDetail,
  fileExists,
  listSessionFiles,
  readSessionHead,
  runCommand,
}) {
  if (direction !== "right" && direction !== "down") {
    throw new Error(`unsupported split direction: ${direction}`);
  }
  const pane = (allPanes ?? []).find((item) => item.pane === focusedState?.pane)
    ?? (allPanes ?? []).find((item) => item.focused);
  if (!pane || !pane.terminal) {
    throw new Error("focus a terminal pane running Pi first");
  }
  const space = (allSpaces ?? []).find((item) => (item.tabs ?? []).some((tab) => tab.id === pane.tab));
  if (space?.machine) {
    throw new Error("forking Pi sessions on remote machines is not supported yet");
  }
  const baseTerminal = (allTerminals ?? []).find((item) => item.address === pane.terminal) ?? null;
  const detailed = getTerminalDetail ? await getTerminalDetail(pane.terminal).catch(() => null) : null;
  const terminal = detailed ? { ...(baseTerminal ?? {}), ...detailed } : baseTerminal;

  if (!isPiTerminal(pane, terminal)) {
    throw new Error("focus a pane running a Pi session first");
  }
  if (pane.status === "working" || terminal?.status?.state === "working") {
    throw new Error("Pi is still working; retry once the current turn finishes");
  }

  const { sessionFile, sessionDir } = await resolvePiSessionForTerminal({
    pane,
    terminal,
    allTerminals,
    homeDir,
    fileExists,
    listSessionFiles,
    readSessionHead,
  });

  const piArgs = ["pi", "--fork", sessionFile];
  if (sessionDir) piArgs.push("--session-dir", sessionDir);
  const argv = shellWrapCommand(piArgs, { platform, shell });
  runCommand("pane.split", { direction, pane: pane.pane, argv });
  return { pane: pane.pane, sessionFile, sessionDir, argv };
}

const NEW_SPACE_AGENT_ARGV = {
  pi: ["pi"],
  claude: ["claude"],
  codex: ["codex"],
};

// maps the layout's new_space_agent option to space.new arguments, defaulting to pi
export function newSpaceAgentArgs(options) {
  const raw = typeof options?.new_space_agent === "string"
    ? options.new_space_agent.trim().toLowerCase()
    : "pi";
  if (raw === "shell" || raw === "none" || raw === "off") return {};
  const argv = NEW_SPACE_AGENT_ARGV[raw] ?? NEW_SPACE_AGENT_ARGV.pi;
  return { argv: [...argv] };
}

export function primaryWorktreeIndex(worktrees) {
  const list = Array.isArray(worktrees) ? worktrees : [];
  const index = list.findIndex((item) => Boolean(item?.primary));
  return index >= 0 ? index : 0;
}

// matches a path to its exact or deepest enclosing worktree across registered repositories
export function findWorktreeMatch(repositories, targetPath) {
  const target = normalizePath(targetPath);
  if (!target) return null;
  const targetKey = pathKey(target);
  let best = null;
  let bestLen = -1;
  for (const repository of repositories ?? []) {
    const worktrees = repository?.worktrees ?? [];
    for (let index = 0; index < worktrees.length; index += 1) {
      const worktree = worktrees[index];
      const root = normalizePath(worktree?.path);
      if (!root) continue;
      const rootKey = pathKey(root);
      const exact = rootKey === targetKey;
      const within = !exact && targetKey.startsWith(`${rootKey}/`);
      if (!exact && !within) continue;
      const score = exact ? Number.MAX_SAFE_INTEGER : root.length;
      if (score > bestLen) {
        bestLen = score;
        best = { repositoryPath: repository.path, worktreeIndex: index, worktree };
      }
    }
  }
  return best;
}

// builds selected repositories and base worktree indices for a nested feature
export function computeFeatureBasePlan({ repositories = [], parentFeature = null, preferredBasePath = null, mode = "parent" } = {}) {
  const selectedRepositoryPaths = [];
  const selectedSet = new Set();
  const baseIndex = {};
  let parentWorktreeCount = 0;

  const parentMatchByRepo = new Map();
  for (const worktreePath of parentFeature?.worktrees ?? []) {
    const match = findWorktreeMatch(repositories, worktreePath);
    if (!match) continue;
    const key = pathKey(match.repositoryPath);
    if (!parentMatchByRepo.has(key)) parentMatchByRepo.set(key, match);
  }
  const preferredMatch = findWorktreeMatch(repositories, preferredBasePath);
  if (preferredMatch) {
    parentMatchByRepo.set(pathKey(preferredMatch.repositoryPath), preferredMatch);
  }

  for (const repository of repositories) {
    const key = pathKey(repository.path);
    const parentMatch = parentMatchByRepo.get(key);
    if (!parentMatch) continue;
    parentWorktreeCount += 1;
    if (!selectedSet.has(key)) {
      selectedSet.add(key);
      selectedRepositoryPaths.push(repository.path);
    }
    baseIndex[repository.path] = mode === "primary"
      ? primaryWorktreeIndex(repository.worktrees)
      : parentMatch.worktreeIndex;
  }

  return { selectedRepositoryPaths, baseIndex, parentWorktreeCount };
}

export function resolveParentLabel({ parentId, folders = [], spaces = [], features = [] } = {}) {
  if (!parentId) return "No folder · top-level";
  const folder = folders.find((item) => item.id === parentId);
  if (folder) return `Folder · ${folder.name}`;
  const feature = features.find((item) => item.id === parentId);
  if (feature) return `Feature · ${feature.name}`;
  const space = spaces.find((item) => item.id === parentId);
  if (space) return space.name;
  return "No folder · top-level";
}

const MAX_REMINDER_MS = 365 * 86400000;

export function normalizeFollowUpEntry(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const needsInput = Boolean(raw.needsInput);
  const rawRemindAt = Number(raw.remindAt);
  const remindAt = Number.isFinite(rawRemindAt) && rawRemindAt > 0 ? Math.floor(rawRemindAt) : null;
  const rawNotifiedAt = Number(raw.notifiedAt);
  const notifiedAt = Number.isFinite(rawNotifiedAt) && rawNotifiedAt > 0 ? Math.floor(rawNotifiedAt) : null;
  const note = String(raw.note ?? "").trim().slice(0, 200);
  if (!needsInput && !remindAt) return null;
  return { needsInput, remindAt, note, notifiedAt };
}

export function normalizeFollowUpMap(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const next = {};
  for (const [id, value] of Object.entries(raw)) {
    if (!id) continue;
    const entry = normalizeFollowUpEntry(value);
    if (entry) next[id] = entry;
  }
  return next;
}

// parses hours ("2", "1.5"), unit strings ("45m", "2h 30m", "1d"), or "tomorrow"
export function parseReminderDuration(input, now = Date.now()) {
  const raw = String(input ?? "").trim().toLowerCase();
  if (!raw) return null;

  if (raw === "tomorrow" || raw === "tomorrow morning" || raw === "tmrw") {
    const target = new Date(now);
    target.setDate(target.getDate() + 1);
    target.setHours(9, 0, 0, 0);
    const remindAt = target.getTime();
    const durationMs = remindAt - now;
    return durationMs > 0 ? { remindAt, durationMs, label: "Tomorrow 9am" } : null;
  }

  if (raw === "later" || raw === "this afternoon") {
    const durationMs = 3 * 3600000;
    return { remindAt: now + durationMs, durationMs, label: "3h" };
  }

  // bare numbers default to hours ("remind me in X hours")
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const hours = Number(raw);
    if (!Number.isFinite(hours) || hours <= 0) return null;
    const durationMs = Math.round(hours * 3600000);
    if (durationMs < 60000 || durationMs > MAX_REMINDER_MS) return null;
    return { remindAt: now + durationMs, durationMs, label: formatDurationCompact(durationMs) };
  }

  const cleaned = raw.replace(/^in\s+/, "").replace(/,/g, " ").trim();
  const tokenPattern = /(\d+(?:\.\d+)?)\s*(d|day|days|h|hr|hrs|hour|hours|m|min|mins|minute|minutes)\b/g;
  let totalMs = 0;
  let matchedLength = 0;
  let match;
  while ((match = tokenPattern.exec(cleaned)) !== null) {
    const value = Number(match[1]);
    if (!Number.isFinite(value) || value <= 0) return null;
    const unit = match[2];
    if (unit.startsWith("d")) totalMs += value * 86400000;
    else if (unit.startsWith("h")) totalMs += value * 3600000;
    else totalMs += value * 60000;
    matchedLength += match[0].length;
  }
  const leftovers = cleaned.replace(tokenPattern, "").replace(/\band\b/g, "").trim();
  if (!matchedLength || leftovers) return null;

  const durationMs = Math.round(totalMs);
  if (durationMs < 60000 || durationMs > MAX_REMINDER_MS) return null;
  return { remindAt: now + durationMs, durationMs, label: formatDurationCompact(durationMs) };
}

function formatDurationCompact(ms) {
  const minutes = Math.max(1, Math.round(ms / 60000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMins = minutes % 60;
  if (hours < 24) return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

export function formatReminderBadge(remindAt, now = Date.now()) {
  const ts = Number(remindAt);
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const diff = ts - now;
  if (diff <= 0) return "Due";
  const minutes = Math.ceil(diff / 60000);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(diff / 3600000);
  if (hours < 24) return `${Math.max(1, hours)}h`;
  return `${Math.max(1, Math.round(diff / 86400000))}d`;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

export function formatReminderDetail(remindAt, now = Date.now()) {
  const ts = Number(remindAt);
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const diff = ts - now;
  if (diff <= 0) {
    const ago = formatActivityAge(-diff);
    return !ago || ago === "<1m" ? "Due now" : `Due ${ago} ago`;
  }
  const target = new Date(ts);
  const current = new Date(now);
  const timeStr = `${pad2(target.getHours())}:${pad2(target.getMinutes())}`;
  const sameDay = target.getFullYear() === current.getFullYear()
    && target.getMonth() === current.getMonth()
    && target.getDate() === current.getDate();
  const tomorrow = new Date(current);
  tomorrow.setDate(tomorrow.getDate() + 1);
  const isTomorrow = target.getFullYear() === tomorrow.getFullYear()
    && target.getMonth() === tomorrow.getMonth()
    && target.getDate() === tomorrow.getDate();
  const when = sameDay
    ? `at ${timeStr}`
    : isTomorrow
      ? `tomorrow at ${timeStr}`
      : `${target.getMonth() + 1}/${target.getDate()} at ${timeStr}`;
  return `In ${formatDurationCompact(diff)} (${when})`;
}

export function summarizeFollowUps(entries, now = Date.now()) {
  let needsInputCount = 0;
  let dueCount = 0;
  let scheduledCount = 0;
  let nextRemindAt = null;
  const notes = [];
  for (const raw of entries ?? []) {
    const entry = normalizeFollowUpEntry(raw);
    if (!entry) continue;
    if (entry.needsInput) needsInputCount += 1;
    if (entry.remindAt) {
      if (entry.remindAt <= now) dueCount += 1;
      else {
        scheduledCount += 1;
        if (nextRemindAt === null || entry.remindAt < nextRemindAt) nextRemindAt = entry.remindAt;
      }
    }
    if (entry.note) notes.push(entry.note);
  }
  return {
    needsInput: needsInputCount > 0,
    needsInputCount,
    due: dueCount > 0,
    dueCount,
    nextRemindAt,
    scheduledCount,
    notes,
  };
}

// returns due un-notified reminders and an updated followUp map with notifiedAt stamped
export function collectDueReminders(items, followUps, now = Date.now()) {
  const normalized = normalizeFollowUpMap(followUps);
  const byId = new Map((items ?? []).filter((item) => item?.id).map((item) => [item.id, item]));
  const due = [];
  let changed = false;
  const nextFollowUps = { ...normalized };
  for (const [id, entry] of Object.entries(normalized)) {
    if (!entry.remindAt || entry.remindAt > now) continue;
    if (entry.notifiedAt && entry.notifiedAt >= entry.remindAt) continue;
    const item = byId.get(id);
    if (!item) continue;
    due.push({ id, name: item.name || id, remindAt: entry.remindAt, note: entry.note });
    nextFollowUps[id] = { ...entry, notifiedAt: now };
    changed = true;
  }
  return { due, changed, nextFollowUps };
}

const AGENT_URGENCY = { blocked: 4, working: 3, done: 2, idle: 1 };
const AGENT_STATUS_FALLBACK = {
  blocked: "Needs input",
  working: "Working…",
  done: "Ready for input",
  idle: "Idle",
};

export function featureSpaceLayoutFlags(options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  return {
    showAgentSummary: opts.space_agent_summary !== false,
    showAgentIndicator: opts.space_agent_indicator !== false,
    collapseOnlyRollups: opts.collapse_only_rollups !== false,
  };
}

// strips leading status glyphs and redundant "pi: <branch> — " prefixes so the 1-line summary shows the task
export function cleanAgentSummaryText(agent) {
  const fallback = AGENT_STATUS_FALLBACK[agent?.status] ?? "Active";
  const rawTitle = String(agent?.title ?? "").replace(/\s+/g, " ").trim();
  const programName = String(agent?.program?.name ?? "").trim().toLowerCase();
  const programKey = String(agent?.program?.key ?? agent?.app ?? "").trim().toLowerCase();

  let cleaned = rawTitle
    .replace(/^(?:\[\s*[!.*✓]\s*\]\s*|[✋⏳✓✔●○◐◑◒◓✳✦⚡π]\uFE0F?\s*)+/u, "")
    .trim();

  // bare "π - <dir>" or "pi - <dir>" has no prompt summary yet
  if (/^(?:-\s+)?[^\s]+$/.test(cleaned) && /^π\s*-/u.test(rawTitle)) {
    cleaned = "";
  }

  // extract the prompt/task after "pi: <branch> — <task>"
  const prefixed = cleaned.match(/^(?:pi|claude|codex|opencode|cursor)\s*:\s*(.+)$/i);
  if (prefixed) {
    const rest = prefixed[1].trim();
    const dashIndex = rest.indexOf(" — ");
    cleaned = dashIndex >= 0 ? rest.slice(dashIndex + 3).trim() : "";
  }

  const lower = cleaned.toLowerCase();
  const looksLikePath = /^[~/]|^[A-Za-z]:\\/.test(cleaned);
  const isRedundant = !cleaned
    || looksLikePath
    || lower === programName
    || lower === programKey
    || lower === String(agent?.address ?? "").toLowerCase()
    || lower === String(agent?.space_name ?? "").trim().toLowerCase()
    || /^\d+$/.test(cleaned);

  if (!isRedundant) return cleaned;
  const paneName = String(agent?.pane_name ?? "").trim();
  if (paneName && paneName.toLowerCase() !== programName && paneName.toLowerCase() !== programKey) {
    return paneName;
  }
  return fallback;
}

// builds fallback `gh pr view <ref>` targets when a local branch name differs from its PR branch
export function fallbackPullRequestRefs(branch, upstreamMerge = "") {
  const local = String(branch ?? "").trim();
  const merge = String(upstreamMerge ?? "").trim();
  const refs = [];
  const add = (value) => {
    const clean = String(value ?? "").trim();
    if (clean && !refs.includes(clean)) refs.push(clean);
  };
  const pullMatch = merge.match(/^refs\/pull\/(\d+)\/head$/);
  if (pullMatch) add(pullMatch[1]);
  const headMatch = merge.match(/^refs\/heads\/(.+)$/);
  if (headMatch) {
    const remoteBranch = headMatch[1].trim();
    if (remoteBranch && remoteBranch !== local && shouldCheckBranchPR(remoteBranch)) {
      add(remoteBranch);
    }
  }
  const localPullMatch = local.match(/^pr\/(\d+)(?:-|$)/);
  if (localPullMatch) add(localPullMatch[1]);
  return refs;
}

// picks the highest-priority agent in a space for the 1-line summary and status indicator
export function summarizeSpaceAgents(spaceAgents = []) {
  const list = (spaceAgents ?? []).filter(Boolean);
  if (!list.length) return null;
  const sorted = [...list].sort((a, b) =>
    (AGENT_URGENCY[b.status] ?? 0) - (AGENT_URGENCY[a.status] ?? 0)
    || Number(b.seq ?? 0) - Number(a.seq ?? 0),
  );
  const primary = sorted[0];
  let workingCount = 0;
  let blockedCount = 0;
  for (const item of list) {
    if (item.status === "working") workingCount += 1;
    else if (item.status === "blocked") blockedCount += 1;
  }
  return {
    primary,
    status: primary.status ?? "idle",
    count: list.length,
    extraCount: Math.max(0, list.length - 1),
    workingCount,
    blockedCount,
    text: cleanAgentSummaryText(primary),
    program: primary.program ?? null,
    pane: primary.pane ?? null,
  };
}
