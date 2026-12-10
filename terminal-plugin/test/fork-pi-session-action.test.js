import test from "node:test";
import assert from "node:assert/strict";
import { sendForkCommandToFocusedPiPane } from "../src/fork-pi-session-action.js";

function success(result) {
  return { code: 0, stdout: JSON.stringify({ result }), stderr: "" };
}

function focusedPane(paneId = "w1:p2") {
  return success({ pane: { pane_id: paneId } });
}

test("sends the Pi fork shortcut to the focused Pi pane", () => {
  const calls = [];
  const herdr = (args) => {
    calls.push(args);
    if (args[0] === "pane") return focusedPane();
    if (args[0] === "agent") return success({ agents: [{ pane_id: "w1:p2", agent: "pi" }] });
    return success({});
  };

  assert.equal(sendForkCommandToFocusedPiPane(herdr), "w1:p2");
  assert.deepEqual(calls, [
    ["pane", "current"],
    ["agent", "list"],
    ["pane", "send-keys", "w1:p2", "ctrl+alt+f"],
  ]);
});

test("does not send input to a pane that is not running a detected Pi agent", () => {
  const calls = [];
  const herdr = (args) => {
    calls.push(args);
    if (args[0] === "pane") return focusedPane();
    return success({ agents: [{ pane_id: "w1:p2", agent: "claude" }] });
  };

  assert.throws(() => sendForkCommandToFocusedPiPane(herdr), /Focus a pane running a Herdr-detected Pi session/);
  assert.deepEqual(calls, [["pane", "current"], ["agent", "list"]]);
});

test("does not send input when Herdr cannot identify the focused pane", () => {
  let calls = 0;
  assert.throws(() => sendForkCommandToFocusedPiPane(() => {
    calls++;
    return success({});
  }), /focused pane id/);
  assert.equal(calls, 1);
});
