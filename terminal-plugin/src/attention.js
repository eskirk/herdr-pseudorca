import { createHash } from "node:crypto";
import { parseAgentStatusEvent, parseHerdrResponse, runHerdr, sanitizeTerminalText } from "./commands.js";
import { recordAgentStatus } from "./model.js";
import { pluginStateDirectory, updateState } from "./store.js";

export async function handleAgentStatusEvent(value, options = {}) {
  const event = parseAgentStatusEvent(value);
  if (!event) return { notified: false, reason: "unrelated event" };

  let changed = false;
  const env = options.env ?? process.env;
  const stateDirectory = options.stateDirectory ?? pluginStateDirectory(env);
  const sessionScope = env.HERDR_SOCKET_PATH ?? env.HERDR_SESSION_NAME ?? "default";
  const paneKey = `${createHash("sha256").update(sessionScope).digest("hex").slice(0, 16)}:${event.paneId}`;
  await updateState((state) => {
    const result = recordAgentStatus(state, paneKey, event.status);
    changed = result.changed;
    return result.state;
  }, stateDirectory);

  if (!changed || !["blocked", "done"].includes(event.status)) {
    return { notified: false, reason: changed ? "status does not need attention" : "duplicate status" };
  }

  const statusText = event.status === "blocked" ? "needs your input" : "finished";
  const title = event.status === "blocked" ? "Agent needs you" : "Agent finished";
  const detail = [event.agent, event.title, statusText, event.workspaceId]
    .map(sanitizeTerminalText).filter(Boolean).join(" · ");
  const run = options.runHerdr ?? runHerdr;
  try {
    parseHerdrResponse(run([
      "notification", "show", title,
      "--body", detail,
      "--sound", event.status === "blocked" ? "request" : "done",
    ]));
  } catch (error) {
    return { notified: false, reason: error.message || "Herdr could not show the agent notification." };
  }
  return { notified: true, status: event.status };
}
