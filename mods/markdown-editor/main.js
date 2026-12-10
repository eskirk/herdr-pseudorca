import { View, div, svg } from "gpui-kit";
import { Editor, EditorState, TextView, h_flex, v_flex } from "gpui-base";
import { checking, exec, home, nextCommand, notify, props, readTextFile, settings, theme, watchFolder, writeTextFile } from "herdr";
import { initCreate, renderCreate } from "./create.js";
import { fileName, formatDisplayPath, markdownSyntaxColors, normalizePath, parentDirectory } from "./model.js";

const AUTOSAVE_DELAY_MS = 700;

export default class MarkdownEditor extends View {
  init(_props, cx) {
    this.options = props() ?? {};
    this.mode = this.options.mode ?? "editor";
    if (this.mode === "create") {
      initCreate(this, cx);
      return;
    }

    this.path = normalizePath(this.options.path);
    this.viewMode = "edit"; // "edit" | "split" | "preview"
    this.softWrap = true;
    this.loading = Boolean(this.path);
    this.saving = false;
    this.dirty = false;
    this.conflict = false;
    this.applyingExternal = false;
    this.error = this.path ? "" : "no file path provided";
    this.savedText = null;
    this.text = "";
    this.editor = null;
    this.saveTimer = null;
    this.watchHandle = null;
    this.closed = false;

    if (checking() || !this.path) return;
    cx.spawn(async (cx) => this.loadFile(cx));
    cx.spawn(async (cx) => this.watchFile(cx));
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (this.closed) return;
        if (command === "focus") {
          this.editor?.focus();
        } else if (command === "save") {
          await this.saveFile(cx, { force: false });
        }
        cx.notify();
      }
    });
  }

  async close() {
    this.closed = true;
    this.saveTimer?.cancel();
    this.saveTimer = null;
    this.watchHandle?.cancel();
    this.watchHandle = null;
    if (this.dirty && !this.conflict && this.editor && this.path) {
      await writeTextFile(this.path, this.editor.value(), this.savedText).catch(() => {});
    }
    this.editor?.release();
    this.editor = null;
  }

  createEditor(value, cx) {
    this.editor?.release();
    const s = settings();
    this.editor = EditorState.new({
      language: "markdown",
      value,
      soft_wrap: this.softWrap,
      line_numbers: true,
      tab_size: 2,
      font_family: s.font_family,
      font_size: s.font_size,
      syntax: markdownSyntaxColors(theme()),
    });
    this.editor.on("change", (_event, cx) => {
      if (this.applyingExternal || !this.editor) return;
      this.text = this.editor.value();
      this.dirty = this.text !== this.savedText;
      this.error = "";
      this.scheduleAutosave(cx);
      cx.notify();
    });
    cx.timer.after(40, () => {
      if (!this.closed && this.viewMode !== "preview") {
        if (this.options.isNew && value.length > 0) {
          this.editor?.set_selected_range({ start: value.length, end: value.length });
        }
        this.editor?.focus();
      }
    });
  }

  scheduleAutosave(cx) {
    this.saveTimer?.cancel();
    if (!this.dirty || this.conflict) return;
    this.saveTimer = cx.timer.after(AUTOSAVE_DELAY_MS, (cx) => {
      this.saveTimer = null;
      if (this.closed || !this.dirty || this.conflict) return;
      cx.spawn(async (cx) => this.saveFile(cx, { force: false }));
    });
  }

  async loadFile(cx) {
    this.loading = true;
    this.error = "";
    cx.notify();
    try {
      const text = await readTextFile(this.path);
      if (this.closed) return;
      if (text === null) {
        this.savedText = null;
        this.text = "";
        this.error = "file does not exist on disk yet — saving will create it";
        this.createEditor("", cx);
      } else if (text.includes("\0")) {
        this.error = "cannot edit a binary file";
      } else {
        this.savedText = text;
        this.text = text;
        this.dirty = false;
        this.conflict = false;
        this.createEditor(text, cx);
      }
    } catch (error) {
      if (!this.closed) this.error = String(error?.message ?? error);
    }
    this.loading = false;
    cx.notify();
  }

  async reloadFromDisk(cx) {
    this.saveTimer?.cancel();
    this.saveTimer = null;
    try {
      const diskText = await readTextFile(this.path);
      if (this.closed) return;
      if (diskText === null) {
        this.error = "file was removed from disk";
        cx.notify();
        return;
      }
      this.savedText = diskText;
      this.text = diskText;
      this.dirty = false;
      this.conflict = false;
      this.error = "";
      if (this.editor) {
        this.applyingExternal = true;
        this.editor.set_value(diskText);
        this.applyingExternal = false;
      } else {
        this.createEditor(diskText, cx);
      }
    } catch (error) {
      this.error = String(error?.message ?? error);
    }
    cx.notify();
  }

  async saveFile(cx, { force = false } = {}) {
    if (!this.path || !this.editor || this.saving || this.closed) return;
    this.saveTimer?.cancel();
    this.saveTimer = null;
    const content = this.editor.value();
    if (!force && content === this.savedText && !this.conflict) {
      this.dirty = false;
      cx.notify();
      return;
    }
    this.saving = true;
    this.error = "";
    cx.notify();
    try {
      const expected = force ? await readTextFile(this.path) : this.savedText;
      await writeTextFile(this.path, content, expected);
      if (this.closed) return;
      this.savedText = content;
      this.conflict = false;
      this.dirty = this.editor ? this.editor.value() !== content : false;
      if (this.dirty) this.scheduleAutosave(cx);
    } catch (error) {
      if (this.closed) return;
      const onDisk = await readTextFile(this.path).catch(() => null);
      if (onDisk !== this.savedText) {
        this.conflict = true;
        this.error = "file changed on disk while you had unsaved edits";
      } else {
        this.error = String(error?.message ?? error);
      }
    }
    this.saving = false;
    cx.notify();
  }

  async watchFile(cx) {
    const dir = parentDirectory(this.path);
    if (!dir) return;
    try {
      while (!this.closed) {
        this.watchHandle = watchFolder(dir);
        const changed = await this.watchHandle;
        if (this.closed || !changed.length) continue;
        const hitsFile = changed.some((entry) => normalizePath(entry) === this.path || normalizePath(entry) === dir);
        if (!hitsFile) continue;
        const diskText = await readTextFile(this.path).catch(() => null);
        if (this.closed || diskText === null || diskText === this.savedText) continue;
        if (!this.dirty && !this.saving && this.editor) {
          this.savedText = diskText;
          this.text = diskText;
          this.conflict = false;
          this.applyingExternal = true;
          this.editor.set_value(diskText);
          this.applyingExternal = false;
          cx.notify();
        } else if (this.dirty) {
          this.conflict = true;
          cx.notify();
        }
      }
    } catch {
      // watcher limit or unsupported path — manual save still works
    }
  }

  async copyPath() {
    if (!this.path) return;
    const result = await exec("sh", ["-c", 'printf "%s" "$1" | pbcopy', "copy", this.path]).catch(() => null);
    if (result?.code === 0) {
      notify({ title: "Copied path", body: formatDisplayPath(this.path, home()), level: "info", timeout: 2000 });
    }
  }

  setViewMode(mode, cx) {
    this.viewMode = mode;
    cx.notify();
    if (mode !== "preview") {
      cx.timer.after(30, () => {
        if (!this.closed) this.editor?.focus();
      });
    }
  }

  toggleWrap(cx) {
    this.softWrap = !this.softWrap;
    this.editor?.set_soft_wrap(this.softWrap);
    cx.notify();
  }

  render(cx) {
    if (this.mode === "create") return renderCreate(this);
    const t = theme();
    const s = settings();
    const name = fileName(this.path) || "Markdown";
    const dirLabel = formatDisplayPath(parentDirectory(this.path), home());
    const statusText = this.saving
      ? "Saving…"
      : this.conflict
        ? "Changed on disk"
        : this.dirty
          ? "• Unsaved"
          : "Saved";
    const statusColor = this.conflict ? t.blocked : this.dirty ? t.accent : t.dim;

    const modeButton = (id, label, mode) => div().id(id).px(8).py(3).rounded(5).cursor_pointer().text_size(11.5)
      .when(this.viewMode === mode, (el) => el.bg(t.raised).text_color(t.foreground).border_1().border_color(t.border))
      .when(this.viewMode !== mode, (el) => el.text_color(t.muted).hover((style) => style.text_color(t.foreground)))
      .on_click((_e, cx) => this.setViewMode(mode, cx))
      .child(label);

    const previewPane = (id) => v_flex().id(`${id}-wrap`).flex_1().min_w(0).min_h(0).overflow_y_scrollbar().bg(t.background)
      .child(div().w_full().max_w(840).px(24).py(18).text_size(14).line_height("22px").text_color(t.foreground)
        .child(this.text.trim()
          ? TextView.markdown(id, this.text).selectable(true).raw_html(false)
          : div().text_size(13).text_color(t.dim).child("Empty document")));

    const editorPane = this.editor
      ? div().flex_1().min_w(0).min_h(0).flex().flex_col()
        .child(Editor.new(this.editor).font_family(s.font_family).text_size(s.font_size).flex_1().min_h(0))
      : div().flex_1().p(16).text_size(13).text_color(t.dim).child(this.loading ? "Loading file…" : (this.error || "Unable to open file"));

    return v_flex().id("markdown-editor").size_full().min_h(0).bg(t.background).text_color(t.foreground)
      .child(h_flex().h(38).flex_none().px(12).gap(10).items_center().border_b(1).border_color(t.border).bg(t.surface)
        .child(svg("mods/workspace-chrome/file-text.svg").size(14).flex_none().text_color(t.accent))
        .child(h_flex().id("md-path-copy").flex_1().min_w(0).gap(6).items_center().cursor_pointer()
          .tooltip(`${this.path}\nclick to copy path`)
          .on_click((_e, cx) => cx.spawn(async () => this.copyPath()))
          .child(div().flex_none().text_size(12.5).font_medium().text_color(t.foreground).child(name))
          .when(Boolean(dirLabel), (el) => el.child(div().min_w(0).truncate().text_size(11.5).text_color(t.dim).child(dirLabel))))
        .child(div().flex_none().text_size(11).text_color(statusColor).child(statusText))
        .child(h_flex().flex_none().p(2).gap(2).rounded(7).border_1().border_color(t.border).bg(t.background)
          .child(modeButton("md-mode-edit", "Edit", "edit"))
          .child(modeButton("md-mode-split", "Split", "split"))
          .child(modeButton("md-mode-preview", "Preview", "preview")))
        .child(div().id("md-wrap-toggle").flex_none().px(8).py(4).rounded(6).cursor_pointer().text_size(11.5)
          .border_1().border_color(this.softWrap ? t.border : "#00000000")
          .bg(this.softWrap ? t.raised : "#00000000")
          .text_color(this.softWrap ? t.foreground : t.dim)
          .hover((style) => style.bg(t.hover).text_color(t.foreground))
          .tooltip("Toggle soft line wrap")
          .on_click((_e, cx) => this.toggleWrap(cx))
          .child("Wrap"))
        .child(div().id("md-save-btn").flex_none().px(9).py(4).rounded(6).text_size(11.5).font_medium()
          .border_1().border_color(this.dirty ? t.accent : t.border)
          .bg(this.dirty ? t.accent : t.raised)
          .text_color(this.dirty ? t.accent_foreground : t.muted)
          .when(this.dirty || this.conflict, (el) => el.cursor_pointer().hover((style) => style.opacity(0.88))
            .on_click((_e, cx) => cx.spawn(async (cx) => this.saveFile(cx, { force: false }))))
          .tooltip("Save (Cmd+S)")
          .child("Save")))
      .when(this.conflict || Boolean(this.error), (el) => el.child(
        h_flex().flex_none().px(12).py(7).gap(8).items_center().border_b(1).border_color(t.border).bg(t.raised)
          .child(div().flex_1().min_w(0).text_size(11.5).text_color(t.blocked).child(this.error || "File changed on disk"))
          .when(this.conflict, (row) => row
            .child(div().id("md-reload-disk").px(8).py(3).rounded(6).border_1().border_color(t.border).bg(t.background)
              .text_size(11.5).text_color(t.foreground).cursor_pointer().hover((style) => style.bg(t.hover))
              .on_click((_e, cx) => cx.spawn(async (cx) => this.reloadFromDisk(cx)))
              .child("Reload from disk"))
            .child(div().id("md-overwrite-disk").px(8).py(3).rounded(6).border_1().border_color(t.blocked).bg(t.blocked)
              .text_size(11.5).text_color(t.accent_foreground).cursor_pointer().hover((style) => style.opacity(0.88))
              .on_click((_e, cx) => cx.spawn(async (cx) => this.saveFile(cx, { force: true })))
              .child("Overwrite disk"))),
      ))
      .when(this.viewMode === "edit", (el) => el.child(editorPane))
      .when(this.viewMode === "preview", (el) => el.child(previewPane("md-preview")))
      .when(this.viewMode === "split", (el) => el.child(
        h_flex().flex_1().min_h(0)
          .child(editorPane)
          .child(div().w(1).h_full().flex_none().bg(t.border))
          .child(previewPane("md-split-preview")),
      ));
  }
}
