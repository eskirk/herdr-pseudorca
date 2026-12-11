import test from "node:test";
import assert from "node:assert/strict";
import {
  aggregatePullRequestStatus,
  applyDragDrop,
  applyFeatureReorder,
  attentionForSpaces,
  candidateSiblingRepoPaths,
  cleanAgentSummaryText,
  collectDueReminders,
  computeFeatureBasePlan,
  computeHerdrMoveIndex,
  computeHerdrMovePlan,
  computeSpaceSelection,
  createFolderId,
  descendantIds,
  encodePiSessionDirName,
  fallbackPullRequestRefs,
  featureSpaceLayoutFlags,
  featureTree,
  findWorktreeMatch,
  folderDescendantSpaceIds,
  forkFocusedPiSession,
  formatActivityAge,
  formatReminderBadge,
  formatReminderDetail,
  isPiTerminal,
  latestActivityForSpaces,
  matchPendingSpaceParent,
  matchRemoteForRepo,
  matchRepositoryForPullRequest,
  newSpaceAgentArgs,
  normalizeFollowUpEntry,
  normalizeFollowUpMap,
  otherSpacesTree,
  parseGitRemoteRepo,
  parseGitRemotes,
  parsePiArgvFlags,
  parsePullRequestDetails,
  parsePullRequestReference,
  parseReminderDuration,
  primaryWorktreeIndex,
  pullRequestUpstreamConfig,
  reparentOnDelete,
  resolveParentLabel,
  summarizeFollowUps,
  summarizeSpaceAgents,
  resolvePiSessionForTerminal,
  shellWrapCommand,
  shouldCheckBranchPR,
  spaceTree,
  trackActivity,
  wouldIntroduceCycle,
} from "../mods/feature-spaces/model.js";

test("builds nested space and feature trees with collapse, pinning, and cycle safety", () => {
  const spaces = [
    { id: "s1", name: "root a" },
    { id: "s2", name: "child a1" },
    { id: "s3", name: "grandchild" },
    { id: "s4", name: "pinned root" },
  ];
  const parents = { s2: "s1", s3: "s2" };
  const expanded = spaceTree(spaces, parents, new Set(["s4"]), new Set());
  assert.deepEqual(expanded.map((entry) => [entry.space.id, entry.depth, entry.hasChildren]), [
    ["s4", 0, false],
    ["s1", 0, true],
    ["s2", 1, true],
    ["s3", 2, false],
  ]);

  const collapsed = spaceTree(spaces, parents, new Set(), new Set(["s1"]));
  assert.deepEqual(collapsed.map((entry) => [entry.space.id, entry.depth, entry.hasChildren]), [
    ["s1", 0, true],
    ["s4", 0, false],
  ]);
  assert.deepEqual(descendantIds("s1", spaces, parents), ["s2", "s3"]);

  // cycles should still render every item instead of hiding them
  const cyclic = featureTree([{ id: "f1", name: "a" }, { id: "f2", name: "b" }], { f1: "f2", f2: "f1" }, new Set(), new Set());
  assert.equal(cyclic.length, 2);
  assert.equal(wouldIntroduceCycle(parents, "s1", "s3"), true);
  assert.equal(wouldIntroduceCycle(parents, "s4", "s2"), false);
  assert.deepEqual(reparentOnDelete(parents, "s2"), { s3: "s1" });
});

test("matches a newly created nested space to its pending parent intent", () => {
  const pending = {
    parentId: "s1",
    folder: "/tmp/project",
    name: "sub-space",
    existingIds: ["s1", "s2"],
    createdAt: 1000,
  };
  assert.equal(matchPendingSpaceParent(pending, [{ id: "s1" }, { id: "s2" }], 1200), null);
  assert.deepEqual(
    matchPendingSpaceParent(pending, [{ id: "s1" }, { id: "s2" }, { id: "s3", folder: "/private/tmp/project", name: "sub-space" }], 1500),
    { expired: false, spaceId: "s3", parentId: "s1" },
  );
  assert.deepEqual(matchPendingSpaceParent(pending, [{ id: "s1" }], 25_000), { expired: true, spaceId: null });
});

test("detects waiting agents for spaces and feature groups prioritizing blocked over done", () => {
  const allSpaces = [
    { id: "s1", status: "done" },
    { id: "s2", status: "working" },
    { id: "s3", status: "blocked" },
  ];
  const allAgents = [
    { space: "s1", pane: "p1", status: "done", seq: 10 },
    { space: "s2", pane: "p2", status: "working", seq: 20 },
    { space: "s3", pane: "p3", status: "blocked", seq: 5 },
  ];

  const doneOnly = attentionForSpaces(["s1", "s2"], allSpaces, allAgents);
  assert.equal(doneOnly.status, "done");
  assert.equal(doneOnly.count, 1);
  assert.equal(doneOnly.agent?.pane, "p1");
  assert.equal(doneOnly.working, true);
  assert.equal(doneOnly.workingCount, 1);
  assert.equal(doneOnly.workingAgent?.pane, "p2");

  const mixed = attentionForSpaces(["s1", "s3"], allSpaces, allAgents);
  assert.equal(mixed.status, "blocked");
  assert.equal(mixed.count, 2);
  assert.equal(mixed.agent?.pane, "p3");
  assert.equal(mixed.working, false);

  const workingOnly = attentionForSpaces(["s2"], allSpaces, allAgents);
  assert.equal(workingOnly.status, null);
  assert.equal(workingOnly.count, 0);
  assert.equal(workingOnly.working, true);
  assert.equal(workingOnly.workingCount, 1);
  assert.equal(workingOnly.workingAgent?.pane, "p2");
});

