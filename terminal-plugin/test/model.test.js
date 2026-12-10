import test from "node:test";
import assert from "node:assert/strict";
import {
  addRepository, attachWorktree, createFeature, detachWorktree, featureWorktreeRows,
  isPathWithin, needsYouAgents, normalizeState, parseGhPullRequest, parseWorktrees, recordAgentStatus,
  parseWorktrunkList, parentForWorktree, removeFeature, removeRepository, setFeatureWorkspaceAnchorPath,
  setFeatureWorkspaceId, setWorktreeParent,
} from "../src/model.js";

const repo = "/tmp/project";
const worktrees = [
  { path: "/tmp/project", repository: repo, branch: "main", main: true },
  { path: "/tmp/project.wt/parent", repository: repo, branch: "feature/parent", main: false },
  { path: "/tmp/project.wt/child", repository: repo, branch: "feature/child", main: false },
  { path: "/tmp/other", repository: "/tmp/other", branch: "main", main: true },
];

test("parses Git worktree records and skips bare repository records", () => {
  const output = [
    "worktree /tmp/project", "HEAD abc", "branch refs/heads/main", "",
    "worktree /tmp/project.wt/parent", "HEAD def", "branch refs/heads/feature/parent", "locked manual", "",
    "worktree /tmp/project.wt/detached", "HEAD ghi", "detached", "prunable missing", "",
    "worktree /tmp/project.git", "bare", "",
  ].join("\n");
  assert.deepEqual(parseWorktrees(output, repo), [
    { path: "/tmp/project", repository: repo, branch: "main", detached: false, locked: false, prunable: false, main: true },
    { path: "/tmp/project.wt/parent", repository: repo, branch: "feature/parent", detached: false, locked: true, prunable: false, main: false },
    { path: "/tmp/project.wt/detached", repository: repo, branch: null, detached: true, locked: false, prunable: true, main: false },
  ]);
});

test("normalizes state and supports cross-repository feature membership", () => {
  const state = normalizeState({
    version: 99,
    repositories: [repo, `${repo}/`, repo, null],
    features: [
      { id: "feature-a", name: " Feature A ", worktrees: [worktrees[0].path, worktrees[0].path], rootPath: "/tmp/features/a" },
      { id: "feature-a", name: "duplicate", worktrees: [] },
      { id: "", name: "bad", worktrees: [] },
    ],
    worktreeParents: { [worktrees[2].path]: worktrees[1].path, [worktrees[0].path]: worktrees[0].path },
  });
  assert.deepEqual(state.repositories, [repo]);
  assert.equal(state.features.length, 1);
  assert.equal(state.features[0].name, "Feature A");
  assert.equal(state.features[0].workspaceId, null);
  assert.equal(state.features[0].workspaceAnchorPath, null);
  assert.deepEqual(state.features[0].worktrees, [worktrees[0].path]);
  assert.equal(setFeatureWorkspaceId(state, "feature-a", "wF").features[0].workspaceId, "wF");
  assert.equal(setFeatureWorkspaceAnchorPath(state, "feature-a", worktrees[1].path).features[0].workspaceAnchorPath, worktrees[1].path);
  assert.equal(parentForWorktree(state, worktrees[2].path), worktrees[1].path);
  assert.equal(parentForWorktree(state, worktrees[0].path), null);
  const withOtherRepo = attachWorktree(state, "feature-a", worktrees[3].path);
  assert.deepEqual(withOtherRepo.features[0].worktrees, [worktrees[0].path, worktrees[3].path]);
});

test("creates unique features and adds/removes repositories", () => {
  const first = createFeature(normalizeState(null), "Feature One", "feature-one");
  const second = createFeature(first, "Feature One", "feature-one");
  assert.equal(second.features[1].id, "feature-one-2");
  const registered = addRepository(first, repo);
  assert.deepEqual(registered.repositories, [repo]);
  assert.deepEqual(addRepository(registered, repo).repositories, [repo]);
  const unregistered = removeRepository(registered, repo);
  assert.deepEqual(unregistered.repositories, []);
  assert.deepEqual(unregistered.features, registered.features);
  assert.deepEqual(removeFeature(second, "feature-one").features.map((feature) => feature.id), ["feature-one-2"]);
});

test("validates parent links are same-repository and acyclic", () => {
  let state = normalizeState(null);
  state = setWorktreeParent(state, worktrees[2].path, worktrees[1].path, worktrees);
  assert.ok(state);
  assert.equal(setWorktreeParent(state, worktrees[1].path, worktrees[2].path, worktrees), null);
  assert.equal(setWorktreeParent(state, worktrees[3].path, worktrees[1].path, worktrees), null);
  assert.equal(setWorktreeParent(state, worktrees[1].path, worktrees[1].path, worktrees), null);
});

