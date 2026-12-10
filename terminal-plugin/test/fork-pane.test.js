import test from "node:test";
import assert from "node:assert/strict";
import registerForkPaneCommand, {
  forkPiSessionIntoPane, publishPiSessionLabels, shellQuote,
} from "../src/fork-pane.js";

const env = { HERDR_ENV: "1", HERDR_PANE_ID: "w1:p2" };
const sessionFile = "/tmp/pi sessions/parent.jsonl";
const sessionDir = "/tmp/pi sessions";
const cwd = "/work/project";

function success(stdout = "") { return { code: 0, stdout, stderr: "" }; }
function failure(stderr) { return { code: 1, stdout: "", stderr }; }

test("quotes session paths for the new pane's shell", () => {
  assert.equal(shellQuote("/tmp/pi's session.jsonl"), "'/tmp/pi'\\''s session.jsonl'");
});

test("splits the current pane and forks the Pi session into the sibling", async () => {
  const calls = [];
  const herdr = async (args, options) => {
    calls.push({ args, options });
    if (args[1] === "split") return success(JSON.stringify({ result: { pane: { pane_id: "w1:p3" } } }));
    if (args[1] === "run") return success(JSON.stringify({ result: {} }));
    return failure("unexpected command");
  };

  const paneId = await forkPiSessionIntoPane({
    sessionFile,
    sessionDir,
    cwd,
    env,
    herdr,
    fileExists: () => true,
  });

  assert.equal(paneId, "w1:p3");
  assert.deepEqual(calls[0].args, [
    "pane", "split", "--current", "--direction", "right",
    "--cwd", cwd, "--no-focus", "--env", `PI_CODING_AGENT_SESSION_DIR=${sessionDir}`,
  ]);
  assert.deepEqual(calls[1].args, ["pane", "run", "w1:p3", `pi --fork '${sessionFile}'`]);
  assert.deepEqual(calls.map((call) => call.options.env), [env, env]);
});

test("accepts a downward split and shell-quotes session paths with apostrophes", async () => {
  const calls = [];
  const herdr = async (args) => {
    calls.push(args);
    return args[1] === "split"
      ? success(JSON.stringify({ result: { pane: { pane_id: "w1:p4" } } }))
      : success(JSON.stringify({ result: {} }));
  };

  await forkPiSessionIntoPane({
    sessionFile: "/tmp/pi's session.jsonl",
    cwd,
    direction: "down",
    env,
    herdr,
    fileExists: () => true,
  });

  assert.equal(calls[0][4], "down");
  assert.equal(calls[1][3], "pi --fork '/tmp/pi'\\''s session.jsonl'");
});

test("does not split for ephemeral sessions or outside Herdr", async () => {
  let calls = 0;
  const options = { cwd, env, herdr: async () => { calls++; return success(); } };
  await assert.rejects(forkPiSessionIntoPane(options), /ephemeral/);
  await assert.rejects(forkPiSessionIntoPane({
    ...options,
    sessionFile,
    env: {},
    fileExists: () => true,
  }), /inside Herdr/);
  assert.equal(calls, 0);
});

test("validates the source session file, working directory, and direction before splitting", async () => {
  let calls = 0;
  const options = {
    sessionFile,
    cwd,
    env,
    herdr: async () => { calls++; return success(); },
    fileExists: () => false,
  };
  await assert.rejects(forkPiSessionIntoPane(options), /session file is unavailable/);
  await assert.rejects(forkPiSessionIntoPane({ ...options, fileExists: () => true, cwd: "relative" }), /absolute working directory/);
  await assert.rejects(forkPiSessionIntoPane({ ...options, fileExists: () => true, direction: "left" }), {
    message: "Usage: /fork-pane [right|down]",
  });
  assert.equal(calls, 0);
});

test("reports when Herdr cannot start Pi after creating the sibling pane", async () => {
  const herdr = async (args) => args[1] === "split"
    ? success(JSON.stringify({ result: { pane: { pane_id: "w1:p3" } } }))
    : failure("pane unavailable");

  await assert.rejects(forkPiSessionIntoPane({
    sessionFile,
    cwd,
    env,
    herdr,
    fileExists: () => true,
  }), /Created pane w1:p3, but could not start the Pi fork: pane unavailable/);
});