test("builds unified space+folder tree with tree guide connectors and custom ordering", () => {
  const folders = [
    { id: "fld-frontend", name: "Frontend" },
    { id: "fld-sub", name: "Sub" },
  ];
  const spaces = [
    { id: "s1", name: "HERDR DEV" },
    { id: "s2", name: "TEST" },
    { id: "s3", name: "Workspace" },
  ];
  const parents = { s1: "fld-frontend", s2: "s1", "fld-sub": "fld-frontend" };
  const tree = otherSpacesTree({
    spaces,
    folders,
    spaceParents: parents,
    spaceOrder: ["fld-frontend", "s3", "s1", "fld-sub", "s2"],
  });
  assert.deepEqual(tree.map((node) => [node.id, node.kind, node.depth, node.lines]), [
    ["fld-frontend", "folder", 0, []],
    ["s1", "space", 1, ["├"]],
    ["s2", "space", 2, ["│", "└"]],
    ["fld-sub", "folder", 1, ["└"]],
    ["s3", "space", 0, []],
  ]);
  assert.deepEqual(folderDescendantSpaceIds("fld-frontend", spaces, folders, parents), ["s1", "s2"]);
  assert.equal(createFolderId("Frontend", folders), "fld-frontend-2");
});

test("applies drag-and-drop into folders, reordering, un-nesting, and Herdr space.move index mapping", () => {
  const folderIds = ["fld-work"];
  const visibleIds = ["fld-work", "s1", "s2", "s3"];
  // drag s2 into fld-work
  const intoFolder = applyDragDrop({
    drag: { kind: "space", id: "s2" },
    target: { kind: "folder", id: "fld-work", position: "inside" },
    visibleIds,
    spaceParents: {},
    spaceOrder: visibleIds,
    pinnedSpaces: ["s2"],
    pinnedFolders: [],
    folderIds,
  });
  assert.equal(intoFolder.spaceParents.s2, "fld-work");
  assert.equal(intoFolder.expandFolderId, "fld-work");
  assert.deepEqual(intoFolder.pinnedSpaces, []);

  // drag s2 back out before s3 at top-level
  const movedOut = applyDragDrop({
    drag: { kind: "space", id: "s2" },
    target: { kind: "space", id: "s3", position: "before" },
    visibleIds: ["fld-work", "s2", "s1", "s3"],
    spaceParents: { s2: "fld-work" },
    spaceOrder: ["fld-work", "s2", "s1", "s3"],
    pinnedSpaces: [],
    pinnedFolders: [],
    folderIds,
  });
  assert.equal(movedOut.spaceParents.s2, undefined);
  assert.deepEqual(movedOut.spaceOrder, ["fld-work", "s1", "s2", "s3"]);

  // drag s3 before s1
  const reordered = applyDragDrop({
    drag: { kind: "space", id: "s3" },
    target: { kind: "space", id: "s1", position: "before" },
    visibleIds: ["fld-work", "s1", "s2", "s3"],
    spaceParents: {},
    spaceOrder: ["fld-work", "s1", "s2", "s3"],
    pinnedSpaces: [],
    pinnedFolders: [],
    folderIds,
  });
  assert.deepEqual(reordered.spaceOrder, ["fld-work", "s3", "s1", "s2"]);

  // refuses dropping a folder into its own descendant
  const cycle = applyDragDrop({
    drag: { kind: "folder", id: "fld-a" },
    target: { kind: "folder", id: "fld-b", position: "inside" },
    visibleIds: ["fld-a", "fld-b"],
    spaceParents: { "fld-b": "fld-a" },
    spaceOrder: ["fld-a", "fld-b"],
    folderIds: ["fld-a", "fld-b"],
  });
  assert.equal(cycle, null);

  // maps visual space order back to a 1-based Herdr space.move index within the same machine
  const currentSpaces = [
    { id: "s1", machine: null },
    { id: "s2", machine: null },
    { id: "s3", machine: null },
    { id: "r1", machine: "remote-box" },
  ];
  assert.equal(computeHerdrMoveIndex("s3", ["s3", "s1", "s2"], currentSpaces), 1);
  assert.equal(computeHerdrMoveIndex("s1", ["s2", "s1", "s3"], currentSpaces), 2);
  assert.equal(computeHerdrMoveIndex("s1", ["s1", "s2", "s3"], currentSpaces), null);

  // feature group drag reorder
  const feat = applyFeatureReorder({
    dragId: "f2",
    targetId: "f1",
    position: "before",
    visibleIds: ["f1", "f2"],
    featureOrder: ["f1", "f2"],
    featureParents: {},
    pinnedFeatures: [],
  });
  assert.deepEqual(feat.featureOrder, ["f2", "f1"]);
});

