import test from "node:test";
import assert from "node:assert/strict";
import { boardRowIndexAtPosition, createSgrMouseParser } from "../src/mouse.js";

test("parses complete and split SGR mouse reports", () => {
  const reports = [];
  const parse = createSgrMouseParser((report) => reports.push(report));

  parse(Buffer.from("\u001b[<0;12;4"));
  parse(Buffer.from("M\u001b[<0;12;4m"));

  assert.deepEqual(reports, [
    { button: 0, x: 12, y: 4, action: "press" },
    { button: 0, x: 12, y: 4, action: "release" },
  ]);
});

test("maps a click to the board row shown at that screen position", () => {
  const rows = [
    { kind: "section" },
    { kind: "feature" },
    { kind: "worktree" },
    { kind: "section" },
    { kind: "repository" },
  ];
  const layout = { rows, selectedIndex: 1, width: 100, height: 12 };

  assert.equal(boardRowIndexAtPosition({ ...layout, x: 2, y: 4 }), 1);
  assert.equal(boardRowIndexAtPosition({ ...layout, x: 2, y: 5 }), 2);
  assert.equal(boardRowIndexAtPosition({ ...layout, x: 2, y: 6 }), null);
  assert.equal(boardRowIndexAtPosition({ ...layout, x: 90, y: 4 }), null);
});
