import { div, image, svg } from "gpui-kit";
import { ScrollHandle, h_flex, v_flex } from "gpui-base";
import { agents, closeOverlay, notify, panes, props, run, setShared, shared, spaces } from "herdr";
import {
  FEATURE_META_KEY, NAV_HISTORY_SHARED_KEY, NAV_LOCK_SHARED_KEY, PREFERENCES_KEY,
  buildAttentionItems, clearFollowUpInPreferences, createHistoryState, formatRelativeAge,
  recentHistoryItems, snoozeReminderInPreferences,
} from "./model.js";
import { newSpaceAgentArgs, shortcut } from "./menu.js";

const stop = (_event, cx) => cx.stop_propagation();

function appIcon(program, size, t) {
  if (!program?.icon) return null;
  return program.tint
    ? svg(program.icon).size(size).flex_none().text_color(t.muted)
    : image(program.icon).size(size).flex_none();
}

function navigateToSpaceAndTab(spaceId, tabId, cx) {
  const allSpaces = spaces();
  const activeSpace = allSpaces.find((item) => item.active) ?? null;
  const targetSpace = allSpaces.find((item) => item.id === spaceId) ?? null;
  if (!targetSpace) return;
  const switchingSpace = !activeSpace || activeSpace.id !== targetSpace.id;
  const targetActiveTab = targetSpace.tabs?.find((item) => item.active) ?? null;
  if (switchingSpace) {
    run("space.select", { id: targetSpace.id });
    if (tabId && targetActiveTab?.id !== tabId) {
      cx.timer.after(30, () => run("tab.select", { id: tabId }));
    }
  } else if (tabId && targetActiveTab?.id !== tabId) {
    run("tab.select", { id: tabId });
  }
}

export function initHistoryPopup(view, cx) {
  view.historyPopup = {
    at: 0,
    focus: cx.focus_handle(),
    scroll: ScrollHandle.new(),
  };
  view.historyPopup.focus.focus();
}