test("computes Shift+click ranges, Cmd+click toggles, and multi-space drag-and-drop", () => {
  const visible = ["s1", "s2", "s3", "s4", "s5"];

  // Shift+click without prior anchor falls back to activeSpaceId
  const range = computeSpaceSelection({
    clickedId: "s4",
    visibleIds: visible,
    selectedIds: [],
    anchorId: null,
    activeSpaceId: "s2",
    shift: true,
  });
  assert.deepEqual(range, { selectedIds: ["s2", "s3", "s4"], anchorId: "s2" });

  // Extending or reversing range from the same anchor
  const reversed = computeSpaceSelection({
    clickedId: "s1",
    visibleIds: visible,
    selectedIds: range.selectedIds,
    anchorId: range.anchorId,
    activeSpaceId: "s2",
    shift: true,
  });
  assert.deepEqual(reversed, { selectedIds: ["s1", "s2"], anchorId: "s2" });

  // Cmd+click from no multi-select includes active space plus clicked space
  const cmdStart = computeSpaceSelection({
    clickedId: "s4",
    visibleIds: visible,
    selectedIds: [],
    anchorId: "s1",
    activeSpaceId: "s1",
    toggle: true,
  });
  assert.deepEqual(cmdStart, { selectedIds: ["s1", "s4"], anchorId: "s4" });

  // Cmd+click removes an already-selected space
  const cmdRemove = computeSpaceSelection({
    clickedId: "s1",
    visibleIds: visible,
    selectedIds: cmdStart.selectedIds,
    anchorId: cmdStart.anchorId,
    activeSpaceId: "s1",
    toggle: true,
  });
  assert.deepEqual(cmdRemove, { selectedIds: ["s4"], anchorId: "s1" });

  // Cmd+Shift+click unions a range with existing selection
  const cmdShift = computeSpaceSelection({
    clickedId: "s3",
    visibleIds: visible,
    selectedIds: ["s5"],
    anchorId: "s1",
    activeSpaceId: "s1",
    shift: true,
    toggle: true,
  });
  assert.deepEqual(cmdShift, { selectedIds: ["s1", "s2", "s3", "s5"], anchorId: "s1" });

  // Plain click clears multi-select and moves anchor
  const cleared = computeSpaceSelection({
    clickedId: "s3",
    visibleIds: visible,
    selectedIds: ["s1", "s2", "s3"],
    anchorId: "s1",
    activeSpaceId: "s1",
  });
  assert.deepEqual(cleared, { selectedIds: [], anchorId: "s3" });

  // Multi-space drag into folder preserves parent-child nesting when both parent and child are selected
  const bulkDrop = applyDragDrop({
    drag: { kind: "space", id: "s1" },
    dragIds: ["s1", "s2", "s4"],
    target: { kind: "folder", id: "fld-work", position: "inside" },
    visibleIds: ["fld-work", "s1", "s2", "s3", "s4"],
    spaceParents: { s2: "s1" },
    spaceOrder: ["fld-work", "s1", "s2", "s3", "s4"],
    pinnedSpaces: ["s1", "s4"],
    folderIds: ["fld-work"],
  });
  assert.equal(bulkDrop.spaceParents.s1, "fld-work");
  assert.equal(bulkDrop.spaceParents.s2, "s1");
  assert.equal(bulkDrop.spaceParents.s4, "fld-work");
  assert.deepEqual(bulkDrop.movedIds, ["s1", "s4"]);
  assert.deepEqual(bulkDrop.pinnedSpaces, []);

  // Multi-space Herdr space.move plan simulates each move sequentially
  const currentSpaces = [
    { id: "s1", machine: null },
    { id: "s2", machine: null },
    { id: "s3", machine: null },
    { id: "s4", machine: null },
  ];
  const plan = computeHerdrMovePlan(["s3", "s4"], ["s3", "s4", "s1", "s2"], currentSpaces);
  const sim = currentSpaces.map((item) => item.id);
  for (const step of plan) {
    const from = sim.indexOf(step.id);
    const [moved] = sim.splice(from, 1);
    sim.splice(step.index - 1, 0, moved);
  }
  assert.deepEqual(sim, ["s3", "s4", "s1", "s2"]);
});

