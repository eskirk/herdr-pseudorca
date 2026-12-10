import { existsSync } from "node:fs";
import path from "node:path";
import { parseHerdrResponse, runCommandAsync, runHerdrAsync } from "./commands.js";

const DIRECTIONS = new Set(["right", "down"]);

export function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function wrapCommandInShell(commandArgs, env = process.env, platform = process.platform) {
  if (platform === "win32") return commandArgs;
  const login = platform === "darwin";
  const shell = String(env.SHELL || (login ? "/bin/zsh" : "/bin/sh")).trim();
  const name = path.basename(shell);
  if (name === "fish") {
    return [shell, login ? "-lic" : "-ic", login ? "command $argv[2..]; exec $argv[1] -li" : "command $argv[2..]; exec $argv[1] -i", shell, ...commandArgs];
  }
  if (["sh", "bash", "zsh", "dash", "ksh"].includes(name)) {
    return [shell, login ? "-lic" : "-ic", login ? '"$@"; exec "$0" -li' : '"$@"; exec "$0" -i', shell, ...commandArgs];
  }
  return ["/bin/sh", login ? "-lc" : "-c", '"$@"; exec "$0" -i', shell || "/bin/sh", ...commandArgs];
}

export async function publishPiSessionLabels({
  sessionFile,
  sessionDir,
  env = process.env,
  run = runCommandAsync,
}) {
  if (!env.HC_TERMINAL_ID) return false;
  const labels = [`pi.session_file=${sessionFile || "ephemeral"}`];
  labels.push(`pi.session_dir=${sessionDir || ""}`);
  const result = await run(env.HC_BIN_PATH || "hc", ["label", env.HC_TERMINAL_ID, ...labels], { env });
  return result.code === 0;
}

export async function forkPiSessionIntoPane({
  sessionFile,
  sessionDir,
  cwd,
  direction = "right",
  env = process.env,
  herdr = runHerdrAsync,
  run = runCommandAsync,
  fileExists = existsSync,
}) {
  const inHerdrTui = env.HERDR_ENV === "1" && Boolean(env.HERDR_PANE_ID);
  const inHerdrApp = !inHerdrTui && Boolean(env.HC_TERMINAL_ID);
  if (!inHerdrTui && !inHerdrApp) {
    throw new Error("/fork-pane only works in a Pi session running inside Herdr.");
  }
  if (!sessionFile) throw new Error("This Pi session is ephemeral and cannot be forked.");
  if (!path.isAbsolute(sessionFile) || !fileExists(sessionFile)) {
    throw new Error("The current Pi session file is unavailable; it cannot be forked.");
  }
  if (!cwd || !path.isAbsolute(cwd)) throw new Error("Pi did not provide an absolute working directory.");
  if (!DIRECTIONS.has(direction)) throw new Error("Usage: /fork-pane [right|down]");

  if (inHerdrApp) {
    if (sessionDir && !path.isAbsolute(sessionDir)) {
      throw new Error("Pi did not provide an absolute session directory.");
    }
    const piArgs = ["pi", "--fork", sessionFile, ...(sessionDir ? ["--session-dir", sessionDir] : [])];
    const argv = wrapCommandInShell(piArgs, env);
    const payload = JSON.stringify({ direction, argv });
    const response = parseHerdrResponse(await run(env.HERDR_APP_BIN_PATH || "herdr-app", ["do", "pane.split", payload], { env }));
    const paneId = response?.pane;
    if (!paneId) throw new Error("Herdr split the pane but returned no pane id.");
    return paneId;
  }

  const splitArgs = [
    "pane", "split", "--current", "--direction", direction,
    "--cwd", cwd, "--no-focus",
  ];
  if (sessionDir) {
    if (!path.isAbsolute(sessionDir)) throw new Error("Pi did not provide an absolute session directory.");
    splitArgs.push("--env", `PI_CODING_AGENT_SESSION_DIR=${sessionDir}`);
  }

  const split = parseHerdrResponse(await herdr(splitArgs, { env }));
  const paneId = split?.pane?.pane_id;
  if (!paneId) throw new Error("Herdr split the pane but returned no pane id.");

  const command = `pi --fork ${shellQuote(sessionFile)}`;
  try {
    parseHerdrResponse(await herdr(["pane", "run", paneId, command], { env }));
  } catch (error) {
    throw new Error(`Created pane ${paneId}, but could not start the Pi fork: ${error.message}`);
  }

  return paneId;
}

function directionFromArgs(args) {
  const direction = String(args ?? "").trim() || "right";
  if (!DIRECTIONS.has(direction)) throw new Error("Usage: /fork-pane [right|down]");
  return direction;
}

async function forkFromContext(ctx, direction) {
  try {
    if (typeof ctx.waitForIdle === "function") {
      await ctx.waitForIdle();
    } else if (typeof ctx.isIdle === "function" && !ctx.isIdle()) {
      throw new Error("Pi is still working; retry /fork-pane once the current turn is idle.");
    }

    const paneId = await forkPiSessionIntoPane({
      sessionFile: ctx.sessionManager.getSessionFile(),
      sessionDir: ctx.sessionManager.getSessionDir(),
      cwd: ctx.sessionManager.getCwd() || ctx.cwd,
      direction,
    });
    ctx.ui.notify(`Forked the Pi session into pane ${paneId}.`, "info");
  } catch (error) {
    ctx.ui.notify(error.message, "error");
  }
}

export default function registerForkPaneCommand(pi) {
  if (typeof pi.on === "function") {
    pi.on("session_start", async (_event, ctx) => {
      try {
        await publishPiSessionLabels({
          sessionFile: ctx.sessionManager?.getSessionFile?.(),
          sessionDir: ctx.sessionManager?.getSessionDir?.(),
        });
      } catch {}
    });
  }
  pi.registerCommand("fork-pane", {
    description: "Split this Herdr pane and fork the current Pi session into it",
    handler: async (args, ctx) => {
      try {
        await forkFromContext(ctx, directionFromArgs(args));
      } catch (error) {
        ctx.ui.notify(error.message, "error");
      }
    },
  });
  pi.registerShortcut("ctrl+alt+f", {
    description: "Split this Herdr pane and fork the current Pi session into it",
    handler: async (ctx) => {
      if (typeof ctx.isIdle === "function" && !ctx.isIdle()) {
        ctx.ui.notify("Pi is still working; retry /fork-pane once the current turn is idle.", "error");
        return;
      }

      // shortcuts receive ExtensionContext, so dispatch the command to get its command context
      pi.sendUserMessage("/fork-pane", { expandPromptTemplates: true });
    },
  });
}
