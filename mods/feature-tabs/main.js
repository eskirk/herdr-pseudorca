import { View, div, svg, image, PathBuilder, Background } from "gpui-kit";
import { Button, h_flex, v_flex, ScrollHandle } from "gpui-base";
import {
  agents, spaces, panes, checking, nextCommand, run, openOverlay, closeOverlay, props, theme, window, shared, setShared,
  layout, settings,
} from "herdr";
import {
  SIDEBAR, DEFAULT_SIDEBAR_WIDTH, expanded, findNode, railWidth, sidebarMode, sidebarWidthKey, resizeSidebar,
  rememberWidth, toggleSidebar, hideSidebar, showSidebar,
} from "./sidebar.js";
import { initNewTabMenu, openNewMarkdownDialog, renderNewTabMenu, shortcut } from "./menu.js";
import {
  FEATURE_META_KEY, NAV_HISTORY_SHARED_KEY, NAV_LOCK_SHARED_KEY, PREFERENCES_KEY,
  buildAttentionItems, createHistoryState, findBackTarget, findForwardTarget, recentHistoryItems, recordVisit,
} from "./model.js";
import { initAttentionPopup, initHistoryPopup, renderAttentionPopup, renderHistoryPopup } from "./popups.js";

const NAV_HISTORY_STORAGE_KEY = "feature-tabs.nav-history";

const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();
const TAB_HEIGHT = 35;

