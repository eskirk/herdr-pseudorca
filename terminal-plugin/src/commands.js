import { execFile, spawnSync } from "node:child_process";
import path from "node:path";
import { homedir } from "node:os";
import { promisify } from "node:util";
import {
  normalizePath, parseGhPullRequest, parseWorktrees, parseWorktrunkList,
} from "./model.js";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_BUFFER = 8 * 1024 * 1024;
const execFileAsync = promisify(execFile);

export function runCommand(command, args = [], options = {}) {
  const interactive = Boolean(options.interactive);
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    encoding: "utf8",
    timeout: options.timeout ?? DEFAULT_TIMEOUT_MS,
    maxBuffer: options.maxBuffer ?? MAX_BUFFER,
    stdio: interactive ? ["inherit", "pipe", "inherit"] : ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const errorCode = result.error?.code;
  return {
    code: result.status ?? (errorCode === "ETIMEDOUT" ? 124 : 127),
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? result.error?.message ?? "",
    error: result.error ?? null,
    signal: result.signal ?? null,
  };
}

export async function runCommandAsync(command, args = [], options = {}) {
  try {
    const result = await execFileAsync(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      encoding: "utf8",
      timeout: options.timeout ?? DEFAULT_TIMEOUT_MS,
      maxBuffer: options.maxBuffer ?? MAX_BUFFER,
      windowsHide: true,
      signal: options.signal,
    });
    return { code: 0, stdout: result.stdout ?? "", stderr: result.stderr ?? "", error: null, signal: null };
  } catch (error) {
    return {
      code: error.status ?? (error.code === "ETIMEDOUT" ? 124 : 127),
      stdout: error.stdout ?? "",
      stderr: error.stderr ?? error.message ?? "",
      error,
      signal: error.signal ?? null,
    };
  }
}

export function herdrBinary(env = process.env) {
  return env.HERDR_BIN_PATH || "herdr";
}

export function runHerdr(args, options = {}) {
  return (options.run ?? runCommand)(herdrBinary(options.env), args, options);
}

export function runHerdrAsync(args, options = {}) {
  return (options.run ?? runCommandAsync)(herdrBinary(options.env), args, options);
}

export function parseHerdrResponse(result) {
  if (!result || result.code !== 0) {
    const message = String(result?.stderr ?? result?.stdout ?? "Herdr command failed.").trim();
    throw new Error(message || "Herdr command failed.");
  }
  try {
    const response = JSON.parse(result.stdout);
    if (response?.error) throw new Error(response.error.message ?? response.error.code ?? "Herdr request failed.");
    return response?.result ?? response;
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error("Herdr returned invalid JSON.");
    throw error;
  }
}

export function discoverRepository(directory, run = runCommand) {
  const repositoryDirectory = expandHomePath(directory);
  const top = run("git", ["rev-parse", "--show-toplevel"], { cwd: repositoryDirectory });
  if (top.code !== 0) {
    const bare = run("git", ["rev-parse", "--is-bare-repository"], { cwd: repositoryDirectory });
    if (bare.code !== 0 || bare.stdout.trim() !== "true") {
      throw new Error(top.stderr.trim() || "Choose a directory inside a Git repository.");
    }
    const list = run("git", ["worktree", "list", "--porcelain"], { cwd: repositoryDirectory });
    if (list.code !== 0) throw new Error(list.stderr.trim() || "Could not list Git worktrees.");
    const bareRoot = parseBareRepositoryRoot(list.stdout);
    if (!bareRoot) throw new Error("Could not locate the bare Git repository root.");
    const worktrees = parseWorktrees(list.stdout, bareRoot);
    return worktrees.find((worktree) => !worktree.prunable)?.path ?? bareRoot;
  }

  const topPath = normalizePath(top.stdout.trim());
  const list = run("git", ["worktree", "list", "--porcelain"], { cwd: topPath });
  if (list.code !== 0) throw new Error(list.stderr.trim() || "Could not list Git worktrees.");
  const worktrees = parseWorktrees(list.stdout, topPath);
  return worktrees.find((worktree) => worktree.main)?.path ?? topPath;
}

function expandHomePath(value) {
  const input = String(value ?? "").trim();
  if (input === "~") return homedir();
  if (input.startsWith("~/")) return path.join(homedir(), input.slice(2));
  return input;
}

function parseBareRepositoryRoot(text) {
  const block = String(text ?? "").split(/\n\s*\n+/).find((entry) => entry.split(/\r?\n/).includes("bare"));
  const worktreeLine = block?.split(/\r?\n/).find((line) => line.startsWith("worktree "));
  return normalizePath(worktreeLine?.slice("worktree ".length));
}

