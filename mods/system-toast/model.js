// pure helpers for routing Herdr toast notifications to native OS notifications

const LOGIN_PATTERN = /^([a-z0-9][a-z0-9_.-]{0,31}) needs login; run hc machine login \1$/;
const VALID_COMMAND_PATTERN = /^[a-z0-9_.-]+(?::[a-z0-9_.-]+)?$/i;

const MACOS_NOTIFY_SCRIPT = [
  'msg="$1"',
  'title="$2"',
  'subtitle="$3"',
  'exec_cmd="$4"',
  'notifier=""',
  'if command -v terminal-notifier >/dev/null 2>&1; then',
  '  notifier="$(command -v terminal-notifier)"',
  'elif [ -x /opt/homebrew/bin/terminal-notifier ]; then',
  '  notifier="/opt/homebrew/bin/terminal-notifier"',
  'elif [ -x /usr/local/bin/terminal-notifier ]; then',
  '  notifier="/usr/local/bin/terminal-notifier"',
  'fi',
  'if [ -n "$notifier" ]; then',
  '  set -- -title "$title" -message "$msg" -activate dev.herdr.app',
  '  if [ -n "$subtitle" ]; then set -- "$@" -subtitle "$subtitle"; fi',
  '  if [ -n "$exec_cmd" ]; then set -- "$@" -execute "$exec_cmd"; fi',
  '  if "$notifier" "$@" >/dev/null 2>&1; then exit 0; fi',
  'fi',
  'if [ -n "$subtitle" ]; then',
  '  exec /usr/bin/osascript -e "on run argv" -e "display notification (item 1 of argv) with title (item 2 of argv) subtitle (item 3 of argv)" -e "end run" -- "$msg" "$title" "$subtitle"',
  'else',
  '  exec /usr/bin/osascript -e "on run argv" -e "display notification (item 1 of argv) with title (item 2 of argv)" -e "end run" -- "$msg" "$title"',
  'fi',
].join("\n");

export function shellQuote(value) {
  return `'${String(value ?? "").replace(/'/g, `'\\''`)}'`;
}

function cleanText(value, maxLength = 240) {
  const text = String(value ?? "").replace(/\r\n?/g, "\n").trim();
  if (!text) return "";
  const compact = text.split("\n").map((line) => line.trim()).filter(Boolean).join(" — ");
  if (compact.length <= maxLength) return compact;
  return `${compact.slice(0, maxLength - 1).trimEnd()}…`;
}

export function normalizeNotification(raw) {
  const input = raw && typeof raw === "object" ? raw : {};
  const rawTitle = cleanText(input.title, 120);
  const rawBody = cleanText(input.body, 240);
  const login = LOGIN_PATTERN.exec(String(input.body ?? "").trim());
  const level = typeof input.level === "string" ? input.level : "info";
  const action = input.action && typeof input.action === "object" && typeof input.action.name === "string"
    ? { name: input.action.name.trim(), args: input.action.args && typeof input.action.args === "object" ? input.action.args : null }
    : null;

  if (login) {
    return {
      title: `${login[1]} needs login`,
      subtitle: "",
      message: `run hc machine login ${login[1]}`,
      level,
      action,
    };
  }

  if (!rawTitle && !rawBody) return null;
  if (!rawBody) {
    return {
      title: "Herdr",
      subtitle: "",
      message: rawTitle,
      level,
      action,
    };
  }
  return {
    title: rawTitle || "Herdr",
    subtitle: "",
    message: rawBody,
    level,
    action,
  };
}

export function buildHerdrActionCommand(action, { appHomeDir = "", homeDir = "" } = {}) {
  if (!action || typeof action.name !== "string" || !VALID_COMMAND_PATTERN.test(action.name)) return "";
  const envPrefix = appHomeDir ? `HERDR_APP_HOME=${shellQuote(appHomeDir)} ` : "";
  const fallbackExpr = homeDir
    ? `printf %s ${shellQuote(`${homeDir.replace(/\/+$/, "")}/.local/bin/herdr-app`)}`
    : 'printf %s "$HOME/.local/bin/herdr-app"';
  const binExpr = `$(command -v herdr-app || ${fallbackExpr})`;
  const hasArgs = action.args && typeof action.args === "object" && Object.keys(action.args).length > 0;
  const argPart = hasArgs ? ` ${shellQuote(JSON.stringify(action.args))}` : "";
  return `${envPrefix}"${binExpr}" do ${shellQuote(action.name)}${argPart}`;
}

export function buildSystemNotificationCommand(raw, { platform = "macos", appHomeDir = "", homeDir = "" } = {}) {
  const notification = normalizeNotification(raw);
  if (!notification) return null;

  if (platform === "macos") {
    const executeCmd = buildHerdrActionCommand(notification.action, { appHomeDir, homeDir });
    return {
      command: "/bin/sh",
      args: [
        "-c",
        MACOS_NOTIFY_SCRIPT,
        "sh",
        notification.message,
        notification.title,
        notification.subtitle,
        executeCmd,
      ],
    };
  }

  if (platform === "linux") {
    const urgency = notification.level === "error" ? "critical" : "normal";
    return {
      command: "notify-send",
      args: ["-a", "Herdr", "-u", urgency, "--", notification.title, notification.message],
    };
  }

  return null;
}
