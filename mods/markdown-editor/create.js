import { div, svg } from "gpui-kit";
import { Input, InputState, h_flex, v_flex } from "gpui-base";
import { checking, closeOverlay, exec, home, notify, pickFiles, pickFolder, props, readTextFile, run, theme, writeTextFile } from "herdr";
import {
  fileName, formatDisplayPath, initialMarkdownContent, joinPath, nextAvailableMarkdownFilename,
  normalizePath, resolveNewMarkdownPath,
} from "./model.js";

function button(id, label, t, action, primary = false, tooltip) {
  return h_flex().id(id).h(30).px(11).gap(6).items_center().justify_center().rounded(8)
    .border_1().border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
    .text_color(primary ? t.solid_foreground : t.foreground).text_size(12).font_medium().cursor_pointer()
    .hover((style) => style.opacity(0.88))
    .when(Boolean(tooltip), (el) => el.tooltip(tooltip))
    .on_click(action).child(label);
}

function close(view) {
  closeOverlay(view.options.overlay ?? props().overlay);
}

function openMarkdownTab(view, path, isNew = false) {
  const space = view.options.space;
  close(view);
  run("tab.new", {
    name: fileName(path),
    ...(space ? { space } : {}),
    mod: "markdown-editor",
    props: { path, ...(isNew ? { isNew: true } : {}) },
  });
}

async function scanSuggestedName(view, cx) {
  const folder = view.targetFolder;
  const result = await exec("ls", ["-A", folder]).catch(() => null);
  if (view.targetFolder !== folder) return;
  const names = result?.code === 0 ? result.stdout.split(/\r?\n/).filter(Boolean) : [];
  view.suggestedName = nextAvailableMarkdownFilename(names, "notes.md");
  cx.notify();
}

function selectFolder(view, folder, cx) {
  view.targetFolder = normalizePath(folder);
  view.error = "";
  view.existingConflictPath = null;
  cx.notify();
  if (!checking()) cx.spawn(async (cx) => scanSuggestedName(view, cx));
}

async function chooseFolder(view, cx) {
  const picked = await pickFolder({ prompt: "Save Markdown in folder" }).catch(() => null);
  if (!picked) return;
  selectFolder(view, picked, cx);
}

async function chooseExistingFile(view, cx) {
  const picked = await pickFiles({ prompt: "Open Markdown file", multiple: false }).catch(() => null);
  const path = picked?.[0];
  if (!path) return;
  openMarkdownTab(view, normalizePath(path));
}

async function submitCreate(view, cx) {
  if (view.busy) return;
  view.busy = true;
  view.error = "";
  view.existingConflictPath = null;
  cx.notify();
  try {
    const resolved = resolveNewMarkdownPath({
      folder: view.targetFolder,
      filename: view.nameInput.value(),
      fallbackName: view.suggestedName,
      homeDir: home(),
    });
    const existing = await readTextFile(resolved.path).catch(() => null);
    if (existing !== null) {
      view.existingConflictPath = resolved.path;
      view.error = `${resolved.name} already exists in this folder`;
      view.busy = false;
      cx.notify();
      return;
    }
    const mkdir = await exec("mkdir", ["-p", resolved.directory]);
    if (mkdir.code !== 0) {
      throw new Error(mkdir.stderr.trim() || `could not create folder ${resolved.directory}`);
    }
    await writeTextFile(resolved.path, initialMarkdownContent(resolved.name), null);
    openMarkdownTab(view, resolved.path, true);
  } catch (error) {
    view.error = String(error?.message ?? error);
    view.busy = false;
    cx.notify();
  }
}