export function listRepositoryWorktrees(repository, run = runCommand) {
  const result = run("git", ["worktree", "list", "--porcelain"], { cwd: repository });
  if (result.code !== 0) throw new Error(result.stderr.trim() || "git worktree list failed.");
  return parseWorktrees(result.stdout, repository);
}

export function listHerdrAgents(herdr = runHerdr) {
  return parseHerdrResponse(herdr(["agent", "list"])).agents ?? [];
}

export function listHerdrWorkspaces(herdr = runHerdr) {
  return parseHerdrResponse(herdr(["workspace", "list"])).workspaces ?? [];
}

export function openWorktree(worktree, herdr = runHerdr) {
  const result = herdr([
    "worktree", "open", "--cwd", worktree.repository,
    "--path", worktree.path, "--focus",
  ]);
  return parseHerdrResponse(result);
}

export function openWorktreeInWorkspace(worktree, workspaceId, options = {}) {
  if (!workspaceId) throw new Error("A Herdr workspace id is required.");
  const herdr = options.herdr ?? runHerdr;
  const focus = Boolean(options.focus);
  return parseHerdrResponse(herdr([
    "worktree", "open", "--workspace", workspaceId,
    "--path", worktree.path, focus ? "--focus" : "--no-focus",
  ]));
}

export function focusAgent(agent, herdr = runHerdr) {
  const target = agent.name || agent.pane_id;
  if (!target) throw new Error("This agent has no focusable pane id.");
  return parseHerdrResponse(herdr(["agent", "focus", target]));
}

export function ensureFeatureWorkspace(feature, anchorPath, repositoryPath, herdr = runHerdr) {
  if (!feature.rootPath) throw new Error("This feature does not have a shared directory yet.");
  if (!anchorPath || !repositoryPath) throw new Error("A Git worktree is required to anchor the shared Herdr workspace.");

  const label = featureWorkspaceLabel(feature.id);
  const existingWorkspaces = listHerdrWorkspaces(herdr);
  const anchor = normalizePath(anchorPath);
  const existing = existingWorkspaces.find((workspace) =>
    normalizePath(workspace.worktree?.checkout_path ?? "") === anchor
  );
  let workspaceId = existing?.workspace_id;

  if (!workspaceId) {
    const response = parseHerdrResponse(herdr([
      "worktree", "open", "--cwd", repositoryPath, "--path", anchorPath,
      "--label", label, "--no-focus",
    ]));
    const openedPath = response?.workspace?.worktree?.checkout_path;
    if (openedPath && normalizePath(openedPath) !== anchor) {
      throw new Error(`Herdr opened ${openedPath} instead of the feature anchor ${anchorPath}.`);
    }
    workspaceId = response?.workspace_id ?? response?.workspaceId ?? response?.workspace?.workspace_id ?? response?.workspace?.id ?? response?.id;
    if (!workspaceId) {
      workspaceId = listHerdrWorkspaces(herdr)
        .find((workspace) => normalizePath(workspace.worktree?.checkout_path ?? "") === anchor)?.workspace_id;
    }
    if (!workspaceId) throw new Error("Herdr did not return an id for the shared feature workspace.");
  }

  workspaceId = String(workspaceId);
  const workspace = existingWorkspaces.find((item) => String(item.workspace_id) === workspaceId);
  if (workspace?.label !== feature.name) {
    parseHerdrResponse(herdr(["workspace", "rename", workspaceId, feature.name]));
  }
  return workspaceId;
}

export function ensureFeatureContextTab(feature, workspaceId, herdr = runHerdr) {
  if (!feature.rootPath) throw new Error("This feature does not have a shared directory yet.");
  if (!workspaceId) throw new Error("A Herdr workspace id is required.");
  return ensureWorkspaceTab(workspaceId, feature.rootPath, "shared context", herdr);
}

export function ensureFeatureMemberTab(workspaceId, worktree, herdr = runHerdr) {
  if (!workspaceId) throw new Error("A Herdr workspace id is required.");
  const repository = path.basename(worktree.repository);
  const branch = worktree.branch || path.basename(worktree.path);
  return ensureWorkspaceTab(workspaceId, worktree.path, `${repository} · ${branch}`, herdr);
}

function ensureWorkspaceTab(workspaceId, cwd, label, herdr) {
  const findTab = () => parseHerdrResponse(herdr(["tab", "list", "--workspace", workspaceId])).tabs
    ?.find((tab) => tab.label === label);
  const existing = findTab();
  if (existing) return existing.tab_id ?? existing.id;

  const response = parseHerdrResponse(herdr([
    "tab", "create", "--workspace", workspaceId,
    "--cwd", cwd, "--label", label, "--no-focus",
  ]));
  const tabId = response?.tab_id ?? response?.tabId ?? response?.tab?.tab_id ?? response?.tab?.id;
  if (tabId) return String(tabId);
  const created = findTab();
  if (!created) throw new Error(`Herdr did not return an id for the ${label} tab.`);
  return created.tab_id ?? created.id;
}

