import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  createChildWorktree, discoverRepository, ensureFeatureContextTab, ensureFeatureMemberTab,
  ensureFeatureWorkspace, focusAgent, focusHerdrTab, focusHerdrWorkspace,
  listRepositoryWorktrees, lookupPullRequest, openWorktreeInWorkspace,
  lookupPullRequestAsync, lookupPullRequestsAsync, parseAgentStatusEvent, parseHerdrResponse,
  runCommand, runCommandAsync, terminalLink,
} from "../src/commands.js";
import { openBoard } from "../src/open-board.js";

const repo = "/tmp/repo";
const parent = { path: "/tmp/repo.wt/parent", repository: repo, branch: "feature/parent" };
const worktreeList = `worktree ${repo}\nHEAD abc\nbranch refs/heads/main\n\nworktree /tmp/repo.wt/parent\nHEAD def\nbranch refs/heads/feature/parent\n\nworktree /tmp/repo.wt/child\nHEAD ghi\nbranch refs/heads/feature/child\n`;

function success(stdout = "") { return { code: 0, stdout, stderr: "" }; }
function failure(code = 1, stderr = "") { return { code, stdout: "", stderr }; }

test("discovers the primary repository root from a linked worktree", () => {
  const calls = [];
  const run = (command, args, options) => {
    calls.push({ command, args, cwd: options.cwd });
    if (args[0] === "rev-parse") return success(`${parent.path}\n`);
    if (args[0] === "worktree") return success(worktreeList);
    return failure();
  };
  assert.equal(discoverRepository(parent.path, run), repo);
  assert.deepEqual(calls.map((call) => call.args[0]), ["rev-parse", "worktree"]);
});

test("expands a home-relative repository path before running Git", () => {
  const calls = [];
  const run = (command, args, options) => {
    calls.push({ command, args, cwd: options.cwd });
    if (args[0] === "rev-parse") return success(`${repo}\n`);
    if (args[0] === "worktree") return success(worktreeList);
    return failure();
  };

  assert.equal(discoverRepository("~/Documents/project", run), repo);
  assert.equal(calls[0].cwd, path.join(os.homedir(), "Documents/project"));
});