export function renderHistoryPopup(view, t, labelForTab) {
  const close = () => closeOverlay(props().overlay);
  const state = createHistoryState(shared(NAV_HISTORY_SHARED_KEY));
  const allSpaces = spaces();
  const prefs = shared(PREFERENCES_KEY) ?? {};
  const spaceColors = prefs?.spaceColors && typeof prefs.spaceColors === "object" ? prefs.spaceColors : {};
  const items = recentHistoryItems(state, allSpaces, { limit: 25, labelForTab });
  const now = Date.now();

  if (view.historyPopup.at >= items.length) {
    view.historyPopup.at = Math.max(0, items.length - 1);
  }
  // default highlight to the most recent OTHER location so Enter immediately jumps back
  if (!view.historyPopup.initialized) {
    view.historyPopup.initialized = true;
    const firstOther = items.findIndex((item) => !item.isCurrent);
    view.historyPopup.at = firstOther >= 0 ? firstOther : 0;
  }

  const pick = (item, cx) => {
    if (!item) return;
    if (item.isCurrent) {
      close();
      return;
    }
    setShared(NAV_LOCK_SHARED_KEY, {
      spaceId: item.spaceId,
      tabId: item.tabId,
      historyIndex: item.historyIndex,
      until: Date.now() + 900,
    });
    setShared(NAV_HISTORY_SHARED_KEY, {
      entries: state.entries,
      cursor: item.historyIndex,
    });
    close();
    navigateToSpaceAndTab(item.spaceId, item.tabId, cx);
  };

  const backShortcut = shortcut("feature-tabs.go-back");
  const forwardShortcut = shortcut("feature-tabs.go-forward");
  const shortcutHint = [
    backShortcut ? `${backShortcut} back` : null,
    forwardShortcut ? `${forwardShortcut} forward` : null,
  ].filter(Boolean).join(" · ");

  return v_flex().id("history-popup").track_focus(view.historyPopup.focus).w_full().min_h(0)
    .bg(t.popover).text_size(12.5).text_color(t.foreground)
    .on_key_down((event, cx) => {
      if (event.key === "escape") close();
      else if ((event.key === "up" || event.key === "down") && items.length) {
        view.historyPopup.at = (view.historyPopup.at + (event.key === "down" ? 1 : items.length - 1)) % items.length;
        if (items.length > 7) view.historyPopup.scroll.scroll_to_item(view.historyPopup.at);
      } else if (event.key === "enter") {
        pick(items[view.historyPopup.at], cx);
      } else return;
      cx.stop_propagation();
      cx.notify();
    })
    .child(
      h_flex().h(34).px(10).gap(6).items_center().border_b_1().border_color(t.border).flex_none()
        .child(svg("mods/feature-tabs/history.svg").size(13).flex_none().text_color(t.muted))
        .child(div().flex_1().font_semibold().text_size(12).child("Recent spaces & tabs"))
        .when(Boolean(shortcutHint), (el) => el.child(div().text_size(10.5).text_color(t.dim).child(shortcutHint))),
    )
    .when(items.length === 0, (el) => el.child(
      v_flex().py(22).px(14).gap(4).items_center().justify_center()
        .child(div().text_size(12).text_color(t.muted).child("No history yet"))
        .child(div().text_size(11).text_color(t.dim).child("Switch spaces or tabs to build your trail.")),
    ))
    .when(items.length > 0, (el) => el.child(
      v_flex().id("history-list").p(5).gap(2).min_h(0)
        .when(items.length > 7, (list) => list.h(320).overflow_y_scrollbar().mode("hover").track_scroll(view.historyPopup.scroll))
        .children(items.map((item, index) => {
          const selected = index === view.historyPopup.at;
          const color = spaceColors[item.spaceId] ?? t.ansi6;
          const age = formatRelativeAge(item.at, now);
          return h_flex().id(`history-item-${index}`).min_h(40).py(5).px(8).gap(9).rounded(7).items_center().flex_none()
            .when(selected, (row) => row.bg(t.selected))
            .hover((style) => style.bg(t.hover))
            .cursor_pointer()
            .on_click((_event, cx) => pick(item, cx))
            .child(
              h_flex().size(18).flex_none().rounded(5).items_center().justify_center()
                .bg(color).text_size(9.5).font_semibold().text_color("#ffffff")
                .child((item.spaceName[0] ?? "?").toUpperCase()),
            )
            .child(
              v_flex().flex_1().min_w(0).gap(1)
                .child(
                  h_flex().gap(6).items_center().min_w(0)
                    .child(div().flex_1().min_w(0).truncate().font_medium().text_size(12).text_color(t.foreground).child(item.spaceName))
                    .when(item.isCurrent, (row) => row.child(
                      div().px(5).py(1).rounded(4).flex_none().bg(t.raised).text_size(9.5).text_color(t.accent).child("Current"),
                    ))
                    .when(Boolean(age) && !item.isCurrent, (row) => row.child(
                      div().flex_none().text_size(10).text_color(t.dim).child(age),
                    )),
                )
                .when(Boolean(item.tabName), (col) => col.child(
                  div().w_full().min_w(0).truncate().text_size(11).text_color(t.dim).child(item.tabName),
                )),
            );
        })),
    ));
}

export function initAttentionPopup(view, cx) {
  view.attentionPopup = {
    at: 0,
    focus: cx.focus_handle(),
    scroll: ScrollHandle.new(),
  };
  view.attentionPopup.focus.focus();
}

