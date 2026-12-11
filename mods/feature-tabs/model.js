// pure navigation-history and attention-inbox helpers for feature-tabs

export const MAX_HISTORY_ENTRIES = 50;
export const PREFERENCES_KEY = "feature-spaces.preferences";
export const FEATURE_META_KEY = "feature-spaces.feature-meta";
export const NAV_HISTORY_SHARED_KEY = "feature-tabs.nav-history";
export const NAV_LOCK_SHARED_KEY = "feature-tabs.nav-lock";

export function normalizePath(value) {
  return String(value ?? "").replace(/\\/g, "/").trim().replace(/\/+$/, "");
}

export function pathKey(value) {
  const clean = normalizePath(value);
  return clean.startsWith("/private/") ? clean.slice("/private".length) : clean;
}

export function createHistoryState(raw = null) {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.entries)) {
    return { entries: [], cursor: -1 };
  }
  const entries = raw.entries
    .filter((entry) => entry && typeof entry === "object" && typeof entry.spaceId === "string" && entry.spaceId.trim())
    .map((entry) => ({
      spaceId: entry.spaceId,
      tabId: typeof entry.tabId === "string" && entry.tabId.trim() ? entry.tabId : null,
      spaceName: String(entry.spaceName ?? "").trim(),
      tabName: String(entry.tabName ?? "").trim(),
      at: Number.isFinite(Number(entry.at)) ? Number(entry.at) : 0,
    }))
    .slice(-MAX_HISTORY_ENTRIES);
  if (!entries.length) return { entries: [], cursor: -1 };
  const rawCursor = Number(raw.cursor);
  const cursor = Number.isInteger(rawCursor) && rawCursor >= 0 && rawCursor < entries.length
    ? rawCursor
    : entries.length - 1;
  return { entries, cursor };
}

// records a live space/tab visit, truncating forward history when branching from an earlier cursor
export function recordVisit(state, visit, { maxEntries = MAX_HISTORY_ENTRIES } = {}) {
  const spaceId = typeof visit?.spaceId === "string" && visit.spaceId.trim() ? visit.spaceId : null;
  if (!spaceId) return { state, changed: false };
  const tabId = typeof visit?.tabId === "string" && visit.tabId.trim() ? visit.tabId : null;
  const entry = {
    spaceId,
    tabId,
    spaceName: String(visit?.spaceName ?? "").trim(),
    tabName: String(visit?.tabName ?? "").trim(),
    at: Number.isFinite(Number(visit?.at)) ? Number(visit.at) : Date.now(),
  };

  const base = createHistoryState(state);
  const current = base.cursor >= 0 ? base.entries[base.cursor] : null;
  if (current && current.spaceId === entry.spaceId && current.tabId === entry.tabId) {
    const metadataChanged = current.spaceName !== entry.spaceName || current.tabName !== entry.tabName;
    if (!metadataChanged) return { state: base, changed: false };
    const nextEntries = base.entries.slice();
    nextEntries[base.cursor] = { ...current, spaceName: entry.spaceName, tabName: entry.tabName };
    return { state: { entries: nextEntries, cursor: base.cursor }, changed: true };
  }

  let nextEntries = base.cursor >= 0 ? base.entries.slice(0, base.cursor + 1) : [];
  nextEntries.push(entry);
  if (nextEntries.length > maxEntries) {
    nextEntries = nextEntries.slice(nextEntries.length - maxEntries);
  }
  return {
    state: { entries: nextEntries, cursor: nextEntries.length - 1 },
    changed: true,
  };
}

function resolveLiveTarget(entry, spaceById, currentSpaceId, currentTabId) {
  const space = spaceById.get(entry.spaceId);
  if (!space) return null;
  const tabs = Array.isArray(space.tabs) ? space.tabs : [];
  const matchedTab = entry.tabId ? tabs.find((item) => item.id === entry.tabId) ?? null : null;
  const effectiveTab = matchedTab ?? tabs.find((item) => item.active) ?? tabs[0] ?? null;
  const resolvedTabId = effectiveTab?.id ?? null;
  if (space.id === currentSpaceId && resolvedTabId === currentTabId) return null;
  return { space, tab: effectiveTab, tabId: resolvedTabId };
}

