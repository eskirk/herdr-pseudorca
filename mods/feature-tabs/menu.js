import { div, svg, image } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import {
  checking, closeOverlay, keys, knownAgents, layoutOptions, notify, openOverlay, panes, props, run, setShared, shared,
  spaces, theme, window,
} from "herdr";

const KNOWN = "new-menu.agents";
const NEW_SPACE_AGENT_ARGV = {
  pi: ["pi"],
  claude: ["claude"],
  codex: ["codex"],
};

export function newSpaceAgentArgs() {
  const raw = typeof layoutOptions()?.new_space_agent === "string"
    ? layoutOptions().new_space_agent.trim().toLowerCase()
    : "pi";
  if (raw === "shell" || raw === "none" || raw === "off") return {};
  return { argv: [...(NEW_SPACE_AGENT_ARGV[raw] ?? NEW_SPACE_AGENT_ARGV.pi)] };
}

function formatShortcut(rawKeys, mac) {
  const labels = mac
    ? { control: "⌃", alt: "⌥", shift: "⇧", platform: "⌘", function: "Fn" }
    : { control: "Ctrl", alt: "Alt", shift: "⇧", platform: "Super", function: "Fn" };
  const modifier = new Map([
    ["ctrl", "control"], ["alt", "alt"], ["shift", "shift"], ["fn", "function"],
    ["cmd", "platform"], ["super", "platform"], ["win", "platform"],
    ["secondary", mac ? "platform" : "control"],
  ]);
  const keyLabels = new Map([...Object.entries(labels), ["escape", "Esc"], ["pageup", "Page Up"], ["pagedown", "Page Down"]]);
  const lowerAscii = (text) => text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

  return (rawKeys ?? "").split(/\p{White_Space}+/u).filter(Boolean).map((stroke) => {
    const parts = stroke.split("-");
    const held = new Set();
    let key;
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i];
      const lower = lowerAscii(part);
      const mod = modifier.get(lower);
      if (mod) {
        held.add(mod);
      } else if (i === parts.length - 1) {
        if (/^[A-Z]$/.test(part)) held.add("shift");
        key = lower;
      } else if (parts[i + 1] === "" && stroke.endsWith("-")) {
        key = "-";
        break;
      } else if (parts[i + 1].length > 1 && parts[i + 1].startsWith(">")) {
        key = part;
        i += 1;
      } else {
        return stroke;
      }
    }
    if (key === undefined) {
      key = ["shift", "control", "alt", "platform", "function"].find((mod) => held.has(mod));
      if (key === undefined) return stroke;
      held.delete(key);
    }
    const first = [...key][0] ?? "";
    const label = keyLabels.get(key) ?? first.toUpperCase() + key.slice(first.length);
    return [...Object.keys(labels).filter((mod) => held.has(mod)).map((mod) => labels[mod]), label].join(mac ? "" : " ");
  }).join(", ");
}

export function shortcut(actions) {
  const list = Array.isArray(actions) ? actions : [actions];
  const layoutSection = `layout:${shared("layout") ?? ""}`;
  const all = keys();
  const binding = all.find((b) => b.section === layoutSection && list.includes(b.action))
    ?? all.find((b) => b.section === "global" && list.includes(b.action));
  return formatShortcut(binding?.keys, window()?.platform === "macos");
}

export function openNewMarkdownDialog() {
  const space = spaces().find((item) => item.active);
  if (space?.machine) {
    notify({ title: "Local spaces only", body: "New markdown files can only be created in local spaces.", level: "warning" });
    return;
  }
  const folder = panes().find((item) => item.focused)?.cwd || space?.folder || null;
  openOverlay({
    mod: "markdown-editor",
    kind: "dialog",
    width: 480,
    height: 340,
    props: {
      mode: "create",
      space: space?.id ?? null,
      folder,
    },
  });
}

export function initNewTabMenu(view, cx) {
  const machine = spaces().find((item) => item.active)?.machine;
  const where = machine ?? "";
  view.newMenu = {
    agents: shared(KNOWN)?.[where] ?? [],
    failed: false,
    handle: cx.focus_handle(),
  };
  view.newMenu.handle.focus();
  if (checking()) return;
  cx.spawn(async (cx) => {
    try {
      view.newMenu.agents = await knownAgents({ on: machine });
      setShared(KNOWN, { ...shared(KNOWN), [where]: view.newMenu.agents });
    } catch {
      view.newMenu.failed = true;
    }
    cx.notify();
  });
}

