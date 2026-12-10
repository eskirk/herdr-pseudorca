import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createChildWorktree, listRepositoryWorktrees, runCommand } from "../src/commands.js";
import { createFeatureWithWorktrees, defaultFeatureBranch } from "../src/feature-creation.js";

const repository = "/tmp/feature-repo";
const secondRepository = "/tmp/second-feature-repo";
const parent = { path: repository, repository, branch: "main" };
const secondParent = { path: secondRepository, repository: secondRepository, branch: "main" };
const child = { path: "/tmp/feature-repo-feature-branch", repository, branch: "feature/new-feature" };
const secondChild = { path: "/tmp/second-feature-repo-feature-branch", repository: secondRepository, branch: "feature/new-feature" };

test("derives a safe default branch name from the feature title", () => {
  assert.equal(defaultFeatureBranch("New Feature / API 2"), "feature/new-feature-api-2");
  assert.equal(defaultFeatureBranch("..."), "feature/feature");
});

test("creates a feature with an initial worktree in each selected repository", () => {
  const state = {
    version: 1,
    repositories: [repository, secondRepository],
    features: [],
    worktreeParents: {},
    agentStatuses: {},
  };
  const calls = [];
  const created = createFeatureWithWorktrees({
    state,
    name: "New Feature",
    branch: child.branch,
    parents: [parent, secondParent],
    worktrees: [parent, secondParent],
    createWorktree: (args) => {
      calls.push(args);
      return args.parent === parent ? child : secondChild;
    },
  });

  assert.deepEqual(calls.map((args) => args.parent), [parent, secondParent]);
  assert.deepEqual(calls.map((args) => args.branch), [child.branch, child.branch]);
  assert.deepEqual(created.feature.worktrees, [child.path, secondChild.path]);
  assert.equal(created.state.worktreeParents[child.path], parent.path);
  assert.equal(created.state.worktreeParents[secondChild.path], secondParent.path);
  assert.deepEqual(created.state.repositories, [repository, secondRepository]);
  assert.deepEqual(state.features, []);
});

test("creates the initial feature worktree in a real temporary Git repository", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "herdr-feature-create-"));
  const repository = path.join(directory, "repo");
  const childPath = path.join(directory, "feature-worktree");
  await mkdir(repository);
  try {
    const git = (args) => {
      const result = runCommand("git", args, { cwd: repository });
      assert.equal(result.code, 0, result.stderr);
      return result.stdout.trim();
    };
    git(["init", "-b", "main"]);
    git(["config", "user.name", "Feature Workspaces Test"]);
    git(["config", "user.email", "test@example.invalid"]);
    await writeFile(path.join(repository, "tracked.txt"), "initial\n");
    git(["add", "tracked.txt"]);
    git(["commit", "-m", "initial"]);
    const parentHead = git(["rev-parse", "HEAD"]);
    const run = (command, args, options) => command === "wt"
      ? { code: 127, stdout: "", stderr: "Worktrunk is not installed in this test" }
      : runCommand(command, args, options);
    const runHerdr = (args) => {
      assert.deepEqual(args.slice(0, 2), ["worktree", "create"]);
      assert.equal(args[args.indexOf("--base") + 1], parentHead);
      const result = runCommand("git", [
        "worktree", "add", "-b", args[args.indexOf("--branch") + 1], childPath, parentHead,
      ], { cwd: repository });
      if (result.code !== 0) return result;
      return { code: 0, stdout: JSON.stringify({ result: { worktree: { path: childPath } } }), stderr: "" };
    };
    const worktrees = listRepositoryWorktrees(repository, run);
    const parent = worktrees.find((worktree) => worktree.main);
    assert.ok(parent, "the repository should expose its main worktree");
    const created = createFeatureWithWorktrees({
      state: { version: 1, repositories: [repository], features: [], worktreeParents: {}, agentStatuses: {} },
      name: "Search Insights",
      branch: defaultFeatureBranch("Search Insights"),
      parents: [parent],
      worktrees,
      createWorktree: (args) => createChildWorktree({ ...args, run, runHerdr }),
    });

    assert.equal(created.created[0].worktree.path, childPath);
    assert.deepEqual(created.feature.worktrees, [childPath]);
    assert.equal(created.state.worktreeParents[childPath], parent.path);
    assert.equal(runCommand("git", ["rev-parse", "HEAD"], { cwd: childPath }).stdout.trim(), parentHead);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("retains successful worktrees when a later repository setup fails", () => {
  const state = {
    version: 1,
    repositories: [repository, secondRepository],
    features: [],
    worktreeParents: {},
    agentStatuses: {},
  };
  const created = createFeatureWithWorktrees({
    state,
    name: "New Feature",
    branch: child.branch,
    parents: [parent, secondParent],
    worktrees: [parent, secondParent],
    createWorktree: ({ parent: selectedParent }) => {
      if (selectedParent === secondParent) throw new Error("setup hook failed");
      return child;
    },
  });

  assert.equal(created.created.length, 1);
  assert.equal(created.failed.parent, secondParent);
  assert.match(created.failed.error.message, /setup hook failed/);
  assert.deepEqual(created.feature.worktrees, [child.path]);
});

test("does not create feature state when the first worktree creation fails", () => {
  const state = {
    version: 1,
    repositories: [repository],
    features: [],
    worktreeParents: {},
    agentStatuses: {},
  };
  const before = structuredClone(state);
  assert.throws(() => createFeatureWithWorktrees({
    state,
    name: "New Feature",
    branch: child.branch,
    parents: [parent],
    worktrees: [parent],
    createWorktree: () => { throw new Error("branch already exists"); },
  }), /branch already exists/);
  assert.deepEqual(state, before);
});
