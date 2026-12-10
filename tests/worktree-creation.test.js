import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createChildWorktree, parseWorktrees } from "../mods/feature-workspaces/model.js";

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function setupRepository(temp) {
  const repository = join(temp, "app");
  const parent = join(temp, "research");
  mkdirSync(repository, { recursive: true });
  execFileSync("git", ["init", "--initial-branch=main"], { cwd: repository, stdio: "ignore" });
  git(repository, "config", "user.name", "Test User");
  git(repository, "config", "user.email", "test@example.com");
  writeFileSync(join(repository, "README.md"), "initial\n");
  git(repository, "add", "README.md");
  git(repository, "commit", "-m", "initial");
  git(repository, "worktree", "add", "-b", "research", parent);
  writeFileSync(join(parent, "research.md"), "committed context\n");
  git(parent, "add", "research.md");
  git(parent, "commit", "-m", "research context");
  writeFileSync(join(parent, "uncommitted.txt"), "not inherited\n");
  const worktrees = parseWorktrees(git(repository, "worktree", "list", "--porcelain"), repository);
  return { repository, parent, worktrees, parentWorktree: worktrees.find((worktree) => worktree.branch === "research") };
}

function gitRunner({ worktrunk = false, wtPath = null, calls = [] } = {}) {
  return async (command, args, options = {}) => {
    if (command === "wt") {
      calls.push(args);
      if (args[0] === "--version") {
        return worktrunk
          ? { code: 0, stdout: "wt 0.0.test", stderr: "" }
          : { code: 127, stdout: "", stderr: "wt not installed" };
      }
      if (args[0] === "switch" && worktrunk) {
        return { code: 0, stdout: JSON.stringify({ path: wtPath }), stderr: "" };
      }
    }
    const result = spawnSync(command, args, { cwd: options.cwd, encoding: "utf8" });
    if (result.error) throw result.error;
    return { code: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  };
}

test("creates a child from the parent's committed HEAD without copying uncommitted files", async () => {
  const temp = mkdtempSync(join(tmpdir(), "herdr-child-worktree-test-"));
  try {
    const { repository, parent, worktrees, parentWorktree } = setupRepository(temp);
    const directory = join(temp, "worktrees");
    mkdirSync(directory);
    const child = await createChildWorktree({
      parent: parentWorktree,
      branch: "feature/child",
      worktrees,
      execCommand: gitRunner(),
      getWorktreeDirectory: async () => directory,
    });

    const listedChild = parseWorktrees(git(repository, "worktree", "list", "--porcelain"), repository)
      .find((worktree) => worktree.branch === "feature/child");
    assert.equal(child.path, listedChild.path);
    assert.ok(child.path.endsWith("/app/feature-child"));
    assert.equal(git(child.path, "rev-parse", "HEAD"), git(parent, "rev-parse", "HEAD"));
    assert.equal(readFileSync(join(child.path, "research.md"), "utf8"), "committed context\n");
    assert.equal(existsSync(join(child.path, "uncommitted.txt")), false);
    assert.equal(existsSync(join(parent, "uncommitted.txt")), true);
    assert.equal(git(repository, "branch", "--show-current"), "main");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("delegates child creation to Worktrunk with current-HEAD base when available", async () => {
  const temp = mkdtempSync(join(tmpdir(), "herdr-child-worktrunk-test-"));
  try {
    const { parentWorktree, worktrees } = setupRepository(temp);
    const expectedPath = join(temp, "worktrunk-selected", "child");
    const calls = [];
    let requestedDirectory = false;
    const child = await createChildWorktree({
      parent: parentWorktree,
      branch: "feature/child",
      worktrees,
      execCommand: gitRunner({ worktrunk: true, wtPath: expectedPath, calls }),
      getWorktreeDirectory: async () => { requestedDirectory = true; return join(temp, "unused"); },
    });

    assert.equal(child.path, expectedPath);
    assert.ok(calls.some((args) => args[0] === "switch" && args.includes("--create") && args.includes("--base") && args.includes("@")));
    assert.equal(requestedDirectory, false);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("does not create a branch that already exists", async () => {
  const temp = mkdtempSync(join(tmpdir(), "herdr-existing-branch-test-"));
  try {
    const { parentWorktree, worktrees } = setupRepository(temp);
    let worktrunkChecked = false;
    const execCommand = async (command, args, options) => {
      if (command === "wt") worktrunkChecked = true;
      return gitRunner()(command, args, options);
    };

    await assert.rejects(createChildWorktree({
      parent: parentWorktree,
      branch: "main",
      worktrees,
      execCommand,
      getWorktreeDirectory: async () => join(temp, "unused"),
    }), /already exists/);
    assert.equal(worktrunkChecked, false);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