export function renderAttentionPopup(view, t) {
  const close = () => closeOverlay(props().overlay);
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

  if (view.attentionPopup.at >= inbox.items.length) {
    view.attentionPopup.at = Math.max(0, inbox.items.length - 1);
  }

  const jumpToItem = (item, cx) => {
    if (!item) return;
    close();
    if (item.paneId) {
      run("pane.focus", { pane: item.paneId });
      return;
    }
    if (item.spaceId) {
      navigateToSpaceAndTab(item.spaceId, item.tabId ?? null, cx);
      return;
    }
    if (item.fallbackPath) {
      run("space.new", {
        name: item.fallbackName || item.title,
        folder: item.fallbackPath,
        ...newSpaceAgentArgs(),
      });
    }
  };

  const clearItem = (item, cx) => {
    const currentPrefs = shared(PREFERENCES_KEY) ?? {};
    const options = item.kind === "due-reminder"
      ? { clearReminder: true }
      : { clearNeedsInput: true };
    setShared(PREFERENCES_KEY, clearFollowUpInPreferences(currentPrefs, item.targetType, item.targetId, options));
    notify({
      title: item.kind === "due-reminder" ? "Reminder cleared" : "Cleared needs input",
      body: item.title,
      level: "info",
      timeout: 2000,
    });
    cx.notify();
  };

  const snoozeItem = (item, cx) => {
    const currentPrefs = shared(PREFERENCES_KEY) ?? {};
    setShared(PREFERENCES_KEY, snoozeReminderInPreferences(currentPrefs, item.targetType, item.targetId, 3_600_000));
    notify({
      title: "Snoozed for 1h",
      body: item.title,
      level: "info",
      timeout: 2000,
    });
    cx.notify();
  };

  let flatIndex = 0;
  const rows = [];
  for (const group of inbox.groups) {
    const groupColor = group.key === "agent-done" ? (t.done ?? t.ansi2) : t.blocked;
    rows.push(
      h_flex().id(`attn-group-${group.key}`).h(22).px(8).mt(rows.length ? 4 : 0).gap(6).items_center().flex_none()
        .child(div().text_size(10).font_semibold().text_color(groupColor).child(group.label.toUpperCase()))
        .child(div().text_size(10).text_color(t.dim).child(String(group.items.length))),
    );
    for (const item of group.items) {
      const itemIndex = flatIndex;
      flatIndex += 1;
      const selected = itemIndex === view.attentionPopup.at;
      const isDue = item.kind === "due-reminder";
      const isInput = item.kind === "needs-input";
      const isBlocked = item.kind === "agent-blocked";
      const isDone = item.kind === "agent-done";
      const accent = isDone ? (t.done ?? t.ansi2) : t.blocked;

      const leadVisual = (() => {
        if (isDue) {
          return h_flex().size(20).flex_none().rounded(6).items_center().justify_center().bg(`${t.blocked}22`)
            .child(svg("mods/workspace-chrome/clock.svg").size(12).text_color(t.blocked));
        }
        if (isInput) {
          return h_flex().size(20).flex_none().rounded(6).items_center().justify_center().bg(`${t.blocked}22`)
            .child(svg("mods/feature-tabs/bell.svg").size(12).text_color(t.blocked));
        }
        const progIcon = appIcon(item.program, 13, t);
        return h_flex().size(20).flex_none().rounded(6).items_center().justify_center().bg(t.raised).relative()
          .when(Boolean(progIcon), (box) => box.child(progIcon))
          .when(!progIcon, (box) => box.child(div().size(7).rounded(4).bg(accent)))
          .child(div().absolute().top(-1).right(-1).size(7).rounded(4).bg(accent).border_1().border_color(t.popover));
      })();

      rows.push(
        h_flex().id(`attn-item-${itemIndex}`).min_h(42).py(5).px(8).gap(8).rounded(7).items_center().flex_none()
          .when(selected, (row) => row.bg(t.selected))
          .hover((style) => style.bg(t.hover))
          .cursor_pointer()
          .on_click((_event, cx) => jumpToItem(item, cx))
          .child(leadVisual)
          .child(
            v_flex().flex_1().min_w(0).gap(1)
              .child(
                h_flex().gap(6).items_center().min_w(0)
                  .child(div().flex_1().min_w(0).truncate().font_medium().text_size(12).text_color(t.foreground).child(item.title))
                  .when(item.targetType === "feature", (row) => row.child(
                    div().px(4).py(1).rounded(4).flex_none().bg(t.raised).text_size(9.5).text_color(t.muted).child("Feature"),
                  ))
                  .when(Boolean(item.alsoNeedsInput), (row) => row.child(
                    div().px(4).py(1).rounded(4).flex_none().bg(`${t.blocked}22`).text_size(9.5).text_color(t.blocked).child("Input"),
                  ))
                  .when(Boolean(item.ageLabel), (row) => row.child(
                    div().flex_none().text_size(10).text_color(isDue ? t.blocked : t.dim).child(item.ageLabel),
                  )),
              )
              .when(Boolean(item.detail), (col) => col.child(
                div().w_full().min_w(0).truncate().text_size(11).text_color(isBlocked ? t.muted : t.dim).child(item.detail),
              )),
          )
          .when(isDue, (row) => row.child(
            h_flex().id(`attn-snooze-${itemIndex}`).h(22).px(6).flex_none().items_center().justify_center().rounded(5)
              .bg(t.raised).text_size(10).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
              .tooltip("Snooze reminder for 1 hour")
              .on_mouse_down("left", stop)
              .on_click((_event, cx) => { cx.stop_propagation(); snoozeItem(item, cx); })
              .child("+1h"),
          ))
          .when(isDue || isInput, (row) => row.child(
            h_flex().id(`attn-clear-${itemIndex}`).size(22).flex_none().items_center().justify_center().rounded(5)
              .bg(t.raised).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
              .tooltip(isDue ? "Dismiss reminder" : "Clear needs input")
              .on_mouse_down("left", stop)
              .on_click((_event, cx) => { cx.stop_propagation(); clearItem(item, cx); })
              .child(svg("mods/workspace-chrome/check.svg").size(12)),
          )),
      );
    }
  }

  const inboxShortcut = shortcut("feature-tabs.open-attention");
  return v_flex().id("attention-popup").track_focus(view.attentionPopup.focus).w_full().min_h(0)
    .bg(t.popover).text_size(12.5).text_color(t.foreground)
    .on_key_down((event, cx) => {
      if (event.key === "escape") close();
      else if ((event.key === "up" || event.key === "down") && inbox.items.length) {
        view.attentionPopup.at = (view.attentionPopup.at + (event.key === "down" ? 1 : inbox.items.length - 1)) % inbox.items.length;
        if (inbox.items.length > 6) view.attentionPopup.scroll.scroll_to_item(view.attentionPopup.at);
      } else if (event.key === "enter") {
        jumpToItem(inbox.items[view.attentionPopup.at], cx);
      } else return;
      cx.stop_propagation();
      cx.notify();
    })
    .child(
      h_flex().h(34).px(10).gap(6).items_center().border_b_1().border_color(t.border).flex_none()
        .child(svg("mods/feature-tabs/bell.svg").size(13).flex_none().text_color(inbox.counts.urgent > 0 ? t.blocked : (inbox.counts.doneAgents > 0 ? (t.done ?? t.ansi2) : t.muted)))
        .child(div().flex_1().font_semibold().text_size(12).child("Needs attention"))
        .when(inbox.counts.total > 0, (el) => el.child(
          div().px(6).py(1).rounded(9).text_size(10.5).font_semibold()
            .bg(inbox.counts.urgent > 0 ? `${t.blocked}24` : `${t.done ?? t.ansi2}24`)
            .text_color(inbox.counts.urgent > 0 ? t.blocked : (t.done ?? t.ansi2))
            .child(String(inbox.counts.total)),
        ))
        .when(Boolean(inboxShortcut), (el) => el.child(div().text_size(10.5).text_color(t.dim).child(inboxShortcut))),
    )
    .when(inbox.items.length === 0, (el) => el.child(
      v_flex().py(24).px(16).gap(6).items_center().justify_center()
        .child(svg("mods/workspace-chrome/circle-check.svg").size(20).text_color(t.done ?? t.ansi2))
        .child(div().font_medium().text_size(12.5).text_color(t.foreground).child("All caught up"))
        .child(div().text_size(11).text_color(t.dim).child("No agents, reminders, or spaces need your input.")),
    ))
    .when(inbox.items.length > 0, (el) => el.child(
      v_flex().id("attention-list").p(5).gap(2).min_h(0)
        .when(rows.length > 8, (list) => list.h(360).overflow_y_scrollbar().mode("hover").track_scroll(view.attentionPopup.scroll))
        .children(rows),
    ))
    .when(inbox.upcoming.count > 0 && Boolean(inbox.upcoming.next), (el) => el.child(
      h_flex().h(28).px(10).gap(6).items_center().border_t_1().border_color(t.border).flex_none()
        .child(svg("mods/workspace-chrome/clock.svg").size(11).flex_none().text_color(t.dim))
        .child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(
          `Next reminder: ${inbox.upcoming.next.title} in ${inbox.upcoming.next.inLabel}`
          + (inbox.upcoming.count > 1 ? ` (+${inbox.upcoming.count - 1} more)` : ""),
        )),
    ));
}
