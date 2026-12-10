import test from "node:test";
import assert from "node:assert/strict";
import {
  formatDisplayPath,
  initialMarkdownContent,
  markdownSyntaxColors,
  nextAvailableMarkdownFilename,
  normalizeMarkdownFilename,
  resolveNewMarkdownPath,
  titleFromMarkdownFilename,
} from "../mods/markdown-editor/model.js";

test("normalizes markdown filenames, appends .md, and rejects unsafe paths", () => {
  assert.equal(normalizeMarkdownFilename("design-notes"), "design-notes.md");
  assert.equal(normalizeMarkdownFilename("plan.md"), "plan.md");
  assert.equal(normalizeMarkdownFilename("README.MARKDOWN"), "README.MARKDOWN");
  assert.equal(normalizeMarkdownFilename("docs/rfc-draft"), "docs/rfc-draft.md");
  assert.equal(normalizeMarkdownFilename("   ", "notes-2.md"), "notes-2.md");

  assert.throws(() => normalizeMarkdownFilename("../escape"), /\.\./);
  assert.throws(() => normalizeMarkdownFilename("/etc/passwd"), /relative filename/);
  assert.throws(() => normalizeMarkdownFilename("docs//bad"), /empty segments/);
  assert.throws(() => normalizeMarkdownFilename("bad\\name"), /invalid characters/);
});

test("picks non-colliding default markdown filenames and builds initial content", () => {
  assert.equal(nextAvailableMarkdownFilename([]), "notes.md");
  assert.equal(nextAvailableMarkdownFilename(["notes.md", "README.md"]), "notes-2.md");
  assert.equal(nextAvailableMarkdownFilename(["NOTES.MD", "notes-2.md", "notes-3.md"]), "notes-4.md");

  assert.equal(titleFromMarkdownFilename("docs/my-design_doc.md"), "My design doc");
  assert.equal(initialMarkdownContent("pr-review-notes.md"), "# Pr review notes\n\n");
});

test("resolves target paths, expands home directory, and maps syntax colors", () => {
  const resolved = resolveNewMarkdownPath({
    folder: "~/projects/demo/",
    filename: "sprint-plan",
    homeDir: "/Users/test",
  });
  assert.deepEqual(resolved, {
    path: "/Users/test/projects/demo/sprint-plan.md",
    directory: "/Users/test/projects/demo",
    name: "sprint-plan.md",
    relative: "sprint-plan.md",
  });
  assert.equal(formatDisplayPath("/Users/test/projects/demo/sprint-plan.md", "/Users/test"), "~/projects/demo/sprint-plan.md");
  assert.equal(formatDisplayPath("/tmp/notes.md", "/Users/test"), "/tmp/notes.md");

  assert.throws(() => resolveNewMarkdownPath({ folder: "relative/dir", filename: "a.md" }), /valid target folder/);

  assert.deepEqual(
    markdownSyntaxColors({ accent: "#1", foreground: "#2", muted: "#3", ansi2: "#4", dim: "#5", ansi4: "#6", ansi6: "#7" }),
    { heading: "#1", strong: "#2", emphasis: "#3", code: "#4", quote: "#5", list: "#6", link: "#7" },
  );
});
