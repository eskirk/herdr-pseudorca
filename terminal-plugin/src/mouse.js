export function createSgrMouseParser(onReport) {
  let buffer = "";

  return (chunk) => {
    buffer += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    const reports = /\u001b\[<(\d+);(\d+);(\d+)([Mm])/g;
    let match;
    while ((match = reports.exec(buffer))) {
      onReport({
        button: Number(match[1]),
        x: Number(match[2]),
        y: Number(match[3]),
        action: match[4] === "M" ? "press" : "release",
      });
    }

    const lastEscape = buffer.lastIndexOf("\u001b");
    const suffix = lastEscape >= 0 ? buffer.slice(lastEscape) : "";
    buffer = /^\u001b(?:\[<\d*(?:;\d*){0,2})?$/.test(suffix) ? suffix : "";
  };
}

export function boardRowIndexAtPosition({ x, y, rows, selectedIndex, width, height }) {
  const leftWidth = Math.max(26, Math.min(Math.floor(width * 0.62), width - 34));
  const visibleListCount = Math.max(1, height - 8);
  const start = Math.max(0, Math.min(
    selectedIndex - Math.floor(visibleListCount / 2),
    rows.length - visibleListCount,
  ));
  const firstRow = 3;
  const offset = y - firstRow;

  if (x < 1 || x > leftWidth || offset < 0 || offset >= visibleListCount) return null;
  const index = start + offset;
  return rows[index] && rows[index].kind !== "section" ? index : null;
}
