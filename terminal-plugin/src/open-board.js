import { parseHerdrResponse, runHerdr } from "./commands.js";

export function openBoard(env = process.env, herdr = runHerdr) {
  const args = [
    "plugin", "pane", "open",
    "--plugin", env.HERDR_PLUGIN_ID || "herdr.feature-workspaces",
    "--entrypoint", "board",
    "--placement", "overlay",
    "--focus",
  ];
  return parseHerdrResponse(herdr(args));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    openBoard();
  } catch (error) {
    process.stderr.write(`could not open feature workspaces: ${error.message}\n`);
    process.exitCode = 1;
  }
}