// finds the nearest live previous or next history location relative to cursor
export function findHistoryStep(state, liveSpaces, direction, current = null) {
  const base = createHistoryState(state);
  if (!base.entries.length || base.cursor < 0) return null;
  const step = direction < 0 ? -1 : 1;
  const spaceById = new Map((liveSpaces ?? []).map((space) => [space.id, space]));
  const activeSpace = (liveSpaces ?? []).find((space) => space.active) ?? null;
  const activeTab = activeSpace?.tabs?.find((tab) => tab.active) ?? null;
  const currentSpaceId = current?.spaceId ?? activeSpace?.id ?? null;
  const currentTabId = current?.tabId ?? activeTab?.id ?? null;

  for (let index = base.cursor + step; index >= 0 && index < base.entries.length; index += step) {
    const entry = base.entries[index];
    const resolved = resolveLiveTarget(entry, spaceById, currentSpaceId, currentTabId);
    if (resolved) {
      return {
        index,
        entry,
        space: resolved.space,
        tab: resolved.tab,
        spaceId: resolved.space.id,
        tabId: resolved.tabId,
      };
    }
  }
  return null;
}

export function findBackTarget(state, liveSpaces, current = null) {
  return findHistoryStep(state, liveSpaces, -1, current);
}

export function findForwardTarget(state, liveSpaces, current = null) {
  return findHistoryStep(state, liveSpaces, 1, current);
}

