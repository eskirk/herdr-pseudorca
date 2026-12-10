import test from "node:test";
import assert from "node:assert/strict";
import {
  attachWorktree, createFeature, detachWorktree, featureForWorktree, isPathWithin,
  needsYouAgents, normalizeState, parsePullRequest, parseWorktrees, parentForWorktree,
  removeFeature, setBoundedCache, setFeatureRoot, setWorktreeParent,
} from "../mods/feature-workspaces/model.js";

test("matches workspace paths by directory boundary", () => {
  assert.equal(isPathWithin("/repo/app", "/repo/app"), true);
  assert.equal(isPathWithin("/repo/app", "/repo/app/nested"), true);
  assert.equal(isPathWithin("/repo/app", "/repo/app-old"), false);
  assert.equal(isPathWithin("/", "/repo/app"), true);
});

test("parses worktree records and excludes prunable checkouts", () => {
  const worktrees = parseWorktrees([
    "worktree /repos/app\nHEAD aaaaa\nbranch refs/heads/main",
    "worktree /repos/app.feature\nHEAD bbbbb\nbranch refs/heads/feature",
    "worktree /repos/app.old\nHEAD ccccc\nbranch refs/heads/old\nprunable gitdir file points to non-existent location",
  ].join("\n\n"), "/repos/app");

  assert.deepEqual(worktrees, [
    { path: "/repos/app", repository: "/repos/app", branch: "main", main: true },
    { path: "/repos/app.feature", repository: "/repos/app", branch: "feature", main: false },
  ]);
});

test("normalizes persisted state and drops invalid or duplicate records", () => {
  assert.deepEqual(normalizeState({
    version: 99,
    features: [
      { id: "a", name: "one", worktrees: ["/repo/a/", "/repo/a", ""] },
      { id: "a", name: "duplicate", worktrees: ["/repo/b"] },
      { id: "", name: "invalid", worktrees: [] },
      null,
    ],
  }), {
    version: 1,
    features: [{ id: "a", name: "one", worktrees: ["/repo/a"], rootPath: null }],
    worktreeParents: {},
  });
});

test("creates feature groups and attaches or detaches worktrees without duplicates", () => {
  const created = createFeature({ features: [] }, "Journey redesign", "now");
  assert.ok(created);
  assert.equal(created.feature.id, "feature-journey-redesign-now");
  assert.equal(created.feature.rootPath, null);
  const attached = attachWorktree(created.state, created.feature.id, "/repo-a/branch/");
  const duplicate = attachWorktree(attached, created.feature.id, "/repo-a/branch");
  assert.deepEqual(duplicate.features[0].worktrees, ["/repo-a/branch"]);
  assert.deepEqual(detachWorktree(duplicate, created.feature.id, "/repo-a/branch").features[0].worktrees, []);
  assert.equal(createFeature(created.state, "  "), null);
});

test("removing a feature only removes its metadata and member lookup is exact", () => {
  const first = createFeature({ features: [] }, "one", "1");
  const second = createFeature(first.state, "two", "2");
  const withMember = attachWorktree(second.state, second.feature.id, "/repo/a");

  assert.equal(featureForWorktree(withMember, "/repo/a")?.id, second.feature.id);
  assert.equal(featureForWorktree(withMember, "/repo/ab"), null);
  assert.deepEqual(removeFeature(withMember, second.feature.id).features.map((feature) => feature.id), [first.feature.id]);
});

test("parent links stay within one repository and cannot introduce cycles", () => {
  const checkouts = [
    { path: "/repo/main", repository: "/repo" },
    { path: "/repo/child", repository: "/repo" },
    { path: "/repo/grandchild", repository: "/repo" },
    { path: "/other/main", repository: "/other" },
  ];
  const first = setWorktreeParent({ features: [] }, "/repo/child", "/repo/main", checkouts);
  assert.equal(parentForWorktree(first, "/repo/child"), "/repo/main");
  const second = setWorktreeParent(first, "/repo/grandchild", "/repo/child", checkouts);
  assert.equal(parentForWorktree(second, "/repo/grandchild"), "/repo/child");
  assert.equal(setWorktreeParent(second, "/repo/main", "/repo/grandchild", checkouts), null);
  assert.equal(setWorktreeParent(second, "/repo/child", "/repo/child", checkouts), null);
  assert.equal(setWorktreeParent(second, "/repo/child", "/other/main", checkouts), null);
});

test("feature roots are normalized as optional metadata", () => {
  const created = createFeature({ features: [] }, "feature", "id");
  const withRoot = setFeatureRoot(created.state, created.feature.id, "/home/user/.herdr/features/feature-id/");
  assert.equal(withRoot.features[0].rootPath, "/home/user/.herdr/features/feature-id");
  assert.equal(setFeatureRoot(withRoot, created.feature.id, "").features[0].rootPath, null);
});

test("needs-you list is derived from blocked and finished live agents", () => {
  const waiting = needsYouAgents([
    { address: "idle", status: "idle", seq: 4 },
    { address: "done-old", status: "done", seq: 2 },
    { address: "blocked-old", status: "blocked", seq: 3 },
    { address: "blocked-new", status: "blocked", seq: 7 },
    { address: "working", status: "working", seq: 9 },
  ]);

  assert.deepEqual(waiting.map((agent) => agent.address), ["blocked-new", "blocked-old", "done-old"]);
});

test("bounds the PR cache after both loads and asynchronous result updates", () => {
  const cache = new Map([["first", 1], ["second", 2]]);
  setBoundedCache(cache, "first", "updated", 2);
  assert.deepEqual([...cache], [["second", 2], ["first", "updated"]]);
  setBoundedCache(cache, "third", 3, 2);
  assert.deepEqual([...cache], [["first", "updated"], ["third", 3]]);
});

test("parses PR metadata and distinguishes missing PRs from unavailable results", () => {
  assert.deepEqual(parsePullRequest({
    code: 0,
    stdout: JSON.stringify({ number: 42, title: "Add feature", url: "https://github.com/acme/app/pull/42", state: "OPEN", reviewDecision: "CHANGES_REQUESTED" }),
  }), {
    kind: "found",
    number: 42,
    title: "Add feature",
    url: "https://github.com/acme/app/pull/42",
    state: "open",
    reviewDecision: "changes_requested",
  });
  assert.deepEqual(parsePullRequest({ code: 1, stderr: "no pull request found for branch feature" }), { kind: "none" });
  assert.deepEqual(parsePullRequest({ code: 1, stderr: "authentication required" }), { kind: "unavailable", detail: "authentication required" });
  assert.equal(parsePullRequest({ code: 0, stdout: '{"number":1,"url":"javascript:alert(1)"}' }).kind, "unavailable");
  assert.equal(parsePullRequest({ code: 0, stdout: '{"number":"NaN","url":"https://github.com/acme/app/pull/1"}' }).kind, "unavailable");
});
