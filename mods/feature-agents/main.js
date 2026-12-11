import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { agents, checking, layout, nextCommand, openOverlay, run, shared, theme } from "herdr";
import { AgentList, groupedBySpace } from "./agents.js";
import { SIDEBAR, DEFAULT_SIDEBAR_WIDTH, expanded, findNode, toggleSidebar } from "./sidebar.js";

const AGENTS_NODE_ID = "agents";
const SPACES_NODE_ID = "spaces";
const COLLAPSED_AGENTS_PX = 38;
const COLLAPSED_KEY = "agents.section-collapsed";
const EXPANDED_SIZE_KEY = "agents.expanded-size";

function readSavedSize(key) {
  try {
    const parsed = JSON.parse(localStorage.getItem(key) ?? "null");
    if (!parsed || typeof parsed !== "object") return null;
    if (typeof parsed.weight === "number" && parsed.weight > 0) return { weight: parsed.weight };
    if (typeof parsed.px === "number" && parsed.px >= 90) return { px: parsed.px };
  } catch {}
  return null;
}

export default class FeatureAgents extends View {
  init(_props, cx) {
    this.agents = new AgentList(cx, !checking());
    this.collapsed = !checking() && localStorage.getItem(COLLAPSED_KEY) === "true";
    this.ignoreAutoExpandUntil = 0;
    if (checking()) return;

    // keep the layout height aligned if the user previously left Agents collapsed
    if (this.collapsed) {
      const node = findNode(layout(), AGENTS_NODE_ID);
      if (node && (node.size?.weight !== undefined || (node.size?.px ?? 0) > COLLAPSED_AGENTS_PX + 12)) {
        this.ignoreAutoExpandUntil = Date.now() + 500;
        run("layout.resize", { id: AGENTS_NODE_ID, px: COLLAPSED_AGENTS_PX });
      }
    }

    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (command === "toggle-section") this.toggleCollapsed(cx);
      }
    });
  }

  close() {
    this.agents?.close();
  }

  toggleCollapsed(cx) {
    const root = layout();
    const agentsNode = findNode(root, AGENTS_NODE_ID);
    const spacesNode = findNode(root, SPACES_NODE_ID);
    if (this.collapsed) {
      this.collapsed = false;
      try { localStorage.setItem(COLLAPSED_KEY, "false"); } catch {}
      const restored = readSavedSize(EXPANDED_SIZE_KEY) ?? { weight: 1 };
      this.ignoreAutoExpandUntil = Date.now() + 500;
      run("layout.resize", { id: AGENTS_NODE_ID, ...restored });
      cx.notify();
      return;
    }

    const currentSize = agentsNode?.size;
    if (currentSize && ((typeof currentSize.weight === "number" && currentSize.weight > 0) || (typeof currentSize.px === "number" && currentSize.px >= 70))) {
      try { localStorage.setItem(EXPANDED_SIZE_KEY, JSON.stringify(currentSize)); } catch {}
    }
    // ensure Spaces can expand into the reclaimed vertical room if it was previously fixed-height
    if (spacesNode?.size?.px !== undefined && spacesNode?.size?.weight === undefined) {
      const fallbackWeight = Number(shared("feature-spaces.expandedWeight"));
      run("layout.resize", { id: SPACES_NODE_ID, weight: Number.isFinite(fallbackWeight) && fallbackWeight > 0 ? fallbackWeight : 1 });
    }
    this.collapsed = true;
    try { localStorage.setItem(COLLAPSED_KEY, "true"); } catch {}
    this.ignoreAutoExpandUntil = Date.now() + 500;
    run("layout.resize", { id: AGENTS_NODE_ID, px: COLLAPSED_AGENTS_PX });
    cx.notify();
  }

  button(t, id, glyph, label, action) {
    return h_flex().id(id).size(26).flex_none().items_center().justify_center().rounded(7)
      .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)).cursor_pointer().tooltip(label)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((event, cx) => {
        cx.stop_propagation();
        action(event, cx);
      })
      .child(svg(`mods/workspace-chrome/${glyph}.svg`).size(15));
  }

  agentsTitle(t, list) {
    const blocked = (groupedBySpace() || this.collapsed) ? list.filter((a) => a.status === "blocked").length : 0;
    const working = this.collapsed ? list.filter((a) => a.status === "working").length : 0;
    return h_flex().gap(6).items_center().min_w(0)
      .child(svg(`mods/workspace-chrome/chevron-${this.collapsed ? "right" : "down"}.svg`).size(12).flex_none().text_color(t.dim))
      .child("Agents")
      .when(list.length > 0, (el) => el.child(div().text_color(t.dim).opacity(0.8).child(String(list.length))))
      .when(blocked > 0, (el) => el.child(div().text_color(t.blocked).child(`${blocked} ${blocked === 1 ? "needs" : "need"} you`)))
      .when(working > 0, (el) => el.child(
        h_flex().gap(3).flex_none().items_center().text_color(t.working)
          .child(svg("mods/workspace-chrome/spinner.svg").size(11).text_color(t.working).spin(900))
          .child(String(working)),
      ));
  }

  render() {
    const t = theme();
    const root = layout();
    const sidebarNode = findNode(root, SIDEBAR.id);
    const width = sidebarNode?.size?.px ?? DEFAULT_SIDEBAR_WIDTH;
    const narrow = !expanded(width);

    // if the user drags the divider upward while Agents is collapsed, expand automatically
    if (!narrow && this.collapsed && !checking() && Date.now() > this.ignoreAutoExpandUntil) {
      const agentsNode = findNode(root, AGENTS_NODE_ID);
      if (agentsNode?.size && (agentsNode.size.weight !== undefined || (typeof agentsNode.size.px === "number" && agentsNode.size.px > COLLAPSED_AGENTS_PX + 18))) {
        this.collapsed = false;
        try { localStorage.setItem(COLLAPSED_KEY, "false"); } catch {}
      }
    }

    const list = agents();
    const grouped = groupedBySpace();
    const sort = this.button(t, "feature-agent-sort", grouped ? "layers" : "clock",
      `Sort agents: ${grouped ? "Grouped by space" : "Priority"}`,
      () => openOverlay({ mod: "agents", kind: "popup", width: 200, height: 140, props: { sortMenu: true } }));

    return v_flex().size_full().min_h(0).text_size(13)
      .when(!narrow, (el) => el.child(
        h_flex().h(30).flex_none().mx(8).mt(4).mb(this.collapsed ? 4 : 0).px(4).gap(4).items_center().justify_between()
          .text_size(11.5).font_medium().text_color(t.dim)
          .child(
            h_flex().id("feature-agents-toggle").flex_1().min_w(0).h(26).px(4).items_center()
              .rounded(6).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
              .tooltip(this.collapsed ? "Expand Agents section" : "Collapse Agents section")
              .on_click((_event, cx) => this.toggleCollapsed(cx))
              .child(this.agentsTitle(t, list)),
          )
          .when(!this.collapsed, (header) => header.child(sort)),
      ))
      .when(!narrow && !this.collapsed && list.length === 0, (el) => el.child(div().px(16).text_size(12).line_height("18px").text_color(t.dim)
        .tooltip("Older versions and agents inside tmux may not report it.")
        .child("Agents show up here once they report their status.")))
      .when(narrow || !this.collapsed, (el) => el.child(
        v_flex().id("feature-agents").flex_1().min_h(0).px(narrow ? 0 : 8)
          .overflow_y_scrollbar().mode("hover").children(this.agents.rows(t, narrow)),
      ))
      .when(narrow, (el) => el.child(h_flex().h(28).flex_none().items_center().justify_center()
        .child(div().id("feature-agents-expand").text_color(t.dim).hover((s) => s.text_color(t.foreground)).tooltip("Expand sidebar")
          .on_click(toggleSidebar).child("»"))));
  }
}
