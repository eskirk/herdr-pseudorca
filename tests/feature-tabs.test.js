import test from "node:test";
import assert from "node:assert/strict";
import {
  buildAttentionItems,
  clearFollowUpInPreferences,
  createHistoryState,
  findBackTarget,
  findForwardTarget,
  formatRelativeAge,
  recentHistoryItems,
  recordVisit,
  snoozeReminderInPreferences,
} from "../mods/feature-tabs/model.js";

test("records navigation history, deduplicates active visits, truncates forward tail, and skips closed spaces", () => {
  const liveSpaces = [
    { id: "sp1", name: "Alpha", active: false, tabs: [{ id: "t1", name: "Pi", active: true }, { id: "t2", name: "Shell", active: false }] },
    { id: "sp2", name: "Beta", active: false, tabs: [{ id: "t3", name: "Pi", active: true }] },
    { id: "sp3", name: "Gamma", active: true, tabs: [{ id: "t4", name: "Docs", active: true }] },
  ];

  let state = createHistoryState(null);
  state = recordVisit(state, { spaceId: "sp1", tabId: "t1", spaceName: "Alpha", tabName: "Pi", at: 1000 }).state;
  // identical consecutive visit does not push a duplicate
  const repeat = recordVisit(state, { spaceId: "sp1", tabId: "t1", spaceName: "Alpha", tabName: "Pi", at: 2000 });
  assert.equal(repeat.changed, false);
  assert.equal(repeat.state.entries.length, 1);

  state = recordVisit(state, { spaceId: "sp1", tabId: "t2", spaceName: "Alpha", tabName: "Shell", at: 2000 }).state;
  state = recordVisit(state, { spaceId: "sp-closed", tabId: "tx", spaceName: "Deleted", tabName: "Pi", at: 3000 }).state;
  state = recordVisit(state, { spaceId: "sp2", tabId: "t3", spaceName: "Beta", tabName: "Pi", at: 4000 }).state;
  state = recordVisit(state, { spaceId: "sp3", tabId: "t4", spaceName: "Gamma", tabName: "Docs", at: 5000 }).state;
  assert.equal(state.cursor, 4);

  // step back from sp3 -> sp2
  const back1 = findBackTarget(state, liveSpaces);
  assert.equal(back1.spaceId, "sp2");
  assert.equal(back1.tabId, "t3");
  state = { ...state, cursor: back1.index };

  // step back from sp2 skips closed sp-closed -> sp1/t2
  const back2 = findBackTarget(state, liveSpaces, { spaceId: "sp2", tabId: "t3" });
  assert.equal(back2.spaceId, "sp1");
  assert.equal(back2.tabId, "t2");

  // step forward from sp2 -> sp3
  const fwd = findForwardTarget(state, liveSpaces, { spaceId: "sp2", tabId: "t3" });
  assert.equal(fwd.spaceId, "sp3");
  assert.equal(fwd.tabId, "t4");

  // visiting a new tab while cursor is mid-stack truncates forward tail
  state = recordVisit(state, { spaceId: "sp1", tabId: "t1", spaceName: "Alpha", tabName: "Pi", at: 6000 }).state;
  assert.equal(findForwardTarget(state, liveSpaces, { spaceId: "sp1", tabId: "t1" }), null);

  // recent list deduplicates most-recent-first and omits closed spaces
  const recent = recentHistoryItems(state, liveSpaces);
  assert.deepEqual(
    recent.map((item) => `${item.spaceId}:${item.tabId}`),
    ["sp1:t1", "sp2:t3", "sp1:t2"],
  );
  assert.equal(formatRelativeAge(1000, 1000 + 45_000), "just now");
  assert.equal(formatRelativeAge(1000, 1000 + 3 * 60_000), "3m ago");
  assert.equal(formatRelativeAge(1000, 1000 + 2 * 3_600_000), "2h ago");
});