test("discovers a bare repository root and its linked worktrees", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "herdr-bare-repository-"));
  const source = path.join(directory, "source");
  const repository = path.join(directory, "repository.git");
  const checkout = path.join(directory, "checkout");
  await mkdir(source);
  try {
    const git = (args, cwd = source) => {
      const result = runCommand("git", args, { cwd });
      assert.equal(result.code, 0, result.stderr);
      return result.stdout.trim();
    };
    git(["init", "-b", "main"]);
    git(["config", "user.name", "Feature Workspaces Test"]);
    git(["config", "user.email", "test@example.invalid"]);
    await writeFile(path.join(source, "tracked.txt"), "main\n");
    git(["add", "tracked.txt"]);
    git(["commit", "-m", "main"]);
    git(["clone", "--bare", source, repository]);
    git(["worktree", "add", checkout, "main"], repository);

    const discovered = discoverRepository(repository);
    assert.equal(discovered, await realpath(checkout));
    assert.deepEqual(listRepositoryWorktrees(discovered).map((worktree) => worktree.path), [await realpath(checkout)]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("uses Worktrunk as the child-worktree lifecycle adapter and opens it in Herdr", () => {
  const calls = [];
  const run = (command, args, options) => {
    calls.push({ command, args, options });
    if (command === "git" && args[0] === "check-ref-format") return success();
    if (command === "git" && args[0] === "show-ref") return failure(1);
    if (command === "wt" && args[0] === "--version") return success("wt 0.1.0");
    if (command === "wt" && args[0] === "switch") return success(JSON.stringify({ branch: "feature/child", path: "/tmp/repo.wt/child" }));
    if (command === "git" && args[0] === "worktree") return success(worktreeList);
    return failure(1, "unexpected command");
  };
  const herdrCalls = [];
  const herdr = (args) => { herdrCalls.push(args); return success(JSON.stringify({ result: { worktree: { path: "/tmp/repo.wt/child" } } })); };

  const child = createChildWorktree({ parent, branch: "feature/child", worktrees: [parent], run, runHerdr: herdr });
  assert.equal(child.path, "/tmp/repo.wt/child");
  assert.equal(child.branch, "feature/child");
  assert.deepEqual(calls.find((call) => call.command === "wt" && call.args[0] === "switch").args,
    ["switch", "--create", "feature/child", "--base=@", "--no-cd", "--format=json"]);
  assert.deepEqual(herdrCalls[0], ["worktree", "open", "--cwd", repo, "--path", "/tmp/repo.wt/child", "--no-focus"]);
});

test("anchors a shared workspace to a member worktree and creates its context tab", () => {
  const calls = [];
  const workspaces = [];
  const tabs = [];
  const herdr = (args) => {
    calls.push(args);
    if (args[0] === "workspace" && args[1] === "list") {
      return success(JSON.stringify({ result: { workspaces } }));
    }
    if (args[0] === "worktree" && args[1] === "open") {
      const checkoutPath = args[args.indexOf("--path") + 1];
      workspaces.push({
        workspace_id: "wF",
        label: args[args.indexOf("--label") + 1],
        worktree: { checkout_path: checkoutPath },
      });
      return success(JSON.stringify({
        result: { workspace: { workspace_id: "wF", worktree: { checkout_path: checkoutPath } }, tab: { tab_id: "wF:t1" } },
      }));
    }
    if (args[0] === "workspace" && args[1] === "rename") {
      const workspace = workspaces.find((item) => item.workspace_id === args[2]);
      workspace.label = args.slice(3).join(" ");
      return success(JSON.stringify({ result: {} }));
    }
    if (args[0] === "tab" && args[1] === "list") {
      return success(JSON.stringify({ result: { tabs } }));
    }
    if (args[0] === "tab" && args[1] === "create") {
      const tabId = `wF:t${tabs.length + 2}`;
      tabs.push({ tab_id: tabId, label: args[args.indexOf("--label") + 1] });
      return success(JSON.stringify({ result: { tab: { tab_id: tabId } } }));
    }
    return success(JSON.stringify({ result: {} }));
  };
  const feature = { id: "feature-123456789abc", name: "Checkout flow", rootPath: "/tmp/features/checkout-flow", workspaceId: null };
  const anchorPath = "/tmp/repo";
  const workspaceId = ensureFeatureWorkspace(feature, anchorPath, "/tmp/repo", herdr);

  assert.equal(workspaceId, "wF");
  assert.deepEqual(calls[1], [
    "worktree", "open", "--cwd", "/tmp/repo", "--path", anchorPath,
    "--label", "feature-123456789abc", "--no-focus",
  ]);
  assert.deepEqual(calls[2], ["workspace", "rename", "wF", feature.name]);
  assert.equal(workspaces[0].label, feature.name);
  assert.equal(ensureFeatureWorkspace({ ...feature, workspaceId }, anchorPath, "/tmp/repo", herdr), workspaceId);
  assert.equal(calls.filter((args) => args[0] === "worktree" && args[1] === "open").length, 1);

  const member = { repository: "/tmp/repo", path: "/tmp/repo.wt/feature", branch: "feature/checkout-flow" };
  openWorktreeInWorkspace(member, workspaceId, { herdr });
  assert.deepEqual(calls.at(-1), [
    "worktree", "open", "--workspace", "wF", "--path", member.path, "--no-focus",
  ]);
  openWorktreeInWorkspace(member, workspaceId, { herdr, focus: true });
  assert.equal(calls.at(-1).at(-1), "--focus");

  assert.equal(ensureFeatureContextTab(feature, workspaceId, herdr), "wF:t2");
  assert.deepEqual(calls.at(-2), ["tab", "list", "--workspace", "wF"]);
  assert.deepEqual(calls.at(-1), [
    "tab", "create", "--workspace", "wF", "--cwd", feature.rootPath,
    "--label", "shared context", "--no-focus",
  ]);
  assert.equal(ensureFeatureContextTab(feature, workspaceId, herdr), "wF:t2");
  const assistantWorktree = { repository: "/tmp/assistant-app", path: "/tmp/assistant.wt/feature", branch: "feature/checkout-flow" };
  assert.equal(ensureFeatureMemberTab(workspaceId, assistantWorktree, herdr), "wF:t3");
  assert.deepEqual(calls.at(-1), [
    "tab", "create", "--workspace", "wF", "--cwd", assistantWorktree.path,
    "--label", "assistant-app · feature/checkout-flow", "--no-focus",
  ]);
  assert.equal(ensureFeatureMemberTab(workspaceId, assistantWorktree, herdr), "wF:t3");
  assert.equal(calls.filter((args) => args[0] === "tab" && args[1] === "create").length, 2);

  focusHerdrTab("wF:t3", herdr);
  assert.deepEqual(calls.at(-1), ["tab", "focus", "wF:t3"]);
  focusHerdrWorkspace(workspaceId, herdr);
  assert.deepEqual(calls.at(-1), ["workspace", "focus", "wF"]);
});

test("reuses the feature anchor instead of a stale workspace on the repository root", () => {
  const calls = [];
  const workspaces = [
    { workspace_id: "wY", label: "Checkout flow", worktree: { checkout_path: "/tmp/repo" } },
    { workspace_id: "wF", label: "old feature label", worktree: { checkout_path: "/tmp/repo.wt/feature" } },
  ];
  const herdr = (args) => {
    calls.push(args);
    if (args[0] === "workspace" && args[1] === "list") {
      return success(JSON.stringify({ result: { workspaces } }));
    }
    if (args[0] === "workspace" && args[1] === "rename") {
      return success(JSON.stringify({ result: {} }));
    }
    return success(JSON.stringify({ result: {} }));
  };

  const workspaceId = ensureFeatureWorkspace({
    id: "feature-123456789abc",
    name: "Checkout flow",
    rootPath: "/tmp/features/checkout-flow",
    workspaceId: "wY",
  }, "/tmp/repo.wt/feature", "/tmp/repo", herdr);

  assert.equal(workspaceId, "wF");
  assert.deepEqual(calls, [
    ["workspace", "list"],
    ["workspace", "rename", "wF", "Checkout flow"],
  ]);
});

test("surfaces Herdr API errors when opening a Worktrunk-created child", () => {
  const run = (command, args) => {
    if (command === "git" && args[0] === "check-ref-format") return success();
    if (command === "git" && args[0] === "show-ref") return failure(1);
    if (command === "wt" && args[0] === "--version") return success("wt 0.1.0");
    if (command === "wt" && args[0] === "switch") return success(JSON.stringify({ path: "/tmp/repo.wt/child" }));
    return failure(127);
  };
  const herdr = () => success(JSON.stringify({ error: { code: "workspace_not_found", message: "workspace not found" } }));
  assert.throws(() => createChildWorktree({ parent, branch: "feature/child", worktrees: [parent], run, runHerdr: herdr }), /Herdr could not open it: workspace not found/);
});

test("creates a real child worktree from the parent commit without copying dirty files", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "herdr-child-worktree-"));
  const repository = path.join(directory, "repo");
  const childPath = path.join(directory, "child-worktree");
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
    await writeFile(path.join(repository, "tracked.txt"), "main\n");
    git(["add", "tracked.txt"]);
    git(["commit", "-m", "main"]);
    git(["switch", "-c", "feature/parent"]);
    await writeFile(path.join(repository, "tracked.txt"), "parent\n");
    git(["commit", "-am", "parent"]);
    await writeFile(path.join(repository, "uncommitted.txt"), "not copied\n");
    const parentHead = git(["rev-parse", "HEAD"]);
    const parent = { path: repository, repository, branch: "feature/parent" };
    const run = (command, args, options) => command === "wt"
      ? failure(127, "Worktrunk is not installed in this test")
      : runCommand(command, args, options);
    const runHerdr = (args) => {
      assert.deepEqual(args.slice(0, 2), ["worktree", "create"]);
      assert.equal(args[args.indexOf("--base") + 1], parentHead);
      const result = runCommand("git", ["worktree", "add", "-b", args[args.indexOf("--branch") + 1], childPath, parentHead], { cwd: repository });
      if (result.code !== 0) return result;
      return success(JSON.stringify({ result: { worktree: { path: childPath } } }));
    };

    const child = createChildWorktree({ parent, branch: "feature/child", worktrees: [parent], run, runHerdr });
    assert.equal(child.path, childPath);
    assert.equal(runCommand("git", ["rev-parse", "HEAD"], { cwd: childPath }).stdout.trim(), parentHead);
    await assert.rejects(readFile(path.join(childPath, "uncommitted.txt")), { code: "ENOENT" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("explains that an unborn repository needs an initial commit", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "herdr-unborn-head-"));
  const repository = path.join(directory, "repo");
  await mkdir(repository);
  try {
    const init = runCommand("git", ["init", "-b", "main"], { cwd: repository });
    assert.equal(init.code, 0, init.stderr);
    const parent = listRepositoryWorktrees(repository)[0];
    let herdrCalls = 0;
    const run = (command, args, options) => command === "wt"
      ? failure(127, "Worktrunk is not installed in this test")
      : runCommand(command, args, options);
    assert.throws(() => createChildWorktree({
      parent,
      branch: "feature/repro",
      worktrees: [parent],
      run,
      runHerdr: () => { herdrCalls++; return success(); },
    }), /no commits yet.*initial commit/i);
    assert.equal(herdrCalls, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("uses Herdr's native worktree command when Worktrunk is missing", () => {
  const calls = [];
  const run = (command, args) => {
    calls.push({ command, args });
    if (command === "git" && args[0] === "check-ref-format") return success();
    if (command === "git" && args[0] === "show-ref") return failure(1);
    if (command === "wt") return failure(127, "not found");
    if (command === "git" && args[0] === "rev-parse") return success("abc123\n");
    if (command === "git" && args[0] === "worktree") return success(worktreeList);
    return failure();
  };
  const herdr = (args) => {
    calls.push({ command: "herdr", args });
    return success(JSON.stringify({ result: { worktree: { path: "/tmp/repo.wt/child" } } }));
  };
  const child = createChildWorktree({ parent, branch: "feature/child", worktrees: [parent], run, runHerdr: herdr });
  assert.equal(child.path, "/tmp/repo.wt/child");
  assert.deepEqual(calls.find((call) => call.command === "herdr").args, [
    "worktree", "create", "--cwd", repo, "--branch", "feature/child", "--base", "abc123", "--no-focus",
  ]);
});

test("refuses to create a child from a stale parent snapshot", () => {
  let calls = 0;
  assert.throws(() => createChildWorktree({
    parent, branch: "feature/child", worktrees: [],
    run: () => { calls++; return success(); },
    runHerdr: () => { calls++; return success(); },
  }), /parent worktree is no longer available/);
  assert.equal(calls, 0);
});

test("rejects invalid or already existing child branches before creation", () => {
  let herdrCalls = 0;
  const invalid = (command, args) => command === "git" && args[0] === "check-ref-format" ? failure(1, "invalid ref") : failure(1);
  assert.throws(() => createChildWorktree({ parent, branch: "bad branch", worktrees: [parent], run: invalid, runHerdr: () => { herdrCalls++; return success(); } }), /invalid ref/);
  const existing = (command, args) => {
    if (command === "git" && args[0] === "check-ref-format") return success();
    if (command === "git" && args[0] === "show-ref") return success();
    return failure();
  };
  assert.throws(() => createChildWorktree({ parent, branch: "feature/existing", worktrees: [parent], run: existing, runHerdr: () => { herdrCalls++; return success(); } }), /already exists/);
  assert.equal(herdrCalls, 0);
});

test("uses Worktrunk PR data before the GitHub CLI fallback", () => {
  const calls = [];
  const run = (command, args, options) => {
    calls.push({ command, args, options });
    if (command === "wt" && args[0] === "--version") return success();
    if (command === "wt") return success(JSON.stringify({ items: [{ worktree: { path: parent.path }, pr: { number: 42, url: "https://github.com/a/b/pull/42" }, checks: { status: "passed" } }] }));
    if (command === "gh") return success(JSON.stringify({ number: 7, url: "https://github.com/a/b/pull/7" }));
    return failure(127);
  };
  assert.equal(lookupPullRequest(parent, { run }).number, 42);
  assert.equal(calls.some((call) => call.command === "gh"), false);
  assert.deepEqual(calls[1].args, ["list", "--format=json", "--full"]);

  const fallback = (command, args) => command === "wt" ? failure(127) : success(JSON.stringify({ number: 7, url: "https://github.com/a/b/pull/7" }));
  assert.equal(lookupPullRequest(parent, { run: fallback }).number, 7);
});

test("looks up PR/MR details asynchronously using Worktrunk and the GitHub fallback", async () => {
  const calls = [];
  const run = async (command, args, options) => {
    calls.push({ command, args, options });
    if (command === "wt" && args[0] === "--version") return success("wt 0.1.0");
    if (command === "wt") return success(JSON.stringify({ items: [{ worktree: { path: parent.path }, pr: { number: 42, url: "https://github.com/a/b/pull/42" } }] }));
    return failure(127);
  };
  assert.equal((await lookupPullRequestAsync(parent, { run })).number, 42);
  assert.equal(calls.some((call) => call.command === "gh"), false);

  const fallback = async (command) => command === "wt"
    ? failure(127, "not found")
    : success(JSON.stringify({ number: 7, url: "https://github.com/a/b/pull/7" }));
  assert.equal((await lookupPullRequestAsync(parent, { run: fallback })).number, 7);
});

test("fetches Worktrunk PR data once for all worktrees in a repository", async () => {
  const child = { path: "/tmp/repo.wt/child", repository: repo, branch: "feature/child" };
  const calls = [];
  const run = async (command, args, options) => {
    calls.push({ command, args, options });
    if (command === "wt" && args[0] === "--version") return success("wt 0.1.0");
    if (command === "wt") return success(JSON.stringify({ items: [
      { worktree: { path: parent.path }, pr: { number: 42, url: "https://github.com/a/b/pull/42" } },
      { worktree: { path: child.path }, pr: { number: 43, url: "https://github.com/a/b/pull/43" } },
    ] }));
    return failure(127);
  };
  const results = await lookupPullRequestsAsync([parent, child], { run });
  assert.equal(results.get(parent.path).number, 42);
  assert.equal(results.get(child.path).number, 43);
  assert.equal(calls.filter((call) => call.command === "wt" && call.args[0] === "list").length, 1);
});

test("runs commands asynchronously and captures stdout", async () => {
  const result = await runCommandAsync(process.execPath, ["-e", "process.stdout.write('async output')"]);
  assert.equal(result.code, 0);
  assert.equal(result.stdout, "async output");
});

test("opens the board as an overlay on the active workspace", () => {
  let args;
  openBoard({ HERDR_PLUGIN_ID: "herdr.feature-workspaces" }, (value) => {
    args = value;
    return success(JSON.stringify({ result: {} }));
  });
  assert.deepEqual(args, [
    "plugin", "pane", "open", "--plugin", "herdr.feature-workspaces",
    "--entrypoint", "board", "--placement", "overlay", "--focus",
  ]);
});

test("parses Herdr agent status hooks and ignores unrelated states", () => {
  const envelope = {
    event: "pane_agent_status_changed",
    data: { type: "pane_agent_status_changed", pane_id: "w1:p2", workspace_id: "w1", agent_status: "blocked", display_agent: "claude", title: "Review changes" },
  };
  assert.deepEqual(parseAgentStatusEvent(JSON.stringify(envelope)), {
    paneId: "w1:p2", workspaceId: "w1", agent: "claude", title: "Review changes", status: "blocked",
  });
  assert.equal(parseAgentStatusEvent({ event: "pane_agent_status_changed", data: { pane_id: "w1:p2", agent_status: "working" } }).status, "working");
  assert.equal(parseAgentStatusEvent("not json"), null);
});

test("focuses agents by name and emits safe terminal hyperlinks", () => {
  let args;
  focusAgent({ name: "reviewer", pane_id: "w1:p2" }, (value) => { args = value; return success(JSON.stringify({ result: {} })); });
  assert.deepEqual(args, ["agent", "focus", "reviewer"]);
  assert.match(terminalLink("https://github.com/a/b/pull/1", "#1 title"), /github.com/);
  assert.doesNotMatch(terminalLink("javascript:alert(1)", "unsafe"), /javascript/);
});

test("rejects Herdr API errors and invalid response JSON", () => {
  assert.throws(() => parseHerdrResponse(failure(1, "api failed")), /api failed/);
  assert.throws(() => parseHerdrResponse(success("not json")), /invalid JSON/);
});