function label(tab, lead) {
  const prog = lead?.program?.name;
  const base = tab.named ? tab.name : (prog ?? (lead?.mod === "markdown-editor" ? "Markdown" : "Terminal"));
  if (!lead?.program?.agent) return base;
  const live = clean(lead.title);
  const path = /^[~/]|^[A-Za-z]:\\/.test((lead.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling = live && live !== lead.terminal && live !== prog && !path && !live.includes("@") && live.toLowerCase() !== lead.program.key;
  return (tab.name === prog || !tab.named) && telling ? live : base;
}

function tabIcon(lead, ink) {
  const program = lead?.program;
  if (program?.icon) {
    return program.tint ? svg(program.icon).size(14).text_color(ink) : image(program.icon).size(14);
  }
  if (lead?.mod === "markdown-editor") {
    return svg("mods/workspace-chrome/file-text.svg").size(14).text_color(ink);
  }
  return null;
}

function inkOn(hex) {
  const lin = (v) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  const [r, g, b] = [1, 3, 5].map((i) => lin(parseInt(hex.slice(i, i + 2), 16)));
  const light = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return (light + 0.05) / 0.05 >= 1.05 / (light + 0.05) ? "#000000" : "#ffffff";
}

function mix(background, foreground, weight) {
  return "#" + [1, 3, 5].map((i) => {
    const base = parseInt(background.slice(i, i + 2), 16);
    const ink = parseInt(foreground.slice(i, i + 2), 16);
    return Math.round(base + (ink - base) * weight).toString(16).padStart(2, "0");
  }).join("");
}

function shownPanel(panel, body) {
  return panel && !panel.hidden ? (body?.active ?? null) : null;
}

function savedPanels() {
  try {
    const panels = JSON.parse(localStorage.getItem("panels") ?? "{}");
    if (panels && typeof panels === "object" && !Array.isArray(panels)) return panels;
  } catch {}
  return {};
}

export default class FeatureTabs extends View {
  init(_props, cx) {
    if (props()?.menu) {
      initNewTabMenu(this, cx);
      return;
    }
    if (props()?.history) {
      initHistoryPopup(this, cx);
      return;
    }
    if (props()?.attention) {
      initAttentionPopup(this, cx);
      return;
    }
    if (props()?.hidden) {
      this.menu = { ids: props().hidden, at: 0, focus: cx.focus_handle(), scroll: ScrollHandle.new() };
      this.menu.focus.focus();
      return;
    }
    this.pressed = null;
    this.scroll = ScrollHandle.new();
    this.swipe = { acc: 0, steps: 0, at: 0, last: 0 };
    this.shown = [];
    this.widths = new Map();
    this.edges = { left: [], right: [] };
    this.navLock = null;
    this.historyDirty = false;
    this.historyPersistTimer = null;
    this.history = this.loadHistory();

    if (checking()) return;
    setShared(NAV_HISTORY_SHARED_KEY, this.history);
    // wake periodically only when scheduled reminders exist so due counts update on time
    cx.timer.every(15_000, (cx) => {
      if (!window()?.visible) return;
      const prefs = shared(PREFERENCES_KEY);
      const hasReminders = [prefs?.featureFollowUps, prefs?.spaceFollowUps].some(
        (map) => map && Object.values(map).some((entry) => Number(entry?.remindAt) > 0),
      );
      if (hasReminders) cx.notify();
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (command === "new-markdown") openNewMarkdownDialog();
        else if (command === "go-back") this.stepHistory(-1, cx);
        else if (command === "go-forward") this.stepHistory(1, cx);
        else if (command === "open-history") this.openHistoryOverlay("dialog");
        else if (command === "open-attention") this.openAttentionOverlay("dialog");
        cx.notify();
      }
    });
  }

  close() {
    this.historyPersistTimer?.cancel();
    this.historyPersistTimer = null;
    if (this.historyDirty && !checking()) {
      this.historyDirty = false;
      try { localStorage.setItem(NAV_HISTORY_STORAGE_KEY, JSON.stringify(this.history)); } catch {}
    }
  }

  loadHistory() {
    const fromShared = shared(NAV_HISTORY_SHARED_KEY);
    if (fromShared && Array.isArray(fromShared.entries) && fromShared.entries.length) {
      return createHistoryState(fromShared);
    }
    try {
      const parsed = JSON.parse(localStorage.getItem(NAV_HISTORY_STORAGE_KEY) ?? "null");
      return createHistoryState(parsed);
    } catch {
      return createHistoryState(null);
    }
  }

  scheduleHistoryPersist(cx) {
    if (checking()) return;
    this.historyDirty = true;
    if (this.historyPersistTimer) return;
    this.historyPersistTimer = cx.timer.after(400, () => {
      this.historyPersistTimer = null;
      if (!this.historyDirty) return;
      this.historyDirty = false;
      try { localStorage.setItem(NAV_HISTORY_STORAGE_KEY, JSON.stringify(this.history)); } catch {}
    });
  }

  // tracks active space/tab changes while ignoring intermediate frames during programmatic jumps
  syncHistory(space, activeTab, allPanes, cx) {
    if (!space) return;
    const sharedLock = shared(NAV_LOCK_SHARED_KEY);
    if (sharedLock && typeof sharedLock === "object") {
      this.navLock = sharedLock;
      const synced = shared(NAV_HISTORY_SHARED_KEY);
      if (synced && Array.isArray(synced.entries)) {
        this.history = createHistoryState(synced);
        this.scheduleHistoryPersist(cx);
      }
      if (!checking()) setShared(NAV_LOCK_SHARED_KEY, null);
    }

    const tabId = activeTab?.id ?? null;
    if (this.navLock) {
      if (Date.now() > Number(this.navLock.until ?? 0)) {
        this.navLock = null;
      } else if (space.id === this.navLock.spaceId) {
        if (!this.navLock.tabId || tabId === this.navLock.tabId) {
          this.navLock = null;
        }
        return;
      } else {
        return;
      }
    }

    const lead = activeTab
      ? (allPanes.find((p) => p.tab === activeTab.id && p.program?.agent) ?? allPanes.find((p) => p.tab === activeTab.id))
      : null;
    const tabName = activeTab ? label(activeTab, lead) : "";
    const recorded = recordVisit(this.history, {
      spaceId: space.id,
      tabId,
      spaceName: space.name,
      tabName,
      at: Date.now(),
    });
    if (recorded.changed) {
      this.history = recorded.state;
      if (!checking()) setShared(NAV_HISTORY_SHARED_KEY, this.history);
      this.scheduleHistoryPersist(cx);
    }
  }

  stepHistory(direction, cx) {
    const allSpaces = spaces();
    const target = direction < 0
      ? findBackTarget(this.history, allSpaces)
      : findForwardTarget(this.history, allSpaces);
    if (!target) return;

    this.history = { entries: this.history.entries, cursor: target.index };
    this.navLock = { spaceId: target.spaceId, tabId: target.tabId, until: Date.now() + 900 };
    if (!checking()) setShared(NAV_HISTORY_SHARED_KEY, this.history);
    this.scheduleHistoryPersist(cx);

    const activeSpace = allSpaces.find((item) => item.active) ?? null;
    const switchingSpace = !activeSpace || activeSpace.id !== target.spaceId;
    const targetActiveTab = target.space?.tabs?.find((item) => item.active) ?? null;
    if (switchingSpace) {
      run("space.select", { id: target.spaceId });
      if (target.tabId && targetActiveTab?.id !== target.tabId) {
        cx.timer.after(30, () => run("tab.select", { id: target.tabId }));
      }
    } else if (target.tabId && targetActiveTab?.id !== target.tabId) {
      run("tab.select", { id: target.tabId });
    }
  }

  openHistoryOverlay(kind = "popup") {
    const recent = recentHistoryItems(this.history, spaces(), { limit: 25 });
    const height = recent.length ? Math.min(370, 48 + recent.length * 44) : 110;
    openOverlay({
      mod: "feature-tabs",
      kind,
      width: 330,
      height,
      props: { history: true },
    });
  }

  openAttentionOverlay(kind = "popup") {
    const prefs = shared(PREFERENCES_KEY) ?? {};
    const features = Array.isArray(shared(FEATURE_META_KEY)) ? shared(FEATURE_META_KEY) : [];
    const inbox = buildAttentionItems({
      spaces: spaces(),
      panes: panes(),
      agents: agents(),
      preferences: prefs,
      features,
      now: Date.now(),
    });
    const footer = inbox.upcoming.count > 0 ? 28 : 0;
    const rowCount = inbox.items.length + inbox.groups.length;
    const height = inbox.items.length
      ? Math.min(430, 52 + inbox.groups.length * 26 + inbox.items.length * 46 + footer)
      : 136 + footer;
    openOverlay({
      mod: "feature-tabs",
      kind,
      width: 380,
      height: Math.max(rowCount ? 140 : 136, height),
      props: { attention: true },
    });
  }

  measure(cx) {
    if (!this.shown.length || this.measuring) return;
    this.measuring = cx.timer.after(30, (cx) => {
      this.measuring = null;
      const next = this.hidden();
      const key = (e) => `${e.left}|${e.right}`;
      if (key(next) !== key(this.edges)) {
        this.edges = next;
        cx.notify();
      }
    });
  }

  hidden() {
    const off = this.scroll.offset().x;
    const view = this.scroll.viewport_size().width;
    const left = [];
    const right = [];
    if (view <= 0) return { left, right };
    let x = 0;
    for (const { id } of this.shown) {
      const w = this.widths.get(id);
      if (w === undefined) return this.edges;
      if (x < off - 1) left.unshift(id);
      else if (x + w > off + view + 1) right.push(id);
      x += w;
    }
    return { left, right };
  }

  savePanel(space, value) {
    const panels = savedPanels();
    if (checking() || panels[space] === value) return;
    localStorage.setItem("panels", JSON.stringify({ ...panels, [space]: value }));
  }

  showPanel(value, cx) {
    const pending = { want: value };
    this.pending = pending;
    cx.timer.after(1000, (cx) => {
      if (this.pending !== pending) return;
      this.pending = null;
      cx.notify();
    });
    if (value) {
      run("layout.select", { stack: "panel-body", child: value });
      run("layout.show", { id: "panel" });
    } else {
      run("layout.hide", { id: "panel" });
    }
  }

  choosePanel(space, value, cx) {
    if (space) this.savePanel(space.id, value);
    this.showPanel(value, cx);
  }

  syncSidebar(sidebar) {
    const previous = this.sidebarMode;
    const mode = this.sidebarMode = sidebarMode();
    if (!sidebar) return;

    const width = sidebar.size?.px ?? DEFAULT_SIDEBAR_WIDTH;
    if (mode === "hide" && !expanded(width) && (previous === "rail" || sidebar.hidden)) {
      if (previous === "rail" && !sidebar.hidden) hideSidebar();
      const remembered = shared(sidebarWidthKey());
      resizeSidebar(expanded(remembered) ? remembered : DEFAULT_SIDEBAR_WIDTH);
    } else if (mode === "rail" && previous === "hide" && sidebar.hidden) {
      if (expanded(width)) setShared(sidebarWidthKey(), width);
      resizeSidebar(railWidth());
      showSidebar();
    }
  }

  wheel(e) {
    if (e.delta_lines) {
      if (e.delta_lines.y) run(e.delta_lines.y > 0 ? "tab.prev" : "tab.next");
      return;
    }
    const s = this.swipe;
    const now = Date.now();
    if (e.touch_phase === "started" || now - s.at > 250 || e.delta.y * s.acc < 0) Object.assign(s, { acc: 0, steps: 0 });
    s.at = now;
    s.acc += e.delta.y;
    const need = s.steps ? 60 : 20;
    if (Math.abs(s.acc) < need || now - s.last < 100) return;
    s.acc -= Math.sign(s.acc) * need;
    s.steps += 1;
    s.last = now;
    run(e.delta.y > 0 ? "tab.prev" : "tab.next");
  }

  syncPanel(space, panel, body, enabled, cx) {
    if (!space || !panel) return;
    const now = shownPanel(panel, body);
    const stored = savedPanels()[space.id];
    if (space.id !== this.space) {
      const switching = this.space !== undefined;
      this.space = space.id;
      this.pending = null;
      const want = enabled.includes(stored) ? stored : null;
      if (switching && want !== now) {
        this.showPanel(want, cx);
        return;
      }
    }
    if (this.pending && this.pending.want !== now) return;
    this.pending = null;
    if (now !== null || typeof stored !== "string" || enabled.includes(stored)) {
      this.savePanel(space.id, now);
    }
  }

  renderMenu(t) {
    const close = () => closeOverlay(props().overlay);
    const allPanes = panes();
    const tabs = (spaces().find((s) => s.active)?.tabs ?? []).filter((tab) => this.menu.ids.includes(tab.id));
    const pick = (tab) => { close(); run("tab.select", { id: tab.id }); };
    return v_flex().id("hidden-tabs").track_focus(this.menu.focus).w_full().min_h(0).p(5).bg(t.popover).text_size(12.8)
      .when(tabs.length > 9, (el) => el.h(300).overflow_y_scrollbar().mode("hover").track_scroll(this.menu.scroll))
      .on_key_down((e, cx) => {
        if (e.key === "escape") close();
        else if ((e.key === "up" || e.key === "down") && tabs.length) {
          this.menu.at = (this.menu.at + (e.key === "down" ? 1 : tabs.length - 1)) % tabs.length;
          if (tabs.length > 9) this.menu.scroll.scroll_to_item(this.menu.at);
        } else if (e.key === "enter") {
          if (tabs[this.menu.at]) pick(tabs[this.menu.at]);
        } else return;
        cx.stop_propagation();
        cx.notify();
      })
      .children(tabs.map((tab, i) => {
        const lead = allPanes.find((p) => p.tab === tab.id && p.program?.agent) ?? allPanes.find((p) => p.tab === tab.id);
        const iconEl = tabIcon(lead, t.muted);
        return h_flex().id(`hidden-tab-${tab.id}`).h(31).px(8).gap(9).rounded(7).items_center().flex_none()
          .text_color(t.foreground).when(i === this.menu.at, (el) => el.bg(t.selected)).hover((s) => s.bg(t.hover)).cursor_pointer()
          .on_click(() => pick(tab))
          .child(div().size(14).flex_none().when(Boolean(iconEl), (el) => el.child(iconEl)))
          .child(div().flex_1().min_w(0).truncate().child(label(tab, lead)))
          .when(tab.status === "working", (el) => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
          .when(tab.status === "blocked" || tab.status === "done", (el) => el.child(div().size(6).rounded(3).flex_none().bg(t[tab.status])));
      }));
  }

  render(cx) {
    const t = theme();
    const allPanes = panes();
    const labelForTab = (tab) => {
      const lead = allPanes.find((p) => p.tab === tab.id && p.program?.agent) ?? allPanes.find((p) => p.tab === tab.id);
      return label(tab, lead);
    };
    if (this.newMenu) return renderNewTabMenu(this, t);
    if (this.historyPopup) return renderHistoryPopup(this, t, labelForTab);
    if (this.attentionPopup) return renderAttentionPopup(this, t);
    if (this.menu) return this.renderMenu(t);
    const allSpaces = spaces();
    const space = allSpaces.find((p) => p.active);
    const shown = space?.tabs ?? [];
    const active = shown.findIndex((tab) => tab.active);
    const activeTab = shown[active] ?? null;
    const selected = activeTab?.id;
    this.syncHistory(space, activeTab, allPanes, cx);

    const backTarget = findBackTarget(this.history, allSpaces, { spaceId: space?.id, tabId: selected });
    const forwardTarget = findForwardTarget(this.history, allSpaces, { spaceId: space?.id, tabId: selected });
    const prefs = shared(PREFERENCES_KEY) ?? {};
    const features = Array.isArray(shared(FEATURE_META_KEY)) ? shared(FEATURE_META_KEY) : [];
    const inbox = buildAttentionItems({
      spaces: allSpaces,
      panes: allPanes,
      agents: agents(),
      preferences: prefs,
      features,
      now: Date.now(),
    });

    const root = layout();
    const sidebar = findNode(root, SIDEBAR.id);
    const w = window();
    rememberWidth(root, sidebar);
    this.syncSidebar(sidebar);
    const leftMargin = findNode(root, "sheet-left-margin");
    if (leftMargin && Boolean(leftMargin.hidden) === Boolean(sidebar?.hidden)) {
      run(sidebar?.hidden ? "layout.show" : "layout.hide", { id: "sheet-left-margin" });
    }
    const lightsPadding = w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen && root?.traffic_lights
      ? Math.max(0, (root.traffic_lights[0] + 64) / settings().zoom - (sidebar?.hidden ? 0 : (sidebar?.size?.px ?? 0)))
      : 0;
    if (selected !== this.selected || active !== this.selectedIndex) {
      this.selected = selected;
      this.selectedIndex = active;
      if (active >= 0) this.scroll.scroll_to_item(active);
    }
    const enabled = shared("workspace.panels") ?? ["files", "changes"];
    const windows = w?.platform === "windows";
    const rowWidth = (this.rowWidth ?? Infinity) / settings().zoom;
    const captions = w?.buttons ? 3 * (windows ? 28 : 22) + 2 * 8 + 16 : 0;
    const restore = sidebar?.hidden ? 28 : 0;
    const compact = rowWidth - Math.max(11, lightsPadding) - 12 - captions - restore - 28 < 90;
    const left = Math.max(compact ? 4 : 11, lightsPadding);
    const right = compact ? 4 : 12;
    const captionWidth = w?.buttons && compact ? 3 * 20 + 2 * 4 : captions;
    const navWidth = compact ? 0 : 80;
    const attentionWidth = inbox.counts.total > 0 ? 50 : 32;
    const tabRoom = rowWidth - left - right - restore - navWidth - attentionWidth - captionWidth - 28;
    const panelWidths = (enabled.includes("files") ? 64 : 0) + (enabled.includes("changes") ? 86 : 0);
    const iconWidths = enabled.filter((panel) => panel === "files" || panel === "changes").length * 32;
    const panelLabels = tabRoom >= 110 + panelWidths;
    const panelIcons = panelLabels || tabRoom >= 110 + iconWidths;
    const tabWidth = tabRoom - (panelLabels ? panelWidths : (panelIcons ? iconWidths : 0));
    const narrowTab = tabWidth < 145;

    const stop = (_e, cx) => cx.stop_propagation();
    const button = (id, icon, labelText, action, round = false, size = round ? 22 : 28) => div().id(id).size(size).flex_none().flex().items_center().justify_center()
      .rounded(round ? size / 2 : 6).when(round, (el) => el.bg(t.raised)).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
      .accessibility_label(labelText).tooltip(labelText).on_mouse_down("left", stop).on_click(action).child(icon);
    const onSheet = allPanes.filter((p) => p.tab === selected);
    const sheetColor = (onSheet.find((p) => p.zoomed) ?? (onSheet.length === 1 ? onSheet[0] : null))?.program_background ?? null;
    const sheetInk = sheetColor && inkOn(sheetColor);
    const closeInk = sheetColor && mix(sheetColor, sheetInk, 0.78);
    const foot = (side) => svg(`mods/feature-tabs/foot-${side}.svg`).size(9).absolute().bottom(0).text_color(sheetColor ?? t.background);
    const item = (c, i) => {
      const lead = allPanes.find((p) => p.tab === c.id && p.program?.agent) ?? allPanes.find((p) => p.tab === c.id);
      const name = label(c, lead);
      const programSheet = c.active && sheetColor;
      const ink = c.active ? (sheetInk ?? t.foreground) : t.muted;
      const squeeze = c.active && narrowTab;
      const iconEl = tabIcon(lead, ink);
      const tab = h_flex().id(`tab-${c.id}`).h(TAB_HEIGHT).px(squeeze ? 4 : 13).gap(squeeze ? 4 : 7).rounded_t(9).items_center().flex_none().text_size(12.5)
        .when(c.active, (el) => el.bg(sheetColor ?? t.background).font_medium()
          .when(Number.isFinite(tabWidth), (tabEl) => tabEl.max_w(Math.max(0, tabWidth - (compact ? 0 : 18))).tooltip(name)))
        .when(!programSheet, (el) => el.hover((s) => s.bg(t.hover)))
        .text_color(ink)
        .on_mouse_down("left", (e, cx) => { cx.stop_propagation(); this.pressed = c.id; if (e.click_count === 2) run("tab.rename", { id: c.id }); })
        .on_mouse_up("left", () => {
          const from = this.pressed;
          this.pressed = null;
          if (from && from !== c.id && shown.some((tabItem) => tabItem.id === from)) run("tab.move", { id: from, index: i + 1 });
          else run("tab.select", { id: c.id });
        })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); openOverlay({ mod: "menu", kind: "popup", width: 200, props: { tab: "tab", target: { id: c.id, space: space.id } } }); })
        .when(Boolean(iconEl), (el) => el.child(div().flex_none().opacity(c.active ? 1 : 0.6).child(iconEl)))
        .child(div().min_w(0).max_w(170).truncate().child(name))
        .when(!squeeze && Boolean(c.zoomed), (el) => el.child(svg("mods/pane/unzoom.svg").size(12).flex_none().text_color(t.accent)))
        .when(!squeeze && c.status === "working", (el) => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
        .when(!squeeze && (c.status === "blocked" || c.status === "done"), (el) => el.child(div().size(6).rounded(3).bg(t[c.status])))
        .when(c.active && !squeeze, (el) => el.child(div().id(`close-${c.id}`).flex_none().text_color(closeInk ?? t.dim).hover((s) => s.text_color(ink))
          .accessibility_label("Close tab").tooltip("Close tab")
          .on_mouse_down("left", stop).on_click((_e, cx) => { cx.stop_propagation(); run("tab.close", { id: c.id }); }).child(svg("mods/pane/close.svg").size(12))));
      return h_flex().id(`tab-slot-${c.id}`).relative().h(TAB_HEIGHT).items_start().flex_none()
        .when(c.active && !compact, (el) => el.px(9))
        .on_size_change((size, cx) => {
          this.widths.set(c.id, size.width / settings().zoom);
          if (i <= active) { this.scroll.scroll_to_item(active); cx.notify(); }
          this.measure(cx);
        })
        .child(tab)
        .when(c.active && !compact, (el) => el.child(foot("left").left(0)))
        .when(c.active && !compact, (el) => el.child(foot("right").right(0)));
    };
    this.shown = shown;
    const ids = new Set(shown.map((tabItem) => tabItem.id));
    for (const id of this.widths.keys()) if (!ids.has(id)) this.widths.delete(id);
    if (!shown.length) {
      this.measuring?.cancel();
      this.measuring = null;
      this.edges = { left: [], right: [] };
    }
    const shape = `${[...ids]}|${selected}|${this.rowWidth}`;
    if (shape !== this.shape) { this.shape = shape; this.measure(cx); }
    const hiddenLeft = this.edges.left.filter((id) => ids.has(id));
    const hiddenRight = this.edges.right.filter((id) => ids.has(id));
    const more = (side, hidden) => div().h(TAB_HEIGHT).self_end().flex_none().flex().items_center().when(side === "left", (el) => el.mr(4)).when(side === "right", (el) => el.ml(4).mr(6))
      .child(h_flex().id(`more-${side}`).h(22).px(7).items_center().rounded(11).text_size(11.5).font_medium()
        .bg(t.raised).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
        .accessibility_label(`${hidden.length} more tabs`).tooltip(`${hidden.length} more`)
        .on_mouse_down("left", stop).on_click(() => openOverlay({
          mod: "feature-tabs",
          kind: "popup",
          width: 220,
          height: Math.min(310, hidden.length * 31 + 10),
          props: { hidden },
        }))
        .child(side === "left" ? `‹ ${hidden.length}` : `${hidden.length} ›`));
    const rect = PathBuilder.fill().move_to("0%", "0%").line_to("100%", "0%").line_to("100%", "100%").line_to("0%", "100%").close().build();
    const fade = (side) => div().absolute().top(0).h_full().w(36).when(side === "left", (el) => el.left(0)).when(side === "right", (el) => el.right(0))
      .child(globalThis.window.paint_path(rect, Background.linear_gradient(side === "left" ? 270 : 90, `${t.chrome}00`, t.chrome)).absolute().top(0).left(0).size_full());
    const panel = findNode(root, "panel");
    const body = findNode(root, "panel-body");
    this.syncPanel(space, panel, body, enabled, cx);
    const panelButton = (id, labelText, icon) => {
      const on = panel && !panel.hidden && body?.active === id;
      return h_flex().id(`panel-${id}`).h(28).px(9).gap(6).flex_none().items_center().rounded(7)
        .accessibility_label(labelText).when(!panelLabels, (el) => el.tooltip(labelText))
        .text_size(12.5).when(on, (el) => el.bg(t.selected)).text_color(on ? t.foreground : t.muted)
        .hover((s) => s.bg(t.hover)).on_mouse_down("left", stop)
        .on_click((_e, cx) => this.choosePanel(space, on ? null : id, cx)).child(svg(icon).size(14)).when(panelLabels, (el) => el.child(labelText));
    };
    const windowIcon = (name) => svg(`mods/tabs/win-${name}.svg`).size(windows && !compact ? 16 : 14);
    const captionSize = compact ? 20 : (windows ? 28 : 22);
    const backShortcut = shortcut("feature-tabs.go-back");
    const forwardShortcut = shortcut("feature-tabs.go-forward");
    const historyShortcut = shortcut("feature-tabs.open-history");
    const attentionShortcut = shortcut("feature-tabs.open-attention");
    const describeTarget = (target) => {
      if (!target) return "";
      const tabTitle = target.tab ? labelForTab(target.tab) : "";
      return tabTitle ? `${target.space.name} · ${tabTitle}` : target.space.name;
    };
    const backTip = backTarget
      ? `Back to ${describeTarget(backTarget)}${backShortcut ? ` (${backShortcut})` : ""}`
      : `No previous location${backShortcut ? ` (${backShortcut})` : ""}`;
    const forwardTip = forwardTarget
      ? `Forward to ${describeTarget(forwardTarget)}${forwardShortcut ? ` (${forwardShortcut})` : ""}`
      : `No forward location${forwardShortcut ? ` (${forwardShortcut})` : ""}`;
    const historyTip = `Recent spaces & tabs${historyShortcut ? ` (${historyShortcut})` : ""}`;
    const navButton = (id, iconPath, enabledState, tip, action) => div().id(id).size(24).flex_none().flex().items_center().justify_center()
      .rounded(6).text_color(enabledState ? t.muted : t.dim)
      .when(!enabledState, (el) => el.opacity(0.38))
      .when(enabledState, (el) => el.cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .accessibility_label(tip).tooltip(tip)
      .on_mouse_down("left", stop)
      .when(enabledState, (el) => el.on_click((_e, cx) => { cx.stop_propagation(); action(cx); }))
      .child(svg(iconPath).size(13));

    const attentionParts = [];
    if (inbox.counts.dueReminders) attentionParts.push(`${inbox.counts.dueReminders} due reminder${inbox.counts.dueReminders === 1 ? "" : "s"}`);
    if (inbox.counts.blockedAgents) attentionParts.push(`${inbox.counts.blockedAgents} waiting agent${inbox.counts.blockedAgents === 1 ? "" : "s"}`);
    if (inbox.counts.needsInput) attentionParts.push(`${inbox.counts.needsInput} marked needs input`);
    if (inbox.counts.doneAgents) attentionParts.push(`${inbox.counts.doneAgents} finished agent${inbox.counts.doneAgents === 1 ? "" : "s"}`);
    const attentionTip = inbox.counts.total > 0
      ? `${inbox.counts.total} need attention · ${attentionParts.join(", ")}${attentionShortcut ? ` (${attentionShortcut})` : ""}`
      : `All caught up · no items need attention${attentionShortcut ? ` (${attentionShortcut})` : ""}`;
    const attentionAccent = inbox.counts.urgent > 0 ? t.blocked : (t.done ?? t.ansi2);
    const attentionButton = h_flex().id("attention-inbox").h(26).flex_none().items_center().justify_center().rounded(7).mr(4)
      .px(inbox.counts.total > 0 ? 7 : 0).gap(5).cursor_pointer()
      .when(inbox.counts.total === 0, (el) => el.w(26))
      .when(inbox.counts.total > 0, (el) => el.bg(`${attentionAccent}22`).text_color(attentionAccent).hover((s) => s.bg(`${attentionAccent}36`)))
      .when(inbox.counts.total === 0, (el) => el.text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .accessibility_label(attentionTip).tooltip(attentionTip)
      .on_mouse_down("left", stop)
      .on_click((_e, cx) => { cx.stop_propagation(); this.openAttentionOverlay("popup"); })
      .child(svg("mods/feature-tabs/bell.svg").size(13).flex_none())
      .when(inbox.counts.total > 0, (el) => el.child(div().text_size(11).font_semibold().child(String(inbox.counts.total))));

    return h_flex().id("sheet-tab-row").relative().size_full().min_w(0).pl(left).pr(right)
      .on_size_change(({ width }, cx) => {
        if (width === this.rowWidth) return;
        this.rowWidth = width;
        cx.notify();
      })
      .on_window_mouse_move((e) => { if (e.pressed_button !== "left") this.pressed = null; })
      .on_mouse_up("left", () => { this.pressed = null; })
      .on_scroll_wheel((e, cx) => { this.wheel(e); this.measure(cx); })
      .when(Boolean(sidebar?.hidden), (el) => el.child(h_flex().h(TAB_HEIGHT).self_end().flex_none().items_center()
        .child(Button.new("restore-sidebar").size(28).flex_none().flex().items_center().justify_center().rounded(6)
          .text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)).focus((s) => s.bg(t.selected))
          .accessibility_label("Show sidebar").tooltip("Show sidebar").on_mouse_down("left", stop)
          .on_click(toggleSidebar).child(svg("mods/workspace-chrome/sidebar.svg").size(15)))))
      .child(h_flex().h(TAB_HEIGHT).self_end().flex_none().items_center().child(attentionButton))
      .when(!compact, (el) => el.child(
        h_flex().h(TAB_HEIGHT).self_end().flex_none().items_center().gap(1).mr(4)
          .child(div().w(1).h(14).mx(3).bg(t.border).flex_none())
          .child(navButton("nav-back", "mods/workspace-chrome/chevron-left.svg", Boolean(backTarget), backTip, (cx) => { this.stepHistory(-1, cx); cx.notify(); }))
          .child(navButton("nav-forward", "mods/workspace-chrome/chevron-right.svg", Boolean(forwardTarget), forwardTip, (cx) => { this.stepHistory(1, cx); cx.notify(); }))
          .child(navButton("nav-history", "mods/feature-tabs/history.svg", true, historyTip, () => this.openHistoryOverlay("popup"))),
      ))
      .when(hiddenLeft.length > 0, (el) => el.child(more("left", hiddenLeft)))
      .child(div().relative().flex_initial().min_w(0).h_full()
        .child(h_flex().id("tab-scroll").h_full().items_end().overflow_x_scroll().track_scroll(this.scroll)
          .on_size_change((_size, cx) => { if (active >= 0) { this.scroll.scroll_to_item(active); cx.notify(); } this.measure(cx); })
          .children(shown.map(item)))
        .when(hiddenLeft.length > 0, (el) => el.child(fade("left")))
        .when(hiddenRight.length > 0, (el) => el.child(fade("right"))))
      .when(hiddenRight.length > 0, (el) => el.child(more("right", hiddenRight)))
      .child(div().h(TAB_HEIGHT).self_end().flex_none().flex().items_center()
        .child(button("tab-new", svg("mods/workspace-chrome/plus.svg").size(15), "New tab", () => openOverlay({
          mod: "feature-tabs",
          kind: "popup",
          width: 250,
          height: 543,
          props: { menu: true },
        }))))
      .child(div().flex_1())
      .child(h_flex().h(TAB_HEIGHT).self_end().flex_none().items_center()
        .when(panelIcons && enabled.includes("files"), (el) => el.child(panelButton("files", "Files", "mods/files/file.svg")))
        .when(panelIcons && enabled.includes("changes"), (el) => el.child(panelButton("changes", "Changes", "mods/changes/changes.svg")))
        .when(w?.buttons, (el) => el.child(h_flex().ml(compact ? 0 : 16).gap(compact ? 4 : 8).flex_none()
          .child(button("minimize", windowIcon("min"), "Minimize", () => run("window.minimize"), !windows, captionSize))
          .child(button("maximize", windowIcon(w.maximized ? "restore" : "max"), w.maximized ? "Restore" : "Maximize", () => run("window.maximize"), !windows, captionSize))
          .child(button("close-window", windowIcon("close"), "Close window", () => run("window.close"), !windows, captionSize)))));
  }
}