test("builds grouped attention inbox across due reminders, blocked agents, needs input, finished agents, and upcoming reminders", () => {
  const now = 1_700_000_000_000;
  const spaces = [
    { id: "sp1", name: "DOCS", folder: "/work/docs/pr-231", tabs: [{ id: "tb1", active: true }] },
    { id: "sp2", name: "HERDR DEV", folder: "/work/herdr-pseudorca", tabs: [{ id: "tb2", active: true }] },
    { id: "sp3", name: "SCHEMA", folder: "/work/api/schema", tabs: [{ id: "tb3", active: true }] },
  ];
  const panes = [
    { id: "p1", tab: "tb1", cwd: "/work/docs/pr-231" },
    { id: "p2", tab: "tb2", cwd: "/work/herdr-pseudorca" },
  ];
  const features = [
    { id: "feat1", name: "DOCS REFRESH", rootPath: "/features/docs-refresh", worktrees: ["/work/docs/pr-231"] },
    { id: "feat2", name: "CLEANUP", rootPath: "/features/cleanup", worktrees: ["/work/cleanup"] },
  ];
  const preferences = {
    spaceFollowUps: {
      sp1: { needsInput: true, remindAt: now - 15 * 60_000, note: "check docs review", notifiedAt: now - 15 * 60_000 },
      sp2: { needsInput: true, remindAt: null, note: "reply on PR", notifiedAt: null },
      sp3: { needsInput: false, remindAt: now + 90 * 60_000, note: "recheck CI", notifiedAt: null },
    },
    featureFollowUps: {
      feat1: { needsInput: true, remindAt: null, note: "", notifiedAt: null },
      feat2: { needsInput: false, remindAt: now - 5 * 60_000, note: "merge cleanup", notifiedAt: now - 5 * 60_000 },
    },
  };
  const agents = [
    { address: "t1", pane: "p1", space: "sp1", space_name: "DOCS", tab: "tb1", status: "blocked", since: now - 120_000, title: "✋ pi: pr-231 — approve git push?", program: { key: "pi", name: "Pi" } },
    { address: "t2", pane: "p2", space: "sp2", space_name: "HERDR DEV", tab: "tb2", status: "done", since: now - 60_000, title: "✓ pi: main — tests passed", program: { key: "pi", name: "Pi" } },
    { address: "t3", pane: "p3", space: "sp3", space_name: "SCHEMA", tab: "tb3", status: "working", since: now - 10_000, title: "⏳ pi: schema — building", program: { key: "pi", name: "Pi" } },
  ];

  const inbox = buildAttentionItems({ spaces, panes, agents, preferences, features, now });
  assert.deepEqual(inbox.groups.map((g) => g.key), ["due-reminder", "agent-blocked", "needs-input", "agent-done"]);
  assert.equal(inbox.counts.dueReminders, 2);
  assert.equal(inbox.counts.blockedAgents, 1);
  assert.equal(inbox.counts.needsInput, 2);
  assert.equal(inbox.counts.doneAgents, 1);
  assert.equal(inbox.counts.urgent, 5);
  assert.equal(inbox.counts.total, 6);

  // sp1 had both due reminder AND needsInput: appears once under due-reminder with alsoNeedsInput=true
  const sp1Due = inbox.groups[0].items.find((item) => item.targetId === "sp1");
  assert.equal(sp1Due.alsoNeedsInput, true);
  assert.equal(sp1Due.detail, "check docs review");

  // feat1 resolves to its open worktree space sp1; feat2 falls back to its worktree path
  const feat1Input = inbox.groups[2].items.find((item) => item.targetId === "feat1");
  assert.equal(feat1Input.spaceId, "sp1");
  const feat2Due = inbox.groups[0].items.find((item) => item.targetId === "feat2");
  assert.equal(feat2Due.spaceId, null);
  assert.equal(feat2Due.fallbackPath, "/work/cleanup");

  // upcoming future reminder tracked in footer metadata without inflating badge count
  assert.equal(inbox.upcoming.count, 1);
  assert.equal(inbox.upcoming.next.title, "SCHEMA");

  // clearing reminder on sp1 keeps its needsInput flag intact; snoozing pushes remindAt forward
  const afterClearReminder = clearFollowUpInPreferences(preferences, "space", "sp1", { clearReminder: true });
  assert.equal(afterClearReminder.spaceFollowUps.sp1.needsInput, true);
  assert.equal(afterClearReminder.spaceFollowUps.sp1.remindAt, null);

  const afterClearInput = clearFollowUpInPreferences(afterClearReminder, "space", "sp1", { clearNeedsInput: true });
  assert.equal(afterClearInput.spaceFollowUps.sp1, undefined);

  const afterSnooze = snoozeReminderInPreferences(preferences, "feature", "feat2", 3_600_000, now);
  assert.equal(afterSnooze.featureFollowUps.feat2.remindAt, now + 3_600_000);
  assert.equal(afterSnooze.featureFollowUps.feat2.notifiedAt, null);
});