export function focusHerdrWorkspace(workspaceId, herdr = runHerdr) {
  if (!workspaceId) throw new Error("A Herdr workspace id is required.");
  return parseHerdrResponse(herdr(["workspace", "focus", workspaceId]));
}

export function focusHerdrTab(tabId, herdr = runHerdr) {
  if (!tabId) throw new Error("A Herdr tab id is required.");
  return parseHerdrResponse(herdr(["tab", "focus", tabId]));
}

export function featureWorkspaceLabel(featureId) {
  return `feature-${String(featureId).slice(-12)}`;
}

export function lookupPullRequest(worktree, options = {}) {
  const run = options.run ?? runCommand;
  const wtVersion = run("wt", ["--version"], { cwd: worktree.repository, timeout: 3000 });
  if (wtVersion.code === 0) {
    const result = run("wt", ["list", "--format=json", "--full"], {
      cwd: worktree.repository,
      timeout: options.timeout ?? 60_000,
    });
    if (result.code !== 0) {
      return { kind: "unavailable", message: result.stderr.trim() || "Worktrunk could not fetch forge details." };
    }
    return parseWorktrunkList(result.stdout, worktree.path);
  }

  const result = run("gh", ["pr", "view", "--json", "number,title,url,state,reviewDecision"], {
    cwd: worktree.path,
    timeout: options.timeout ?? 30_000,
  });
  if (result.error?.code === "ENOENT") return { kind: "unavailable", message: "Neither Worktrunk (wt) nor GitHub CLI (gh) is installed." };
  return parseGhPullRequest(result);
}

export async function lookupPullRequestAsync(worktree, options = {}) {
  const results = await lookupPullRequestsAsync([worktree], options);
  return results.get(worktree.path) ?? { kind: "unavailable", message: "No PR/MR lookup result was returned." };
}

export async function lookupPullRequestsAsync(worktrees, options = {}) {
  const run = options.run ?? runCommandAsync;
  const byRepository = new Map();
  for (const worktree of worktrees) {
    if (!worktree?.branch || worktree.missing) continue;
    const repository = normalizePath(worktree.repository);
    const checkouts = byRepository.get(repository) ?? [];
    checkouts.push(worktree);
    byRepository.set(repository, checkouts);
  }

  const results = new Map();
  await Promise.all([...byRepository.entries()].map(async ([repository, checkouts]) => {
    const wtVersion = await run("wt", ["--version"], { cwd: repository, timeout: 3000, signal: options.signal });
    if (wtVersion.code === 0) {
      const result = await run("wt", ["list", "--format=json", "--full"], {
        cwd: repository,
        timeout: options.timeout ?? 60_000,
        signal: options.signal,
      });
      for (const worktree of checkouts) {
        results.set(worktree.path, result.code === 0
          ? parseWorktrunkList(result.stdout, worktree.path)
          : { kind: "unavailable", message: result.stderr.trim() || "Worktrunk could not fetch forge details." });
      }
      return;
    }

    const ghVersion = await run("gh", ["--version"], { cwd: repository, timeout: 3000, signal: options.signal });
    if (ghVersion.error?.code === "ENOENT") {
      for (const worktree of checkouts) {
        results.set(worktree.path, { kind: "unavailable", message: "Neither Worktrunk (wt) nor GitHub CLI (gh) is installed." });
      }
      return;
    }

    let nextIndex = 0;
    const workers = Array.from({ length: Math.min(4, checkouts.length) }, async () => {
      while (nextIndex < checkouts.length) {
        const worktree = checkouts[nextIndex++];
        const result = await run("gh", ["pr", "view", "--json", "number,title,url,state,reviewDecision"], {
          cwd: worktree.path,
          timeout: options.timeout ?? 30_000,
          signal: options.signal,
        });
        results.set(worktree.path, result.error?.code === "ENOENT"
          ? { kind: "unavailable", message: "Neither Worktrunk (wt) nor GitHub CLI (gh) is installed." }
          : parseGhPullRequest(result));
      }
    });
    await Promise.all(workers);
  }));
  return results;
}

export function readWorktreeHead({ parent, run = runCommand }) {
  const result = run("git", ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], { cwd: parent.path });
  if (result.code === 0 && result.stdout.trim()) return result.stdout.trim();

  const symbolicHead = run("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: parent.path });
  if (symbolicHead.code === 0 && symbolicHead.stdout.trim()) {
    throw new Error("No commits yet; make an initial commit.");
  }
  throw new Error(result.stderr.trim() || "HEAD has no commit; check out a commit.");
}