test("tracks last activity age per space and rolls up to folders and feature groups", () => {
  assert.equal(formatActivityAge(0), "<1m");
  assert.equal(formatActivityAge(59_000), "<1m");
  assert.equal(formatActivityAge(60_000), "1m");
  assert.equal(formatActivityAge(45 * 60_000), "45m");
  assert.equal(formatActivityAge(2 * 3_600_000), "2h");
  assert.equal(formatActivityAge(50 * 3_600_000), "2d");
  assert.equal(formatActivityAge(-500), "<1m");

  const t0 = 1_800_000_000_000;
  const twoHoursAgo = t0 - 2 * 3_600_000;
  const fiveHoursAgo = t0 - 5 * 3_600_000;
  const tenMinsAgo = t0 - 10 * 60_000;

  const spaces = [
    { id: "s-agent", active: false, tabs: [{ id: "tab-1", changed_at: null, working_since: null }] },
    { id: "s-shell", active: false, tabs: [{ id: "tab-2", changed_at: null, working_since: null }] },
  ];
  const panes = [
    { pane: "p1", tab: "tab-1", terminal: "t1", status: "done", program: { key: "pi" }, cwd: "/repo", branch: "main", title: "⠹ pi", focused: false },
    { pane: "p2", tab: "tab-2", terminal: "t2", status: null, program: { key: "zsh" }, cwd: "/repo", branch: "main", title: "zsh", focused: false },
  ];
  const agents = [
    { address: "t1", space: "s-agent", status: "done", since: twoHoursAgo },
  ];
  const terminals = [
    { address: "t1", status_ms: twoHoursAgo, created_ms: fiveHoursAgo, labels: { "herdr.space": "s-agent" } },
    { address: "t2", status_ms: null, created_ms: fiveHoursAgo, labels: { "herdr.space": "s-shell" } },
  ];

  // Initial read uses real core timestamps (status_ms for agent, created_ms for shell)
  const first = trackActivity({}, { spaces, agents, panes, terminals, now: t0 });
  assert.equal(first.changed, true);
  assert.equal(first.activityBySpace.get("s-agent"), twoHoursAgo);
  assert.equal(first.activityBySpace.get("s-shell"), fiveHoursAgo);
  assert.equal(latestActivityForSpaces(["s-agent", "s-shell"], first.activityBySpace), twoHoursAgo);

  // Focusing a space and flipping done -> idle or changing an agent's spinner title does not reset age
  const viewed = trackActivity(first.state, {
    spaces: [{ ...spaces[0], active: true }, spaces[1]],
    agents: [{ ...agents[0], status: "idle" }],
    panes: [{ ...panes[0], status: "idle", title: "⠸ pi", focused: true }, panes[1]],
    terminals,
    now: t0 + 60_000,
  });
  assert.equal(viewed.changed, false);
  assert.equal(viewed.activityBySpace.get("s-agent"), twoHoursAgo);

  // Running a command in the plain shell space bumps its activity time
  const ranCommand = trackActivity(viewed.state, {
    spaces,
    agents: [{ ...agents[0], status: "idle" }],
    panes: [panes[0], { ...panes[1], program: { key: "node" }, title: "npm test" }],
    terminals,
    now: t0 + 120_000,
  });
  assert.equal(ranCommand.changed, true);
  assert.equal(ranCommand.activityBySpace.get("s-shell"), t0 + 120_000);
  assert.equal(latestActivityForSpaces(["s-agent", "s-shell"], ranCommand.activityBySpace), t0 + 120_000);

  // Agent starting work updates its timestamp from core's newer status_ms
  const working = trackActivity(ranCommand.state, {
    spaces,
    agents: [{ ...agents[0], status: "working", since: tenMinsAgo + 15 * 60_000 }],
    panes: [{ ...panes[0], status: "working" }, panes[1]],
    terminals: [{ ...terminals[0], status_ms: tenMinsAgo + 15 * 60_000 }, terminals[1]],
    now: t0 + 5 * 60_000,
  });
  assert.equal(working.activityBySpace.get("s-agent"), tenMinsAgo + 15 * 60_000);
});

test("parses GitHub PR states, draft status, check rollups, and failing action names", () => {
  assert.equal(shouldCheckBranchPR("main"), false);
  assert.equal(shouldCheckBranchPR("master"), false);
  assert.equal(shouldCheckBranchPR("alice/redesign-checkout-flow"), true);

  const merged = parsePullRequestDetails({
    number: 101,
    title: "feat(checkout): redesign onboarding flow",
    url: "https://github.com/acme/web-app/pull/101",
    state: "MERGED",
    isDraft: false,
    reviewDecision: "APPROVED",
    headRefName: "alice/redesign-checkout-flow",
    statusCheckRollup: [
      { __typename: "CheckRun", name: "pr-checks", status: "COMPLETED", conclusion: "SUCCESS" },
      { __typename: "CheckRun", name: "optional", status: "COMPLETED", conclusion: "SKIPPED" },
    ],
  });
  assert.equal(merged.statusKind, "merged");
  assert.equal(merged.checksState, "passing");
  assert.equal(merged.repo, "acme/web-app");
  assert.equal(merged.passedCount, 2);

  const draftFailing = parsePullRequestDetails({
    number: 102,
    title: "feat(tabs): allow user reordering of tabs",
    url: "https://github.com/acme/web-app/pull/102",
    state: "OPEN",
    isDraft: true,
    reviewDecision: "",
    headRefName: "alice/reorder-all-tabs",
    statusCheckRollup: [
      { __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "FAILURE" },
      { __typename: "StatusContext", context: "ci/build", state: "ERROR" },
      { __typename: "CheckRun", name: "unit", status: "IN_PROGRESS", conclusion: "" },
    ],
  });
  assert.equal(draftFailing.statusKind, "draft");
  assert.equal(draftFailing.checksState, "failing");
  assert.equal(draftFailing.failedCount, 2);
  assert.deepEqual(draftFailing.failingChecks, ["lint", "ci/build"]);

  const aggregate = aggregatePullRequestStatus([merged, draftFailing]);
  assert.equal(aggregate.count, 2);
  assert.equal(aggregate.statusKind, "draft");
  assert.equal(aggregate.checksState, "failing");

  // rejects non-https URLs
  assert.equal(parsePullRequestDetails({ number: 1, url: "javascript:alert(1)" }), null);
});