test("renders a feature's same-repository parent and child separately from membership", () => {
  const feature = { id: "f", name: "research", worktrees: [worktrees[1].path, worktrees[2].path] };
  const state = { version: 1, repositories: [], features: [feature], worktreeParents: { [worktrees[2].path]: worktrees[1].path } };
  assert.deepEqual(featureWorktreeRows(feature, state, worktrees).map((row) => [row.worktree.branch, row.depth]), [
    ["feature/parent", 0],
    ["feature/child", 1],
  ]);
});

test("shows missing feature members and external parents without looping", () => {
  const feature = { id: "f", name: "x", worktrees: ["/tmp/gone", worktrees[2].path] };
  const state = { version: 1, repositories: [], features: [feature], worktreeParents: { [worktrees[2].path]: worktrees[1].path } };
  const rows = featureWorktreeRows(feature, state, worktrees);
  assert.equal(rows.length, 2);
  assert.equal(rows.find((row) => row.worktree.path === "/tmp/gone").worktree.missing, true);
  assert.equal(rows.find((row) => row.worktree.path === worktrees[2].path).externalParent, worktrees[1].path);
});

test("records each agent status transition once and bounds notification state", () => {
  const first = recordAgentStatus(normalizeState(null), "pane-1", "blocked");
  assert.equal(first.changed, true);
  assert.equal(recordAgentStatus(first.state, "pane-1", "blocked").changed, false);
  const resumed = recordAgentStatus(first.state, "pane-1", "working");
  assert.equal(resumed.changed, true);
  assert.deepEqual(recordAgentStatus(resumed.state, "pane-1", "blocked"), {
    state: { ...resumed.state, agentStatuses: { "pane-1": "blocked" } },
    changed: true,
  });
});

test("matches needs-you agents first and newest within a status", () => {
  const agents = [
    { name: "done-old", status: "done", seq: 1 },
    { name: "working", status: "working", seq: 3 },
    { name: "blocked", agent_status: "blocked", state_change_seq: 2 },
    { name: "done-new", agent_status: "done", state_change_seq: 4 },
  ];
  assert.deepEqual(needsYouAgents(agents).map((agent) => agent.name), ["blocked", "done-new", "done-old"]);
});

test("keeps repository path matching on directory boundaries", () => {
  assert.equal(isPathWithin("/tmp/repo", "/tmp/repo"), true);
  assert.equal(isPathWithin("/tmp/repo", "/tmp/repo/worktree"), true);
  assert.equal(isPathWithin("/tmp/repo", "/tmp/repository"), false);
});

test("parses Worktrunk PR/MR and CI details by checkout path", () => {
  const json = JSON.stringify({
    repo: { forge: { provider: "github" } },
    items: [{
      branch: "feature",
      worktree: { path: worktrees[1].path },
      pr: { number: 42, url: "https://github.com/acme/project/pull/42", review: "changes_requested", mergeable: false },
      checks: { status: "failed", stale: true },
    }],
  });
  assert.deepEqual(parseWorktrunkList(json, worktrees[1].path), {
    kind: "found", number: 42, title: "", url: "https://github.com/acme/project/pull/42",
    review: "changes_requested", mergeable: false, checks: "failed", stale: true, provider: "github",
  });
  assert.deepEqual(parseWorktrunkList(JSON.stringify({ items: [{ worktree: { path: worktrees[1].path } }] }), worktrees[1].path), { kind: "none" });
  assert.equal(parseWorktrunkList("{}", worktrees[1].path).kind, "unavailable");
  assert.equal(parseWorktrunkList(JSON.stringify({ items: [{ worktree: { path: worktrees[1].path }, pr: { number: 4, url: "javascript:alert(1)" } }] }), worktrees[1].path).kind, "unavailable");
});

test("parses GitHub CLI PR data and distinguishes no PR from unavailable", () => {
  assert.equal(parseGhPullRequest({ code: 1, stderr: "no pull requests found" }).kind, "none");
  assert.equal(parseGhPullRequest({ code: 1, stderr: "auth required" }).kind, "unavailable");
  assert.equal(parseGhPullRequest({ code: 0, stdout: JSON.stringify({ number: 9, title: "hello", url: "https://github.com/acme/project/pull/9" }) }).number, 9);
  assert.equal(parseGhPullRequest({ code: 0, stdout: "{}" }).kind, "unavailable");
});