export function validateChildBranch({ parent, branch, run = runCommand }) {
  const branchName = String(branch ?? "").trim();
  if (!branchName) throw new Error("Enter a branch name.");
  const valid = run("git", ["check-ref-format", "--branch", branchName], { cwd: parent.path });
  if (valid.code !== 0) throw new Error(valid.stderr.trim() || "That is not a valid branch name.");
  const existing = run("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`], { cwd: parent.path });
  if (existing.code === 0) throw new Error(`Branch ${branchName} already exists in ${parent.repository}.`);
  if (existing.code !== 1) throw new Error(existing.stderr.trim() || "Could not check whether the branch already exists.");
  return branchName;
}

export function createChildWorktree({ parent, branch, worktrees, run = runCommand, runHerdr: herdrRunner = runHerdr }) {
  const parentPath = normalizePath(parent?.path);
  const repository = normalizePath(parent?.repository);
  if (!parentPath || !repository || !Array.isArray(worktrees)
    || !worktrees.some((worktree) => normalizePath(worktree.path) === parentPath
      && normalizePath(worktree.repository) === repository)) {
    throw new Error("The selected parent worktree is no longer available; refresh the board and try again.");
  }
  const branchName = validateChildBranch({ parent, branch, run });

  const wtVersion = run("wt", ["--version"], { cwd: parent.path, timeout: 3000 });
  let createdPath;
  let result;
  if (wtVersion.code === 0) {
    result = run("wt", ["switch", "--create", branchName, "--base=@", "--no-cd", "--format=json"], {
      cwd: parent.path,
      timeout: 10 * 60_000,
      interactive: true,
    });
    if (result.code !== 0) throw new Error(result.stderr.trim() || "Worktrunk could not create the child worktree.");
    let value;
    try { value = JSON.parse(result.stdout); }
    catch { throw new Error("Worktrunk created the branch but returned invalid JSON."); }
    createdPath = typeof value.path === "string" && path.isAbsolute(value.path) ? normalizePath(value.path) : null;
    if (!createdPath) {
      const updated = listRepositoryWorktrees(parent.repository, run);
      createdPath = updated.find((worktree) => worktree.branch === branchName)?.path ?? null;
    }
    if (!createdPath) throw new Error("Worktrunk created the branch but did not report its worktree path.");
    const openResult = herdrRunner([
      "worktree", "open", "--cwd", parent.repository,
      "--path", createdPath, "--no-focus",
    ]);
    try { parseHerdrResponse(openResult); }
    catch (error) {
      throw new Error(`Worktree created at ${createdPath}, but Herdr could not open it: ${error.message}`);
    }
  } else {
    const head = readWorktreeHead({ parent, run });
    result = herdrRunner([
      "worktree", "create", "--cwd", parent.repository,
      "--branch", branchName, "--base", head, "--no-focus",
    ]);
    const response = parseHerdrResponse(result);
    createdPath = normalizePath(response.worktree?.path ?? "");
    if (!createdPath) throw new Error("Herdr created the child worktree but returned no path.");
  }

  const refreshed = listRepositoryWorktrees(parent.repository, run);
  return refreshed.find((worktree) => worktree.path === createdPath)
    ?? { path: createdPath, repository: parent.repository, branch: branchName, main: false };
}

export function parseAgentStatusEvent(value) {
  let envelope;
  try { envelope = typeof value === "string" ? JSON.parse(value) : value; }
  catch { return null; }
  const eventName = envelope?.event?.type ?? envelope?.event;
  const data = envelope?.data ?? envelope?.event?.data;
  if (!["pane.agent_status_changed", "pane_agent_status_changed"].includes(eventName) || !data?.pane_id) return null;
  const status = data.agent_status;
  if (typeof status !== "string" || !status.trim()) return null;
  return {
    paneId: String(data.pane_id),
    workspaceId: String(data.workspace_id ?? ""),
    agent: String(data.display_agent ?? data.agent ?? "agent"),
    title: String(data.title ?? "").trim(),
    status,
  };
}

export function sanitizeTerminalText(value) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f\u001b]/g, " ").replace(/\s+/g, " ").trim();
}

export function terminalLink(url, label) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || !parsed.hostname || /[\u0000-\u001f\u007f\u001b]/.test(parsed.href)) return sanitizeTerminalText(label);
    return `\u001b]8;;${parsed.href}\u001b\\${sanitizeTerminalText(label)}\u001b]8;;\u001b\\`;
  } catch {
    return sanitizeTerminalText(label);
  }
}

export function currentWorkspaceDirectory(env = process.env) {
  try {
    const context = JSON.parse(env.HERDR_PLUGIN_CONTEXT_JSON ?? "{}");
    return context.workspace_cwd ?? context.focused_pane_cwd ?? process.cwd();
  } catch {
    return process.cwd();
  }
}
