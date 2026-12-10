import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { handleAgentStatusEvent } from "../src/attention.js";
import { parseAgentStatusEvent } from "../src/commands.js";
import { loadState } from "../src/store.js";

function event(agent_status, title = "") {
  return {
    event: "pane_agent_status_changed",
    data: { pane_id: "w1:p2", workspace_id: "w1", agent_status, display_agent: "codex", title },
  };
}

async function withTempDirectory(run) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "herdr-agent-status-"));
  try { await run(directory); }
  finally { await rm(directory, { recursive: true, force: true }); }
}

test("parses all agent status transitions so notification dedupe can observe recovery", () => {
  assert.equal(parseAgentStatusEvent(event("working")).status, "working");
  assert.equal(parseAgentStatusEvent(event("blocked")).status, "blocked");
  assert.equal(parseAgentStatusEvent(event("done")).status, "done");
  assert.equal(parseAgentStatusEvent({ event: "pane_created", data: {} }), null);
  assert.equal(parseAgentStatusEvent("not json"), null);
});

test("keeps pane dedupe independent across Herdr sessions", async () => {
  await withTempDirectory(async (stateDirectory) => {
    const calls = [];
    for (const socketPath of ["/tmp/herdr-one.sock", "/tmp/herdr-two.sock"]) {
      const result = await handleAgentStatusEvent(event("blocked"), {
        stateDirectory,
        env: { HERDR_SOCKET_PATH: socketPath },
        runHerdr: () => { calls.push(socketPath); return { code: 0, stdout: JSON.stringify({ result: {} }), stderr: "" }; },
      });
      assert.equal(result.notified, true);
    }
    assert.equal(calls.length, 2);
    assert.equal(Object.keys((await loadState(stateDirectory)).agentStatuses).length, 2);
  });
});

test("notifies once per actionable status transition and deduplicates repeated events", async () => {
  await withTempDirectory(async (stateDirectory) => {
    const calls = [];
    const options = {
      stateDirectory,
      runHerdr(args) {
        calls.push(args);
        return { code: 0, stdout: JSON.stringify({ result: {} }), stderr: "" };
      },
    };

    assert.deepEqual(await handleAgentStatusEvent(event("blocked", "Review\u001b[31m"), options), { notified: true, status: "blocked" });
    assert.deepEqual(await handleAgentStatusEvent(event("blocked"), options), { notified: false, reason: "duplicate status" });
    assert.deepEqual(await handleAgentStatusEvent(event("working"), options), { notified: false, reason: "status does not need attention" });
    assert.deepEqual(await handleAgentStatusEvent(event("blocked"), options), { notified: true, status: "blocked" });
    assert.deepEqual(await handleAgentStatusEvent(event("done"), options), { notified: true, status: "done" });
    assert.deepEqual(await handleAgentStatusEvent(event("done"), options), { notified: false, reason: "duplicate status" });

    assert.equal(calls.length, 3);
    assert.deepEqual(calls[0].slice(0, 3), ["notification", "show", "Agent needs you"]);
    assert.equal(calls[0][4].includes("\u001b"), false);
    assert.deepEqual(calls[2].slice(-2), ["--sound", "done"]);
  });
});