test("resolves Pi session files from terminal labels, CLI flags, or cwd session directory", async () => {
  assert.equal(encodePiSessionDirName("/Users/test/repo"), "--Users-test-repo--");
  assert.deepEqual(parsePiArgvFlags(["pi", "--session", "/tmp/a.jsonl", "--session-dir=/tmp/dir"]), {
    noSession: false,
    session: "/tmp/a.jsonl",
    sessionDir: "/tmp/dir",
  });
  assert.equal(isPiTerminal({ app: "pi" }, null), true);
  assert.equal(isPiTerminal({ app: null, program: { key: "shell" } }, { foreground: { argv: ["/opt/bin/pi"] } }), true);
  assert.equal(isPiTerminal({ app: "claude", program: { key: "claude" } }, { foreground: { argv: ["claude"] } }), false);

  const fromLabel = await resolvePiSessionForTerminal({
    pane: { cwd: "/work/app" },
    terminal: { labels: { "pi.session_file": "/sessions/exact.jsonl", "pi.session_dir": "/sessions" } },
    homeDir: "/Users/test",
    fileExists: async (file) => file === "/sessions/exact.jsonl",
    listSessionFiles: async () => [],
  });
  assert.deepEqual(fromLabel, { sessionFile: "/sessions/exact.jsonl", sessionDir: "/sessions" });

  await assert.rejects(resolvePiSessionForTerminal({
    pane: { cwd: "/work/app" },
    terminal: { labels: { "pi.session_file": "ephemeral" } },
    homeDir: "/Users/test",
    fileExists: async () => true,
    listSessionFiles: async () => [],
  }), /ephemeral/);

  // disambiguates two live Pi sessions in the same cwd via title hint
  const disambiguated = await resolvePiSessionForTerminal({
    pane: { cwd: "/work/app" },
    terminal: { state: "live", agent: "pi", cwd: "/work/app", title: "✓ pi: app — model — fix sidebar hover card…" },
    allTerminals: [
      { address: "t1", state: "live", agent: "pi", cwd: "/work/app" },
      { address: "t2", state: "live", agent: "pi", cwd: "/work/app" },
    ],
    homeDir: "/Users/test",
    fileExists: async () => true,
    listSessionFiles: async () => ["/sessions/other.jsonl", "/sessions/target.jsonl"],
    readSessionHead: async (file) => file.endsWith("target.jsonl")
      ? JSON.stringify({ type: "message", message: { role: "user", content: "please fix sidebar hover card alignment" } })
      : JSON.stringify({ type: "message", message: { role: "user", content: "unrelated prompt" } }),
  });
  assert.equal(disambiguated.sessionFile, "/sessions/target.jsonl");

  // refuses to guess when two live Pi sessions share cwd without labels or matching title
  await assert.rejects(resolvePiSessionForTerminal({
    pane: { cwd: "/work/app" },
    terminal: { state: "live", agent: "pi", cwd: "/work/app", title: "pi" },
    allTerminals: [
      { address: "t1", state: "live", agent: "pi", cwd: "/work/app" },
      { address: "t2", state: "live", agent: "pi", cwd: "/work/app" },
    ],
    homeDir: "/Users/test",
    fileExists: async () => true,
    listSessionFiles: async () => ["/sessions/a.jsonl", "/sessions/b.jsonl"],
    readSessionHead: async () => "",
  }), /multiple Pi sessions share this folder/);
});

test("forks the focused Pi session into a vertical split pane and rejects non-Pi or busy panes", async () => {
  const ran = [];
  const wrapped = shellWrapCommand(["pi", "--fork", "/tmp/s.jsonl"], { platform: "macos", shell: "/bin/zsh" });
  assert.deepEqual(wrapped, ["/bin/zsh", "-lic", '"$@"; exec "$0" -li', "/bin/zsh", "pi", "--fork", "/tmp/s.jsonl"]);

  const result = await forkFocusedPiSession({
    direction: "right",
    focusedState: { pane: "p1" },
    allPanes: [{ pane: "p1", tab: "tb1", terminal: "t1", app: "pi", status: "done", cwd: "/work/app", focused: true }],
    allSpaces: [{ id: "sp1", machine: null, tabs: [{ id: "tb1" }] }],
    allTerminals: [{ address: "t1", state: "live", agent: "pi", cwd: "/work/app" }],
    homeDir: "/Users/test",
    platform: "macos",
    shell: "/bin/zsh",
    getTerminalDetail: async () => ({ labels: { "pi.session_file": "/Users/test/session.jsonl" }, status: { app: "pi", state: "done" } }),
    fileExists: async () => true,
    listSessionFiles: async () => [],
    runCommand: (name, args) => ran.push({ name, args }),
  });

  assert.equal(result.pane, "p1");
  assert.equal(ran.length, 1);
  assert.equal(ran[0].name, "pane.split");
  assert.equal(ran[0].args.direction, "right");
  assert.equal(ran[0].args.pane, "p1");
  assert.deepEqual(ran[0].args.argv.slice(-3), ["pi", "--fork", "/Users/test/session.jsonl"]);

  await assert.rejects(forkFocusedPiSession({
    focusedState: { pane: "p1" },
    allPanes: [{ pane: "p1", tab: "tb1", terminal: "t1", app: "pi", status: "working", cwd: "/work/app", focused: true }],
    allSpaces: [{ id: "sp1", machine: null, tabs: [{ id: "tb1" }] }],
    allTerminals: [],
    homeDir: "/Users/test",
    runCommand: () => {},
  }), /still working/);

  await assert.rejects(forkFocusedPiSession({
    focusedState: { pane: "p1" },
    allPanes: [{ pane: "p1", tab: "tb1", terminal: "t1", app: null, program: { key: "shell" }, cwd: "/work/app", focused: true }],
    allSpaces: [{ id: "sp1", machine: null, tabs: [{ id: "tb1" }] }],
    allTerminals: [],
    homeDir: "/Users/test",
    runCommand: () => {},
  }), /running a Pi session/);
});