export function initCreate(view, cx) {
  view.handle = cx.focus_handle();
  view.spaceFolder = normalizePath(view.options.folder) || normalizePath(home());
  view.notesFolder = joinPath(home(), ".herdr", "notes");
  view.targetFolder = view.spaceFolder;
  view.suggestedName = "notes.md";
  view.busy = false;
  view.error = "";
  view.existingConflictPath = null;
  view.nameInput = InputState.new({ placeholder: "filename (defaults to notes.md)" });
  view.nameInput.on("change", (_event, cx) => {
    view.error = "";
    view.existingConflictPath = null;
    cx.notify();
  });
  view.nameInput.on("submit", (_event, cx) => {
    cx.spawn(async (cx) => submitCreate(view, cx));
  });

  if (checking()) return;
  cx.timer.after(80, () => view.nameInput.focus());
  cx.spawn(async (cx) => scanSuggestedName(view, cx));
}

export function renderCreate(view) {
  const t = theme();
  const homeDir = home();
  const onSpaceFolder = view.targetFolder === view.spaceFolder;
  const onNotesFolder = view.targetFolder === view.notesFolder;
  let previewText = "";
  let previewError = false;
  try {
    const preview = resolveNewMarkdownPath({
      folder: view.targetFolder,
      filename: view.nameInput.value(),
      fallbackName: view.suggestedName,
      homeDir,
    });
    previewText = `Creates ${formatDisplayPath(preview.path, homeDir)}`;
  } catch (error) {
    previewText = String(error?.message ?? error);
    previewError = true;
  }

  return v_flex().id("new-markdown-dialog").track_focus(view.handle)
    .on_key_down((event, cx) => {
      if (event.key === "escape") {
        cx.stop_propagation();
        close(view);
      }
    })
    .size_full().p(18).gap(11).bg(t.popover).text_color(t.foreground)
    .child(h_flex().items_center().gap(8)
      .child(svg("mods/workspace-chrome/file-text.svg").size(16).flex_none().text_color(t.accent))
      .child(div().flex_1().text_size(15).font_semibold().child("New markdown file"))
      .child(div().text_size(11).text_color(t.dim).child("Esc to cancel")))
    .child(v_flex().gap(5)
      .child(div().text_size(11).text_color(t.dim).child("Filename (.md added automatically)"))
      .child(Input.new(view.nameInput).h(36).px(10).rounded(8).border_1().border_color(t.input)
        .bg(t.background).text_size(12.5).text_color(t.foreground))
      .child(div().truncate().text_size(10.5).text_color(previewError ? t.blocked : t.dim).child(previewText)))
    .child(v_flex().gap(6)
      .child(div().text_size(11).text_color(t.dim).child("Location"))
      .child(h_flex().gap(6)
        .child(button("md-loc-space", "Space folder", t, (_e, cx) => selectFolder(view, view.spaceFolder, cx), onSpaceFolder, formatDisplayPath(view.spaceFolder, homeDir)))
        .child(button("md-loc-notes", "Notes folder", t, (_e, cx) => selectFolder(view, view.notesFolder, cx), onNotesFolder, formatDisplayPath(view.notesFolder, homeDir)))
        .child(button("md-loc-choose", "Choose…", t, (_e, cx) => cx.spawn(async (cx) => chooseFolder(view, cx)), !onSpaceFolder && !onNotesFolder, "Pick another folder")))
      .child(div().truncate().text_size(10.5).text_color(t.muted).child(formatDisplayPath(view.targetFolder, homeDir))))
    .when(Boolean(view.error), (el) => el.child(h_flex().gap(8).items_center()
      .child(div().flex_1().min_w(0).text_size(11).text_color(t.blocked).child(view.error))
      .when(Boolean(view.existingConflictPath), (row) => row.child(
        button("md-open-conflict", "Open existing", t, () => openMarkdownTab(view, view.existingConflictPath)),
      ))))
    .child(div().flex_1())
    .child(h_flex().pt(2).gap(8).items_center()
      .child(button("md-open-existing", "Open existing…", t, (_e, cx) => cx.spawn(async (cx) => chooseExistingFile(view, cx)), false, "Open an existing Markdown file in a tab"))
      .child(div().flex_1())
      .child(button("md-cancel", "Cancel", t, () => close(view)))
      .child(button("md-create", view.busy ? "Creating…" : "Create", t, (_e, cx) => cx.spawn(async (cx) => submitCreate(view, cx)), true)));
}