// returns deduplicated live history visits ordered most-recent first for the history picker
export function recentHistoryItems(state, liveSpaces, { limit = 25, labelForTab = null } = {}) {
  const base = createHistoryState(state);
  const spaceById = new Map((liveSpaces ?? []).map((space) => [space.id, space]));
  const activeSpace = (liveSpaces ?? []).find((space) => space.active) ?? null;
  const activeTab = activeSpace?.tabs?.find((tab) => tab.active) ?? null;
  const seen = new Set();
  const items = [];

  for (let index = base.entries.length - 1; index >= 0; index -= 1) {
    const entry = base.entries[index];
    const space = spaceById.get(entry.spaceId);
    if (!space) continue;
    const tabs = Array.isArray(space.tabs) ? space.tabs : [];
    const matchedTab = entry.tabId ? tabs.find((item) => item.id === entry.tabId) ?? null : null;
    const effectiveTab = matchedTab ?? tabs.find((item) => item.active) ?? tabs[0] ?? null;
    const key = `${space.id}::${effectiveTab?.id ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const liveTabName = effectiveTab
      ? (typeof labelForTab === "function" ? labelForTab(effectiveTab) : (effectiveTab.name || entry.tabName || "Tab"))
      : (entry.tabName || "");
    const isCurrent = Boolean(
      activeSpace && space.id === activeSpace.id
      && (!effectiveTab || !activeTab || effectiveTab.id === activeTab.id),
    );
    items.push({
      key,
      historyIndex: index,
      spaceId: space.id,
      tabId: effectiveTab?.id ?? null,
      spaceName: space.name || entry.spaceName || "Space",
      tabName: liveTabName,
      at: entry.at,
      isCurrent,
      isCursor: index === base.cursor,
    });
    if (items.length >= limit) break;
  }
  return items;
}

export function formatRelativeAge(timestamp, now = Date.now()) {
  const value = Number(timestamp);
  if (!Number.isFinite(value) || value <= 0) return "";
  const elapsed = Math.max(0, now - value);
  if (elapsed < 60_000) return "just now";
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

export function formatDueAge(remindAt, now = Date.now()) {
  const ms = Math.max(0, now - Number(remindAt));
  if (ms < 60_000) return "Due now";
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `Due ${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `Due ${hours}h ago`;
  return `Due ${Math.floor(hours / 24)}d ago`;
}

export function formatInDuration(remindAt, now = Date.now()) {
  const ms = Math.max(0, Number(remindAt) - now);
  if (ms < 60_000) return "<1m";
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

// strips leading status icons and redundant "pi: branch — " prefix from agent titles
export function cleanAgentTitle(agent) {
  const statusFallback = {
    blocked: "Waiting for input",
    working: "Working…",
    done: "Finished running",
    idle: "Idle",
  };
  const fallback = statusFallback[agent?.status] ?? "Needs attention";
  const raw = String(agent?.title ?? "").trim();
  let cleaned = raw
    .replace(/^\[[!.*✓]\]\s*/u, "")
    .replace(/^(?:[✋⏳✓✔●○◐◑◒◓✳✦⚡π]\uFE0F?\s*)+/u, "")
    .trim();
  if (/^(?:π|pi)\s*-\s*/i.test(cleaned)) cleaned = "";
  const prefixed = cleaned.match(/^(?:pi|claude|codex|opencode|cursor)\s*:\s*[^—–|]+?\s+[—–]\s+(.+)$/i);
  if (prefixed) cleaned = prefixed[1].trim();
  const programName = String(agent?.program?.name ?? "").trim().toLowerCase();
  const programKey = String(agent?.program?.key ?? "").trim().toLowerCase();
  const lower = cleaned.toLowerCase();
  const redundant = !cleaned
    || /^[~/]|^[A-Za-z]:\\/.test(cleaned)
    || lower === programName
    || lower === programKey
    || lower === String(agent?.address ?? "").toLowerCase()
    || lower === String(agent?.space_name ?? "").trim().toLowerCase()
    || /^\d+$/.test(cleaned);
  if (!redundant) return cleaned;
  const paneName = String(agent?.pane_name ?? "").trim();
  if (paneName && paneName.toLowerCase() !== programName && paneName.toLowerCase() !== programKey) return paneName;
  return fallback;
}

function findFeatureTargetSpace(feature, liveSpaces, allPanes) {
  if (!feature) return { space: null, fallbackPath: null };
  const candidatePaths = [
    ...(Array.isArray(feature.worktrees) ? feature.worktrees : []),
    ...(feature.rootPath ? [feature.rootPath] : []),
  ].map(pathKey).filter(Boolean);
  if (!candidatePaths.length) return { space: null, fallbackPath: null };

  const tabToSpace = new Map();
  for (const space of liveSpaces ?? []) {
    for (const tab of space.tabs ?? []) tabToSpace.set(tab.id, space);
  }
  const cwdsBySpace = new Map();
  for (const pane of allPanes ?? []) {
    const space = tabToSpace.get(pane.tab);
    if (!space || !pane.cwd) continue;
    const list = cwdsBySpace.get(space.id) ?? [];
    list.push(pathKey(pane.cwd));
    cwdsBySpace.set(space.id, list);
  }

  for (const target of candidatePaths) {
    for (const space of liveSpaces ?? []) {
      const locs = [pathKey(space.folder), ...(cwdsBySpace.get(space.id) ?? [])].filter(Boolean);
      if (locs.some((loc) => loc === target || loc.startsWith(`${target}/`))) {
        return { space, fallbackPath: feature.worktrees?.[0] ?? feature.rootPath ?? null };
      }
    }
  }
  return { space: null, fallbackPath: feature.worktrees?.[0] ?? feature.rootPath ?? null };
}

// collects all agents, spaces, and feature groups currently needing attention, ranked by urgency
export function buildAttentionItems({
  spaces: liveSpaces = [],
  panes: allPanes = [],
  agents: liveAgents = [],
  preferences = {},
  features = [],
  now = Date.now(),
} = {}) {
  const spaceById = new Map((liveSpaces ?? []).map((space) => [space.id, space]));
  const featureById = new Map((features ?? []).map((feature) => [feature.id, feature]));
  const spaceColors = preferences?.spaceColors && typeof preferences.spaceColors === "object" ? preferences.spaceColors : {};
  const featureColors = preferences?.featureColors && typeof preferences.featureColors === "object" ? preferences.featureColors : {};
  const spaceFollowUps = preferences?.spaceFollowUps && typeof preferences.spaceFollowUps === "object" ? preferences.spaceFollowUps : {};
  const featureFollowUps = preferences?.featureFollowUps && typeof preferences.featureFollowUps === "object" ? preferences.featureFollowUps : {};

  const dueReminders = [];
  const blockedAgents = [];
  const needsInput = [];
  const doneAgents = [];
  const upcomingList = [];

  // 1. feature group follow-ups (due reminders + manual needs input + upcoming)
  for (const [featureId, raw] of Object.entries(featureFollowUps)) {
    if (!raw || typeof raw !== "object") continue;
    const feature = featureById.get(featureId) ?? null;
    if (!feature) continue;
    const remindAt = Number.isFinite(Number(raw.remindAt)) && Number(raw.remindAt) > 0 ? Number(raw.remindAt) : null;
    const flagNeedsInput = Boolean(raw.needsInput);
    const note = String(raw.note ?? "").trim();
    const target = findFeatureTargetSpace(feature, liveSpaces, allPanes);
    const color = featureColors[featureId] ?? null;

    if (remindAt && remindAt <= now) {
      dueReminders.push({
        id: `due:feature:${featureId}`,
        kind: "due-reminder",
        targetType: "feature",
        targetId: featureId,
        title: feature.name,
        subtitle: "Feature group",
        detail: note || formatDueAge(remindAt, now),
        note,
        alsoNeedsInput: flagNeedsInput,
        since: remindAt,
        ageLabel: formatDueAge(remindAt, now),
        spaceId: target.space?.id ?? null,
        fallbackPath: target.fallbackPath,
        fallbackName: feature.name,
        color,
      });
    } else {
      if (remindAt && remindAt > now) {
        upcomingList.push({ title: feature.name, remindAt, inLabel: formatInDuration(remindAt, now) });
      }
      if (flagNeedsInput) {
        needsInput.push({
          id: `input:feature:${featureId}`,
          kind: "needs-input",
          targetType: "feature",
          targetId: featureId,
          title: feature.name,
          subtitle: "Feature group",
          detail: note || "Marked as needs input",
          note,
          spaceId: target.space?.id ?? null,
          fallbackPath: target.fallbackPath,
          fallbackName: feature.name,
          color,
        });
      }
    }
  }

  // 2. space follow-ups (due reminders + manual needs input + upcoming)
  for (const [spaceId, raw] of Object.entries(spaceFollowUps)) {
    if (!raw || typeof raw !== "object") continue;
    const space = spaceById.get(spaceId);
    if (!space) continue;
    const remindAt = Number.isFinite(Number(raw.remindAt)) && Number(raw.remindAt) > 0 ? Number(raw.remindAt) : null;
    const flagNeedsInput = Boolean(raw.needsInput);
    const note = String(raw.note ?? "").trim();
    const color = spaceColors[spaceId] ?? null;

    if (remindAt && remindAt <= now) {
      dueReminders.push({
        id: `due:space:${spaceId}`,
        kind: "due-reminder",
        targetType: "space",
        targetId: spaceId,
        title: space.name,
        subtitle: "Space",
        detail: note || formatDueAge(remindAt, now),
        note,
        alsoNeedsInput: flagNeedsInput,
        since: remindAt,
        ageLabel: formatDueAge(remindAt, now),
        spaceId: space.id,
        color,
      });
    } else {
      if (remindAt && remindAt > now) {
        upcomingList.push({ title: space.name, remindAt, inLabel: formatInDuration(remindAt, now) });
      }
      if (flagNeedsInput) {
        needsInput.push({
          id: `input:space:${spaceId}`,
          kind: "needs-input",
          targetType: "space",
          targetId: spaceId,
          title: space.name,
          subtitle: "Space",
          detail: note || "Marked as needs input",
          note,
          spaceId: space.id,
          color,
        });
      }
    }
  }

  // 3. live agents waiting for input (blocked) or finished running (done)
  for (const agent of liveAgents ?? []) {
    if (!agent || (agent.status !== "blocked" && agent.status !== "done")) continue;
    const space = spaceById.get(agent.space);
    const spaceName = space?.name || agent.space_name || "Space";
    const entry = {
      id: `agent:${agent.pane ?? agent.address}`,
      kind: agent.status === "blocked" ? "agent-blocked" : "agent-done",
      title: spaceName,
      subtitle: agent.program?.name || agent.app || "Agent",
      detail: cleanAgentTitle(agent),
      program: agent.program ?? null,
      paneId: agent.pane ?? null,
      spaceId: agent.space ?? null,
      tabId: agent.tab ?? null,
      since: Number(agent.since ?? 0),
      ageLabel: agent.since ? formatRelativeAge(agent.since, now) : "",
      color: spaceColors[agent.space] ?? null,
    };
    if (agent.status === "blocked") blockedAgents.push(entry);
    else doneAgents.push(entry);
  }

  dueReminders.sort((a, b) => a.since - b.since);
  blockedAgents.sort((a, b) => (b.since || 0) - (a.since || 0));
  needsInput.sort((a, b) => a.title.localeCompare(b.title));
  doneAgents.sort((a, b) => (b.since || 0) - (a.since || 0));
  upcomingList.sort((a, b) => a.remindAt - b.remindAt);

  const groups = [
    { key: "due-reminder", label: "Reminders due", items: dueReminders },
    { key: "agent-blocked", label: "Agents waiting for input", items: blockedAgents },
    { key: "needs-input", label: "Marked needs input", items: needsInput },
    { key: "agent-done", label: "Finished running", items: doneAgents },
  ].filter((group) => group.items.length > 0);

  const items = groups.flatMap((group) => group.items);
  const urgent = dueReminders.length + blockedAgents.length + needsInput.length;
  return {
    items,
    groups,
    counts: {
      total: items.length,
      urgent,
      dueReminders: dueReminders.length,
      blockedAgents: blockedAgents.length,
      needsInput: needsInput.length,
      doneAgents: doneAgents.length,
    },
    upcoming: {
      count: upcomingList.length,
      next: upcomingList[0] ?? null,
    },
  };
}

function normalizeFollowUpEntry(raw) {
  if (!raw || typeof raw !== "object") return null;
  const needsInput = Boolean(raw.needsInput);
  const remindAt = Number.isFinite(Number(raw.remindAt)) && Number(raw.remindAt) > 0 ? Math.round(Number(raw.remindAt)) : null;
  const note = String(raw.note ?? "").trim().slice(0, 200);
  const notifiedAt = remindAt && Number.isFinite(Number(raw.notifiedAt)) && Number(raw.notifiedAt) > 0
    ? Math.round(Number(raw.notifiedAt))
    : null;
  if (!needsInput && !remindAt) return null;
  return { needsInput, remindAt, note, notifiedAt };
}

// returns updated preferences with a target's reminder or needsInput flag cleared
export function clearFollowUpInPreferences(prefs, targetType, targetId, { clearNeedsInput = false, clearReminder = false } = {}) {
  const base = prefs && typeof prefs === "object" && !Array.isArray(prefs) ? prefs : {};
  const key = targetType === "feature" ? "featureFollowUps" : "spaceFollowUps";
  const map = base[key] && typeof base[key] === "object" ? { ...base[key] } : {};
  const existing = map[targetId];
  if (!existing) return base;
  const nextNeedsInput = clearNeedsInput ? false : Boolean(existing.needsInput);
  const nextRemindAt = clearReminder ? null : existing.remindAt;
  const updated = normalizeFollowUpEntry({
    ...existing,
    needsInput: nextNeedsInput,
    remindAt: nextRemindAt,
    notifiedAt: clearReminder ? null : existing.notifiedAt,
    note: !nextNeedsInput && !nextRemindAt ? "" : existing.note,
  });
  if (updated) map[targetId] = updated;
  else delete map[targetId];
  return { ...base, [key]: map };
}

// returns updated preferences with a target's reminder snoozed by deltaMs
export function snoozeReminderInPreferences(prefs, targetType, targetId, deltaMs, now = Date.now()) {
  const base = prefs && typeof prefs === "object" && !Array.isArray(prefs) ? prefs : {};
  const key = targetType === "feature" ? "featureFollowUps" : "spaceFollowUps";
  const map = base[key] && typeof base[key] === "object" ? { ...base[key] } : {};
  const existing = map[targetId] ?? { needsInput: false, remindAt: null, note: "", notifiedAt: null };
  const updated = normalizeFollowUpEntry({
    ...existing,
    remindAt: now + Math.max(60_000, Number(deltaMs) || 3_600_000),
    notifiedAt: null,
  });
  if (updated) map[targetId] = updated;
  return { ...base, [key]: map };
}