test("parses git remote URLs, PR references, and matches PRs to the proper local repository", () => {
  assert.deepEqual(parseGitRemoteRepo("git@github.com:acme/web-app.git"), {
    host: "github.com",
    repo: "acme/web-app",
  });
  assert.deepEqual(parseGitRemoteRepo("https://github.com/Acme/web-sdk/"), {
    host: "github.com",
    repo: "Acme/web-sdk",
  });
  assert.deepEqual(parseGitRemoteRepo("ssh://git@github.com:22/acme/replay-app.git"), {
    host: "github.com",
    repo: "acme/replay-app",
  });
  assert.equal(parseGitRemoteRepo("/local/repo.git"), null);

  const remotes = parseGitRemotes([
    "origin\tgit@github.com:acme/web-sdk.git (fetch)",
    "origin\tgit@github.com:acme/web-sdk.git (push)",
    "pr-fork\tgit@github.com:contributor/web-sdk.git (fetch)",
    "upstream\thttps://github.com/acme/web-sdk.git (fetch)",
  ].join("\n"));
  assert.equal(remotes.length, 3);
  assert.equal(matchRemoteForRepo(remotes, "Acme/web-sdk", "github.com")?.name, "origin");
  assert.equal(matchRemoteForRepo(remotes, "contributor/web-sdk", "github.com")?.name, "pr-fork");

  assert.deepEqual(parsePullRequestReference("https://github.com/acme/web-app/pull/452/files?w=1#diff-1"), {
    kind: "url",
    host: "github.com",
    repo: "acme/web-app",
    number: 452,
    normalized: "https://github.com/acme/web-app/pull/452",
  });
  assert.deepEqual(parsePullRequestReference("github.com/acme/web-app/pull/452"), {
    kind: "url",
    host: "github.com",
    repo: "acme/web-app",
    number: 452,
    normalized: "https://github.com/acme/web-app/pull/452",
  });
  assert.deepEqual(parsePullRequestReference("acme/web-sdk#238"), {
    kind: "shorthand",
    host: "",
    repo: "acme/web-sdk",
    number: 238,
    normalized: "238",
  });
  assert.deepEqual(parsePullRequestReference("#523"), {
    kind: "number",
    host: "",
    repo: "",
    number: 523,
    normalized: "523",
  });
  assert.equal(parsePullRequestReference("https://github.com/acme/web-app/issues/10"), null);
  assert.equal(parsePullRequestReference("not a pr"), null);

  const repos = [
    {
      path: "/Users/test/code/fork-clone",
      remotes: [
        { name: "origin", host: "github.com", repo: "contributor/web-sdk" },
        { name: "upstream", host: "github.com", repo: "acme/web-sdk" },
      ],
    },
    {
      path: "/Users/test/code/web-sdk",
      remotes: [{ name: "origin", host: "github.com", repo: "acme/web-sdk" }],
    },
    {
      path: "/Users/test/code/web-app",
      remotes: [{ name: "origin", host: "github-work", repo: "acme/web-app" }],
    },
  ];
  // prefers origin over upstream when multiple local clones reference the same repo
  const matchedSdk = matchRepositoryForPullRequest(parsePullRequestReference("https://github.com/acme/web-sdk/pull/238"), repos);
  assert.equal(matchedSdk?.repository.path, "/Users/test/code/web-sdk");
  assert.equal(matchedSdk?.remote.name, "origin");

  // falls back to repo-only match for custom ssh host aliases
  const matchedAlias = matchRepositoryForPullRequest(parsePullRequestReference("https://github.com/acme/web-app/pull/452"), repos);
  assert.equal(matchedAlias?.repository.path, "/Users/test/code/web-app");
  assert.equal(matchedAlias?.remote.name, "origin");

  // finds sibling directories for unregistered clones while skipping already-known paths
  assert.deepEqual(
    candidateSiblingRepoPaths(
      "acme/bundler-plugins",
      ["/Users/test/code/web-app", "/Users/test/code/web-sdk"],
      ["/Users/test/workspace/herdr-pseudorca"],
    ),
    [
      "/Users/test/code/bundler-plugins",
      "/Users/test/workspace/bundler-plugins",
    ],
  );
  assert.deepEqual(
    candidateSiblingRepoPaths("acme/web-app", ["/Users/test/code/web-app"]),
    [],
  );

  // configures pull-ref upstream tracking so gh pr view works on pr/<n>-<slug> branches and fork PRs
  assert.deepEqual(
    pullRequestUpstreamConfig({ remote: "origin", number: 523, branch: "pr/523-feat-net", headRefName: "feat/net", isCrossRepository: false }),
    { remote: "origin", merge: "refs/pull/523/head" },
  );
  assert.deepEqual(
    pullRequestUpstreamConfig({ remote: "origin", number: 523, branch: "feat/net", headRefName: "feat/net", isCrossRepository: false }),
    { remote: "origin", merge: "refs/heads/feat/net" },
  );
  assert.deepEqual(
    pullRequestUpstreamConfig({ remote: "upstream", number: 99, branch: "feat/fork", headRefName: "feat/fork", isCrossRepository: true }),
    { remote: "upstream", merge: "refs/pull/99/head" },
  );
});