export function renderNewTabMenu(view, t) {
  const space = spaces().find((item) => item.active);
  const canCreateLocalFile = Boolean(space) && !space.machine;
  const startAgent = (agent) => run("tab.new", { space: space?.id, argv: agent.run });
  const installed = view.newMenu.agents.filter((agent) => agent.installed);
  const choices = view.newMenu.failed
    ? installed
    : [...installed, ...view.newMenu.agents.filter((agent) => !agent.installed).slice(0, 2)];

  const row = (id, icon, name, action, hint = "", enabled = true) =>
    h_flex().id(id).h(31).px(9).gap(10).rounded(7).items_center().flex_none()
      .text_color(enabled ? t.foreground : t.dim)
      .when(enabled, (el) => el.cursor_pointer().hover((style) => style.bg(t.selected)))
      .on_click(() => {
        if (!enabled) return;
        closeOverlay(props().overlay);
        action();
      })
      .child(icon)
      .child(div().flex_1().child(name))
      .child(div().text_size(11).text_color(t.dim).child(hint));

  return v_flex().min_h(0).w_full().h(Math.min(522, 198 + Math.max(1, choices.length + (view.newMenu.failed ? 1 : 0)) * 31))
    .bg(t.popover).p(5).text_size(12.8)
    .id("new-menu").track_focus(view.newMenu.handle)
    .on_key_down((event) => {
      if (event.key === "escape") {
        closeOverlay(props().overlay);
        return;
      }
      if (event.modifiers.control || event.modifiers.platform || event.modifiers.alt) return;
      const agent = /^[1-9]$/.test(event.key) ? installed[Number(event.key) - 1] : null;
      if (!agent) return;
      closeOverlay(props().overlay);
      startAgent(agent);
    })
    .child(row("terminal", svg("icons/shell.svg").size(14), "Terminal", () => run("tab.new", { space: space?.id }), shortcut("tab.new")))
    .child(row(
      "new-markdown",
      svg("mods/workspace-chrome/file-text.svg").size(14),
      "New markdown file…",
      () => openNewMarkdownDialog(),
      shortcut("feature-tabs.new-markdown"),
      canCreateLocalFile,
    ))
    .child(div().px(9).pt(8).pb(4).text_size(11).text_color(t.dim).child("Start an agent"))
    .child(v_flex().flex_1().min_h(0).overflow_y_scrollbar()
      .children(choices.map((agent, index) => row(
        agent.key,
        agent.tint ? svg(agent.icon).size(14).text_color(t.foreground) : image(agent.icon).size(14),
        agent.name,
        () => startAgent(agent),
        agent.installed ? (index < 9 ? String(index + 1) : "") : "not installed",
        agent.installed,
      )))
      .when(view.newMenu.failed || view.newMenu.agents.length === 0, (el) => el.child(
        div().px(9).py(6).text_color(t.dim).child(view.newMenu.failed ? "Could not check installed agents" : "Checking installed agents…"),
      )))
    .child(div().h(1).mx(4).my(5).bg(t.border))
    .child(row(
      "space",
      div().w(14).child("+"),
      "New space",
      () => run("space.new", {
        ...(space?.machine ? { machine: space.machine } : {}),
        ...newSpaceAgentArgs(),
      }),
      shortcut(["feature-spaces.quick-space", "space.new"]),
    ))
    .child(row(
      "worktree",
      svg("mods/workspace-chrome/branch.svg").size(14),
      "New worktree…",
      () => openOverlay({
        mod: "worktree",
        kind: "dialog",
        width: 460,
        height: 280,
        props: { space: space?.id, folder: panes().find((item) => item.focused)?.cwd, action: "new" },
      }),
      "",
      Boolean(space),
    ))
    .child(row(
      "worktree-open",
      svg("mods/workspace-chrome/branch.svg").size(14),
      "Open worktree…",
      () => openOverlay({
        mod: "worktree",
        kind: "dialog",
        width: 560,
        height: 480,
        props: { space: space?.id, folder: panes().find((item) => item.focused)?.cwd, action: "open" },
      }),
      "",
      Boolean(space),
    ));
}