test("registers a Pi command and validates its direction before waiting", async () => {
  let commandName;
  let commandOptions;
  let shortcut;
  registerForkPaneCommand({
    registerCommand(name, options) {
      commandName = name;
      commandOptions = options;
    },
    registerShortcut(key, options) {
      shortcut = { key, ...options };
    },
  });

  let waitCalls = 0;
  const notifications = [];
  await commandOptions.handler("left", {
    waitForIdle: async () => { waitCalls++; },
    ui: { notify: (...args) => notifications.push(args) },
  });

  assert.equal(commandName, "fork-pane");
  assert.equal(shortcut.key, "ctrl+alt+f");
  assert.equal(typeof shortcut.handler, "function");
  assert.equal(waitCalls, 0);
  assert.deepEqual(notifications, [["Usage: /fork-pane [right|down]", "error"]]);
});

test("supports command contexts without waitForIdle", async () => {
  let commandOptions;
  registerForkPaneCommand({
    registerCommand(_name, options) { commandOptions = options; },
    registerShortcut() {},
  });

  const notifications = [];
  await commandOptions.handler("", {
    isIdle: () => true,
    sessionManager: {
      getSessionFile: () => undefined,
      getSessionDir: () => undefined,
      getCwd: () => cwd,
    },
    cwd,
    ui: { notify: (...args) => notifications.push(args) },
  });

  assert.equal(notifications.length, 1);
  assert.doesNotMatch(notifications[0][0], /waitForIdle/);
});

test("dispatches the shortcut through the command context, not shortcut context", async () => {
  let shortcut;
  const sent = [];
  registerForkPaneCommand({
    registerCommand() {},
    registerShortcut(_key, options) { shortcut = options; },
    sendUserMessage(...args) { sent.push(args); },
  });

  await shortcut.handler({
    waitForIdle() { throw new Error("shortcut context must not call waitForIdle"); },
    isIdle: () => true,
    ui: { notify() {} },
  });

  assert.deepEqual(sent, [["/fork-pane", { expandPromptTemplates: true }]]);
});

test("does not start a shortcut while Pi is working", async () => {
  let shortcut;
  const sent = [];
  registerForkPaneCommand({
    registerCommand() {},
    registerShortcut(_key, options) { shortcut = options; },
    sendUserMessage(...args) { sent.push(args); },
  });

  const notifications = [];
  await shortcut.handler({
    isIdle: () => false,
    ui: { notify: (...args) => notifications.push(args) },
  });

  assert.deepEqual(sent, []);
  assert.deepEqual(notifications, [[
    "Pi is still working; retry /fork-pane once the current turn is idle.", "error",
  ]]);
});

test("rejects a split response without a new pane id", async () => {
  let calls = 0;
  await assert.rejects(forkPiSessionIntoPane({
    sessionFile,
    cwd,
    env,
    herdr: async () => { calls++; return success(JSON.stringify({ result: {} })); },
    fileExists: () => true,
  }), /returned no pane id/);
  assert.equal(calls, 1);
});

test("splits vertically via herdr-app when running inside herdr-core", async () => {
  const calls = [];
  const paneId = await forkPiSessionIntoPane({
    sessionFile,
    sessionDir,
    cwd,
    env: { HC_TERMINAL_ID: "t1p", SHELL: "/bin/zsh" },
    run: async (command, args) => {
      calls.push({ command, args });
      return success(JSON.stringify({ pane: "p9", terminal: "t20" }));
    },
    fileExists: () => true,
  });

  assert.equal(paneId, "p9");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, "herdr-app");
  assert.equal(calls[0].args[0], "do");
  assert.equal(calls[0].args[1], "pane.split");
  const payload = JSON.parse(calls[0].args[2]);
  assert.equal(payload.direction, "right");
  assert.deepEqual(payload.argv.slice(-5), ["pi", "--fork", sessionFile, "--session-dir", sessionDir]);
});

test("publishes session file labels to hc on session_start inside herdr-core", async () => {
  const calls = [];
  const ok = await publishPiSessionLabels({
    sessionFile,
    sessionDir,
    env: { HC_TERMINAL_ID: "t1p" },
    run: async (command, args) => {
      calls.push({ command, args });
      return success();
    },
  });
  assert.equal(ok, true);
  assert.deepEqual(calls, [{
    command: "hc",
    args: ["label", "t1p", `pi.session_file=${sessionFile}`, `pi.session_dir=${sessionDir}`],
  }]);
});