test("maps layout new_space_agent option to space.new argv with pi default", () => {
  assert.deepEqual(newSpaceAgentArgs(undefined), { argv: ["pi"] });
  assert.deepEqual(newSpaceAgentArgs({}), { argv: ["pi"] });
  assert.deepEqual(newSpaceAgentArgs({ new_space_agent: "pi" }), { argv: ["pi"] });
  assert.deepEqual(newSpaceAgentArgs({ new_space_agent: "claude" }), { argv: ["claude"] });
  assert.deepEqual(newSpaceAgentArgs({ new_space_agent: "codex" }), { argv: ["codex"] });
  assert.deepEqual(newSpaceAgentArgs({ new_space_agent: "shell" }), {});
});

test("matches parent worktrees and computes nested feature base plans", () => {
  const repositories = [
    {
      path: "/repos/app",
      worktrees: [
        { path: "/repos/app", branch: "main", primary: true },
        { path: "/worktrees/app/feature-a", branch: "feature/a", primary: false },
        { path: "/worktrees/app/feature-b", branch: "feature/b", primary: false },
      ],
    },
    {
      path: "/repos/sdk",
      worktrees: [
        { path: "/worktrees/sdk/feature-a", branch: "feature/a", primary: false },
        { path: "/repos/sdk", branch: "main", primary: true },
      ],
    },
  ];

  assert.equal(primaryWorktreeIndex(repositories[0].worktrees), 0);
  assert.equal(primaryWorktreeIndex(repositories[1].worktrees), 1);

  // matches exact and nested subdirectories cleanly
  const exact = findWorktreeMatch(repositories, "/worktrees/app/feature-a");
  assert.equal(exact?.repositoryPath, "/repos/app");
  assert.equal(exact?.worktreeIndex, 1);
  const sub = findWorktreeMatch(repositories, "/worktrees/app/feature-b/packages/ui");
  assert.equal(sub?.worktreeIndex, 2);

  // parent mode picks parent feature worktrees (with preferredBasePath overriding that repo)
  const parentFeature = {
    id: "feat-1",
    name: "Checkout redesign",
    worktrees: ["/worktrees/app/feature-a", "/worktrees/sdk/feature-a"],
  };
  const parentPlan = computeFeatureBasePlan({
    repositories,
    parentFeature,
    preferredBasePath: "/worktrees/app/feature-b",
    mode: "parent",
  });
  assert.deepEqual(parentPlan.selectedRepositoryPaths, ["/repos/app", "/repos/sdk"]);
  assert.deepEqual(parentPlan.baseIndex, { "/repos/app": 2, "/repos/sdk": 0 });
  assert.equal(parentPlan.parentWorktreeCount, 2);

  // primary mode resets each repo's base to its primary worktree
  const primaryPlan = computeFeatureBasePlan({
    repositories,
    parentFeature,
    mode: "primary",
  });
  assert.deepEqual(primaryPlan.baseIndex, { "/repos/app": 0, "/repos/sdk": 1 });

  // resolves parent labels across folders, features, and spaces
  assert.equal(
    resolveParentLabel({
      parentId: "feat-1",
      folders: [{ id: "fld-1", name: "Reviews" }],
      features: [parentFeature],
      spaces: [{ id: "sp-1", name: "App" }],
    }),
    "Feature · Checkout redesign",
  );
  assert.equal(
    resolveParentLabel({ parentId: "fld-1", folders: [{ id: "fld-1", name: "Reviews" }] }),
    "Folder · Reviews",
  );
  assert.equal(
    resolveParentLabel({ parentId: "sp-1", spaces: [{ id: "sp-1", name: "App" }] }),
    "App",
  );
  assert.equal(resolveParentLabel({ parentId: null }), "No folder · top-level");
});

