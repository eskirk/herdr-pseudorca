import { handleAgentStatusEvent } from "./attention.js";

if (import.meta.url === `file://${process.argv[1]}`) {
  handleAgentStatusEvent(process.env.HERDR_PLUGIN_EVENT_JSON ?? "").catch((error) => {
    process.stderr.write(`could not process agent status event: ${error.message}\n`);
    process.exitCode = 1;
  });
}
