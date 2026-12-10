import test from "node:test";
import assert from "node:assert/strict";

import {
  buildHerdrActionCommand,
  buildSystemNotificationCommand,
  normalizeNotification,
} from "../mods/system-toast/model.js";

test("normalizes Herdr notifications including title-only, multiline, and login notices", () => {
  assert.equal(normalizeNotification({}), null);

  assert.deepEqual(normalizeNotification({ title: "Pi finished", body: "HERDR DEV / Pi", level: "info" }), {
    title: "Pi finished",
    subtitle: "",
    message: "HERDR DEV / Pi",
    level: "info",
    action: null,
  });

  assert.deepEqual(normalizeNotification({ title: "Forked Pi session" }), {
    title: "Herdr",
    subtitle: "",
    message: "Forked Pi session",
    level: "info",
    action: null,
  });

  const login = normalizeNotification({
    title: "Machine offline",
    body: "devbox needs login; run hc machine login devbox",
    level: "error",
  });
  assert.equal(login.title, "devbox needs login");
  assert.equal(login.message, "run hc machine login devbox");

  const multiline = normalizeNotification({
    title: "Build failed",
    body: "line 1\n\n  line 2  ",
    level: "error",
  });
  assert.equal(multiline.message, "line 1 — line 2");
});

test("builds safe macOS and Linux notification commands without interpolating untrusted text", () => {
  const unsafe = {
    title: 'Pi "quoted" $(rm -rf /)',
    body: "Space's `pane` \\ finished",
    level: "error",
    action: { name: "agent.focus", args: { terminal: "t1c" } },
  };

  const mac = buildSystemNotificationCommand(unsafe, {
    platform: "macos",
    appHomeDir: "/tmp/herdr-app-test/home",
    homeDir: "/Users/test",
  });
  assert.equal(mac.command, "/bin/sh");
  assert.equal(mac.args[0], "-c");
  assert.equal(mac.args[2], "sh");
  assert.equal(mac.args[3], "Space's `pane` \\ finished");
  assert.equal(mac.args[4], 'Pi "quoted" $(rm -rf /)');
  assert.match(mac.args[6], /HERDR_APP_HOME='\/tmp\/herdr-app-test\/home'/);
  assert.match(mac.args[6], /do 'agent\.focus' '\{"terminal":"t1c"\}'/);
  assert.doesNotMatch(mac.args[1], /rm -rf/);

  const linux = buildSystemNotificationCommand(unsafe, { platform: "linux" });
  assert.equal(linux.command, "notify-send");
  assert.deepEqual(linux.args, [
    "-a", "Herdr",
    "-u", "critical",
    "--",
    'Pi "quoted" $(rm -rf /)',
    "Space's `pane` \\ finished",
  ]);

  assert.equal(buildHerdrActionCommand({ name: "bad; command" }), "");
  assert.equal(buildSystemNotificationCommand(unsafe, { platform: "windows" }), null);
});