test("parses reminder durations, formats reminder labels, summarizes follow-ups, and deduplicates due notifications", () => {
  const now = new Date(2026, 11, 9, 14, 0, 0, 0).getTime();

  // bare numbers default to hours
  assert.equal(parseReminderDuration("2", now).durationMs, 2 * 3600000);
  assert.equal(parseReminderDuration("1.5", now).durationMs, 90 * 60000);
  assert.equal(parseReminderDuration("45m", now).durationMs, 45 * 60000);
  assert.equal(parseReminderDuration("in 2h 30m", now).durationMs, 150 * 60000);
  assert.equal(parseReminderDuration("1d", now).durationMs, 24 * 3600000);
  const tomorrow = parseReminderDuration("tomorrow", now);
  assert.equal(new Date(tomorrow.remindAt).getHours(), 9);
  assert.equal(new Date(tomorrow.remindAt).getDate(), 10);
  assert.equal(parseReminderDuration("0", now), null);
  assert.equal(parseReminderDuration("not-a-duration", now), null);
  assert.equal(parseReminderDuration("500d", now), null);

  // compact badges and detailed tooltips
  assert.equal(formatReminderBadge(now - 5000, now), "Due");
  assert.equal(formatReminderBadge(now + 30 * 60000, now), "30m");
  assert.equal(formatReminderBadge(now + 2 * 3600000, now), "2h");
  assert.equal(formatReminderBadge(now + 30 * 3600000, now), "1d");
  assert.match(formatReminderDetail(now + 2 * 3600000, now), /^In 2h \(at 16:00\)$/);
  assert.match(formatReminderDetail(now - 12 * 60000, now), /^Due 12m ago$/);

  // normalization drops empty entries and keeps valid fields
  assert.equal(normalizeFollowUpEntry({ needsInput: false, remindAt: null, note: "ignored" }), null);
  const normalized = normalizeFollowUpMap({
    sp1: { needsInput: true, note: "  answer review  " },
    sp2: { needsInput: false, remindAt: now - 60000, note: "check deploy" },
    sp3: { needsInput: false, remindAt: now + 3 * 3600000 },
    empty: { needsInput: false },
  });
  assert.deepEqual(Object.keys(normalized), ["sp1", "sp2", "sp3"]);
  assert.equal(normalized.sp1.note, "answer review");

  // roll-up summary across descendants
  const summary = summarizeFollowUps(Object.values(normalized), now);
  assert.equal(summary.needsInput, true);
  assert.equal(summary.needsInputCount, 1);
  assert.equal(summary.due, true);
  assert.equal(summary.dueCount, 1);
  assert.equal(summary.scheduledCount, 1);
  assert.equal(summary.nextRemindAt, now + 3 * 3600000);

  // due reminders notify once per scheduled remindAt timestamp
  const items = [
    { id: "sp1", name: "PR Review" },
    { id: "sp2", name: "Deploy Check" },
    { id: "sp3", name: "Later Task" },
  ];
  const firstPass = collectDueReminders(items, normalized, now);
  assert.equal(firstPass.changed, true);
  assert.equal(firstPass.due.length, 1);
  assert.equal(firstPass.due[0].id, "sp2");
  assert.equal(firstPass.due[0].note, "check deploy");

  const secondPass = collectDueReminders(items, firstPass.nextFollowUps, now + 15000);
  assert.equal(secondPass.changed, false);
  assert.equal(secondPass.due.length, 0);
});

test("maps layout display toggles and builds cleaned per-space agent summaries", () => {
  assert.deepEqual(featureSpaceLayoutFlags(), {
    showAgentSummary: true,
    showAgentIndicator: true,
    collapseOnlyRollups: true,
  });
  assert.deepEqual(
    featureSpaceLayoutFlags({
      space_agent_summary: false,
      space_agent_indicator: false,
      collapse_only_rollups: false,
    }),
    {
      showAgentSummary: false,
      showAgentIndicator: false,
      collapseOnlyRollups: false,
    },
  );

  // strips redundant "pi: <branch> — " prefixes and glyphs down to the actual task text
  assert.equal(
    cleanAgentSummaryText({
      status: "working",
      app: "pi",
      title: "pi: feature-cuj-fix-event-loading — grafana assistant left some good feedback",
      program: { key: "pi", name: "Pi" },
    }),
    "grafana assistant left some good feedback",
  );
  assert.equal(
    cleanAgentSummaryText({
      status: "idle",
      app: "pi",
      title: "π - delete-old-ff-f-uvh3k0",
      program: { key: "pi", name: "Pi" },
    }),
    "Idle",
  );
  assert.equal(
    cleanAgentSummaryText({
      status: "blocked",
      app: "claude-code",
      title: "[ ! ] Approve bash command",
      program: { key: "claude", name: "Claude Code" },
    }),
    "Approve bash command",
  );

  // prioritizes blocked > working > done > idle and tracks extra agents in the space
  assert.equal(summarizeSpaceAgents([]), null);
  const summary = summarizeSpaceAgents([
    { pane: "p1", status: "idle", seq: 10, title: "pi: branch — older idle task", program: { key: "pi", name: "Pi" } },
    { pane: "p2", status: "working", seq: 8, title: "pi: branch — active work", program: { key: "pi", name: "Pi" } },
    { pane: "p3", status: "blocked", seq: 5, title: "pi: branch — need answer", program: { key: "pi", name: "Pi" } },
  ]);
  assert.equal(summary.status, "blocked");
  assert.equal(summary.pane, "p3");
  assert.equal(summary.text, "need answer");
  assert.equal(summary.count, 3);
  assert.equal(summary.extraCount, 2);
  assert.equal(summary.workingCount, 1);
  assert.equal(summary.blockedCount, 1);
});

test("derives fallback gh pr view refs when local branch name differs from PR head branch", () => {
  // local pr/231-* tracking a teammate's differently named remote branch
  assert.deepEqual(
    fallbackPullRequestRefs(
      "pr/231-teammate-docs-migration",
      "refs/heads/teammate/docs-migration",
    ),
    ["teammate/docs-migration", "231"],
  );
  // refs/pull/<n>/head takes precedence and deduplicates against pr/<n>-* prefix
  assert.deepEqual(
    fallbackPullRequestRefs("pr/2266-feat-columns", "refs/pull/2266/head"),
    ["2266"],
  );
  // local branch with no upstream still falls back to its pr/<n>- prefix
  assert.deepEqual(fallbackPullRequestRefs("pr/704-fix-upload", ""), ["704"]);
  // never falls back to main/master or to an identical remote branch name
  assert.deepEqual(fallbackPullRequestRefs("feature/docs-updates", "refs/heads/main"), []);
  assert.deepEqual(fallbackPullRequestRefs("feature/banner", "refs/heads/feature/banner"), []);
});
