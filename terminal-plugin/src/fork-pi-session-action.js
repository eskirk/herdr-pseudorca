import { parseHerdrResponse, runHerdr } from "./commands.js";

function isPiAgent(agent) {
  return [agent?.kind, agent?.agent_kind, agent?.agent, agent?.display_agent]
    .some((value) => ["pi", "pi coding agent"].includes(String(value ?? "").trim().toLowerCase()));
}

export function sendForkCommandToFocusedPiPane(herdr = runHerdr) {
  const current = parseHerdrResponse(herdr(["pane", "current"]));
  const paneId = current?.pane?.pane_id ?? current?.pane_id;
  if (!paneId) throw new Error("Herdr did not return the focused pane id.");

  const agents = parseHerdrResponse(herdr(["agent", "list"])).agents ?? [];
  const piAgent = agents.find((agent) => agent.pane_id === paneId && isPiAgent(agent));
  if (!piAgent) throw new Error("Focus a pane running a Herdr-detected Pi session first.");

  parseHerdrResponse(herdr(["pane", "send-keys", paneId, "ctrl+alt+f"]));
  return paneId;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    sendForkCommandToFocusedPiPane();
  } catch (error) {
    process.stderr.write(`could not fork the focused Pi session: ${error.message}\n`);
    process.exitCode = 1;
  }
}
